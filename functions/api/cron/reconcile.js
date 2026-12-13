/**
 * 定时任务：读模型投影对账与安全状态清理（reconcile）
 * 触发方式：外部 Cron 服务调用 GET/POST /api/cron/reconcile（建议低频，如每日）
 * 鉴权：Header Authorization: Bearer <CRON_SECRET>
 *
 * SOTA 加固（OUT-09 / OUT-12）：
 * - 接入 guardCronRoute（405 / 401 恒时鉴权 / UUID 租约锁 / 安全响应头 / 500 脱敏 / 审计）
 * - 分页续跑期间（hasMore === true）不再每页重复触发全量 productProjection / systemStats / inventoryDrift，
 *   仅在尾页（!hasMore）或显式传入 ?includeGlobal=1 时执行全局投影重算与安全状态清理
 * - 同步分批限量清理过期的 login_lockouts 与 ai_rate_limit_buckets（0123_ 表），防止表体积无限增长
 */

import { success } from '../utils/response.js';
import { guardCronRoute } from '../../lib/cron/runner.js';
import { chunkArray } from '../../lib/db/batch.js';
import { VariantDemandProjectionRefreshService } from '../../services/VariantDemandProjectionRefreshService.js';
import { VariantSnapshotProjectionRefreshService } from '../../services/VariantSnapshotProjectionRefreshService.js';
import { ProductProjectionRefreshService } from '../../services/ProductProjectionRefreshService.js';
import { SystemStatsProjectionRefreshService } from '../../services/SystemStatsProjectionRefreshService.js';

export const D1_CHUNK_SIZE = 90;
export const DEFAULT_MAX_VARIANTS_PER_RUN = 1800;
const MAX_ALLOWED_VARIANTS_PER_RUN = 5000;
const SECURITY_CLEANUP_BATCH_LIMIT = 500;

function parseReconcileParams(requestUrl) {
  let cursor = null;
  let maxVariants = DEFAULT_MAX_VARIANTS_PER_RUN;
  let forceGlobal = false;

  try {
    const url = new URL(requestUrl);
    const rawCursor = url.searchParams.get('cursor');
    if (rawCursor && rawCursor.trim()) {
      cursor = rawCursor.trim();
    }
    const rawLimit = Number(url.searchParams.get('limit'));
    if (Number.isFinite(rawLimit) && rawLimit > 0) {
      maxVariants = Math.min(Math.floor(rawLimit), MAX_ALLOWED_VARIANTS_PER_RUN);
    }
    const rawIncludeGlobal = String(url.searchParams.get('includeGlobal') || '').toLowerCase();
    forceGlobal = rawIncludeGlobal === '1' || rawIncludeGlobal === 'true';
  } catch {
    // 忽略非法 URL，回退默认参数
  }

  return { cursor, maxVariants, forceGlobal };
}

/**
 * 清理过期的原子防爆破锁（login_lockouts）与 AI 配额桶（ai_rate_limit_buckets）
 * 单次限量分批删除，容错不阻断主对账流程
 */
export async function cleanupExpiredSecurityState(db, nowTs = Date.now(), { batchLimit = SECURITY_CLEANUP_BATCH_LIMIT } = {}) {
  const safeLimit = Math.min(Math.max(Number(batchLimit) || SECURITY_CLEANUP_BATCH_LIMIT, 1), 1000);
  let loginLockoutsDeleted = 0;
  let aiRateLimitBucketsDeleted = 0;

  try {
    const lockoutRes = await db
      .prepare(
        `DELETE FROM login_lockouts
         WHERE lock_key IN (
           SELECT lock_key
           FROM login_lockouts
           WHERE window_expires_at < ?
             AND locked_until < ?
           LIMIT ?
         )`
      )
      .bind(nowTs, nowTs, safeLimit)
      .run();
    loginLockoutsDeleted = Number(lockoutRes?.meta?.changes || 0);
  } catch (err) {
    console.warn('[reconcile] login_lockouts cleanup skipped:', err?.message || err);
  }

  try {
    const bucketRes = await db
      .prepare(
        `DELETE FROM ai_rate_limit_buckets
         WHERE rowid IN (
           SELECT rowid
           FROM ai_rate_limit_buckets
           WHERE expires_at < ?
           LIMIT ?
         )`
      )
      .bind(nowTs, safeLimit)
      .run();
    aiRateLimitBucketsDeleted = Number(bucketRes?.meta?.changes || 0);
  } catch (err) {
    console.warn('[reconcile] ai_rate_limit_buckets cleanup skipped:', err?.message || err);
  }

  return {
    loginLockoutsDeleted,
    aiRateLimitBucketsDeleted,
  };
}

export async function onRequest(context) {
  return guardCronRoute(context, {
    scope: 'reconcile',
    leaseMs: 120_000,
    allowedMethods: ['GET', 'POST'],
    handler: async ({ env, request }) => {
      const db = env.DB;
      const { cursor: initialCursor, maxVariants, forceGlobal } = parseReconcileParams(request.url);

      const demandService = new VariantDemandProjectionRefreshService(db);
      const snapshotService = new VariantSnapshotProjectionRefreshService(db);
      const productProjectionService = new ProductProjectionRefreshService(db);

      // 1. 按 keyset 游标 + 显式 LIMIT 分批拉取非归档变体（COALESCE 兼容 status IS NULL）
      let cursor = initialCursor;
      let totalVariants = 0;
      let batches = 0;
      let hasMore = false;

      while (totalVariants < maxVariants) {
        const remaining = maxVariants - totalVariants;
        const pageLimit = Math.min(D1_CHUNK_SIZE, remaining);

        const statement =
          cursor === null
            ? db
                .prepare(
                  `SELECT id
                   FROM product_variants
                   WHERE COALESCE(status, '') != ?
                   ORDER BY id ASC
                   LIMIT ?`
                )
                .bind('archived', pageLimit)
            : db
                .prepare(
                  `SELECT id
                   FROM product_variants
                   WHERE COALESCE(status, '') != ?
                     AND id > ?
                   ORDER BY id ASC
                   LIMIT ?`
                )
                .bind('archived', cursor, pageLimit);

        const { results: pageRows = [] } = await statement.all();
        if (!pageRows || pageRows.length === 0) {
          break;
        }

        const pageIds = pageRows.map((row) => row.id).filter(Boolean);
        if (pageIds.length === 0) {
          break;
        }

        const lastIdInPage = pageIds[pageIds.length - 1];
        if (cursor !== null && lastIdInPage === cursor) {
          break;
        }

        for (const chunk of chunkArray(pageIds, D1_CHUNK_SIZE)) {
          await demandService.refreshByVariantIds(chunk);
          await snapshotService.refreshByVariantIds(chunk);
          batches += 1;
        }

        totalVariants += pageIds.length;
        cursor = lastIdInPage;

        if (pageRows.length < pageLimit || pageRows.length > pageLimit) {
          break;
        }

        if (totalVariants >= maxVariants) {
          const nextCheck = await db
            .prepare(
              `SELECT id
               FROM product_variants
               WHERE COALESCE(status, '') != ?
                 AND id > ?
               ORDER BY id ASC
               LIMIT 1`
            )
            .bind('archived', cursor)
            .all();
          hasMore = (nextCheck?.results?.length || 0) > 0;
          break;
        }
      }

      // 2. 仅在尾页（!hasMore）或显式指定 includeGlobal=1 时执行全局投影重算、对账与过期安全表清理
      const shouldRunGlobal = !hasMore || forceGlobal;
      let inventoryDrift = null;
      let securityCleanup = null;

      if (shouldRunGlobal) {
        await productProjectionService.refreshAll();
        const systemStats = new SystemStatsProjectionRefreshService(db);
        await systemStats.refreshManageStats();
        await systemStats.refreshDashboardOverview();
        inventoryDrift = await reconcileInventoryBalances(db);
        securityCleanup = await cleanupExpiredSecurityState(db, Date.now());
      }

      return success(
        {
          variants: totalVariants,
          batches,
          chunkSize: D1_CHUNK_SIZE,
          hasMore,
          nextCursor: hasMore ? cursor : null,
          globalRefreshed: shouldRunGlobal,
          inventoryDrift,
          ...(securityCleanup ? { securityCleanup } : {}),
        },
        'Projection reconcile completed'
      );
    },
  });
}

/**
 * 库存余额对账（只读）：Σ(inventory_ledger.quantity_delta) vs
 * inventory_balances.on_hand，按变体报告差异。
 */
export async function reconcileInventoryBalances(db) {
  const { results: driftRows } = await db
    .prepare(
      `
      WITH ledger_totals AS (
        -- 预留 hold/release 与 inventory_reserved/inventory_released 只影响 reserved 不影响 on_hand，必须排除
        SELECT variant_id, COALESCE(SUM(quantity_delta), 0) AS ledger_sum
        FROM inventory_ledger
        WHERE variant_id IS NOT NULL
          AND event_type NOT IN (
            'reservation_hold',
            'reservation_release',
            'inventory_reserved',
            'inventory_released'
          )
        GROUP BY variant_id
      )
      SELECT
        COALESCE(ib.variant_id, lt.variant_id) AS variant_id,
        COALESCE(ib.on_hand, 0) AS balance_on_hand,
        COALESCE(lt.ledger_sum, 0) AS ledger_sum,
        COALESCE(ib.on_hand, 0) - COALESCE(lt.ledger_sum, 0) AS drift
      FROM inventory_balances ib
      FULL OUTER JOIN ledger_totals lt ON lt.variant_id = ib.variant_id
      WHERE COALESCE(ib.on_hand, 0) != COALESCE(lt.ledger_sum, 0)
      ORDER BY ABS(COALESCE(ib.on_hand, 0) - COALESCE(lt.ledger_sum, 0)) DESC
      LIMIT 100
    `
    )
    .all();

  const drifted = driftRows || [];
  if (drifted.length > 0) {
    console.warn(
      `[reconcile] inventory balance drift detected on ${drifted.length}+ variants ` +
        '(balance vs ledger sum); manual reconciliation required. Top items: ' +
        JSON.stringify(
          drifted.slice(0, 5).map((row) => ({
            variant_id: row.variant_id,
            balance: row.balance_on_hand,
            ledger: row.ledger_sum,
            drift: row.drift,
          }))
        )
    );
  }
  return { driftedCount: drifted.length, sample: drifted.slice(0, 5) };
}
