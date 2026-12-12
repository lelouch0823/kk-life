/**
 * 定时任务：读模型投影对账（reconcile）
 * 触发方式：外部 Cron 服务调用 GET/POST /api/cron/reconcile（建议低频，如每日）
 * 鉴权：Header Authorization: Bearer <CRON_SECRET>
 *
 * 目的（审查 C-M7）：demand/snapshot/product 等投影全部是"事件驱动增量更新"，
 * 任何一次漏写都会永久漂移且无自愈入口。本任务按变体维度带显式 LIMIT 分批重算，
 * 作为最终一致性的兜底对账。分批处理与单次上限避免超过 Workers CPU 限额。
 */

import { success, error } from '../utils/response.js';
import { isCronAuthorized } from '../utils/cron-auth.js';
import { chunkArray } from '../../lib/db/batch.js';
import { VariantDemandProjectionRefreshService } from '../../services/VariantDemandProjectionRefreshService.js';
import { VariantSnapshotProjectionRefreshService } from '../../services/VariantSnapshotProjectionRefreshService.js';
import { ProductProjectionRefreshService } from '../../services/ProductProjectionRefreshService.js';
import { SystemStatsProjectionRefreshService } from '../../services/SystemStatsProjectionRefreshService.js';

// D1 单条 SQL 绑定参数硬上限为 100；部分投影刷新语句含固定参数（如 timestamp），
// 控制单批 <= 90 避免 1 + 100 = 101 溢出崩溃
export const D1_CHUNK_SIZE = 90;
// 单次 Cron 请求处理的变体硬上限（可通过 ?limit= 与 ?cursor= 分段续跑）
export const DEFAULT_MAX_VARIANTS_PER_RUN = 1800;
const MAX_ALLOWED_VARIANTS_PER_RUN = 5000;

function parseReconcileParams(requestUrl) {
  let cursor = null;
  let maxVariants = DEFAULT_MAX_VARIANTS_PER_RUN;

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
  } catch {
    // 忽略非法 URL，回退默认参数
  }

  return { cursor, maxVariants };
}

export async function onRequest(context) {
  const { env, request } = context;

  if (!isCronAuthorized(request, env)) {
    return error('Unauthorized', 401);
  }

  try {
    const db = env.DB;
    const { cursor: initialCursor, maxVariants } = parseReconcileParams(request.url);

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
        // 防御性进度守卫：若游标无前进则中止循环
        break;
      }

      for (const chunk of chunkArray(pageIds, D1_CHUNK_SIZE)) {
        await demandService.refreshByVariantIds(chunk);
        await snapshotService.refreshByVariantIds(chunk);
        batches += 1;
      }

      totalVariants += pageIds.length;
      cursor = lastIdInPage;

      // 若返回条数小于请求页大小，或超过页大小（如非标准 mock 未遵守 LIMIT），表示本轮已取完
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

    // 2. 商品投影与系统统计全量重算
    await productProjectionService.refreshAll();
    const systemStats = new SystemStatsProjectionRefreshService(db);
    await systemStats.refreshManageStats();
    await systemStats.refreshDashboardOverview();

    // 3. R15.2（发现 16）：库存余额对账 dry-run——按变体对比 Σ(影响 on_hand 的 ledger 事件) 与当前余额
    const inventoryDrift = await reconcileInventoryBalances(db);

    return success(
      {
        variants: totalVariants,
        batches,
        chunkSize: D1_CHUNK_SIZE,
        hasMore,
        nextCursor: hasMore ? cursor : null,
        inventoryDrift,
      },
      'Projection reconcile completed'
    );
  } catch (err) {
    console.error('Cron reconcile failed:', err);
    return error(`Reconcile Failed: ${err.message}`, 500);
  }
}

/**
 * 库存余额对账（只读）：Σ(inventory_ledger.quantity_delta) vs
 * inventory_balances.on_hand，按变体报告差异。
 * ledger 是 append-only 台账（所有写路径与余额同 batch 落账），理论上
 * Σ=on_hand 恒成立；漂移意味着存在绕过台账的写入（如修复前的目录直改），
 * 需要人工对账修复。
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
