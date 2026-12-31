/**
 * PreorderVisualTriageService — 预订单阶段二「无标实拍图视觉向量归并」服务（Fail-Closed，绝不自动拍板）
 *
 * 职责：
 * 1. Outbox 消费者业务实现 `processOutboxEvent`：
 *    - 读取待审结果行与 R2 实拍图 → 复用 VisualSearchService（SHA-256 Content Hash KV 缓存 +
 *      Int8 精确余弦检索 + 配额硬熔断 + 非卖品隔离）；
 *    - 聚合四条采购线索（历史底价/原供应商、可调拨现货、跨店同款待采合单线索）；
 *    - 按高/中/低三档置信度落库，状态置 `ready` 等待人工决策；
 *    - 图片缺失/损坏/超体积/索引未就绪/Provider 未配置/配额超限/检索失败等统一 Fail-Closed 落
 *      `low` + `new_sourcing` 并写脱敏原因码（正常完成消费，绝不污染死信队列）；仅 D1 持久化异常向外抛出交 Outbox 重试。
 * 2. 人工确认动作（返回纯语句供路由 `runIdempotentCommand.prepareAtomicBatch` 单批原子提交）：
 *    - `prepareConfirmLink`：原子回写订单行与头表绑定历史 SKU/变体 + DemandService 需求净差额同步 +
 *      结果行 `linked` CAS 状态守卫 + 时间轴 + Outbox；
 *    - `prepareConfirmSourcing`：确认转新供应商寻源（`sourcing_confirmed`）；
 *    - `prepareRerun`：重置 `run_seq + 1` 重新排队并写入新 Outbox 事件。
 *
 * 安全边界：返回的 DTO 含采购底价与供应商信息，**调用方必须已校验成本/采购查看权限**。
 */

import {
  buildOrderDemandSyncTransitionsByLines,
} from '../api/utils/order-demand-sync.js';
import { parseJsonArray, parseJsonObject, safeJsonParse } from '../api/utils/json.js';
import { generateId, now } from '../api/utils/id.js';
import { D1_MAX_BATCH_SIZE } from '../api/utils/constants.js';
import { buildPreviousWriteAssertionStatement } from '../lib/db/assertions.js';
import { BadRequestError, ConflictError, NotFoundError } from '../lib/hono/errors.js';
import { DomainOutboxRepository } from '../repositories/DomainOutboxRepository.js';
import { OrderTimelineRepository } from '../repositories/OrderTimelineRepository.js';
import { getLastPurchasePricesByVariant } from '../repositories/purchase-order-links.js';
import { DOMAIN_EVENT_CATALOG } from './DomainEventCatalog.js';
import { DemandService } from './DemandService.js';
import { extractLineColorSize } from './PreorderRuleCheckService.js';
import { resolveVisualSearchConfig } from './visual-search/config.js';
import { VisualSearchService } from './visual-search/VisualSearchService.js';
import { buildPreorderVisualTriageOutboxStatements } from './preorder-triage/preorder-triage-events.js';
import { isMissingTableError } from './_shared/procurement-settings.js';

export const DEFAULT_TRIAGE_HIGH_SCORE = 0.85;
export const DEFAULT_TRIAGE_MEDIUM_SCORE = 0.65;
export const MAX_TRIAGE_CANDIDATES = 3;
export const MIN_TRIAGE_SIMILARITY = 0.45;
export const MAX_TRIAGE_VARIANTS_PER_CANDIDATE = 10;
const SAFE_SCORE_MIN = 0.1;
const SAFE_SCORE_MAX = 1.0;
const EXTERNAL_URL_RE = /^https?:\/\//i;
const DEFAULT_SEARCH_TIMEOUT_MS = 20_000;
const DEFAULT_BATCH_BUDGET_MS = 45_000;
const SEARCH_CONCURRENCY = 3;
const MERGE_CLUE_ACTIVE_ORDER_STATUSES = Object.freeze(['pending', 'confirmed', 'production']);
// 人工确认关联历史款仅允许处于预订单活跃初始态的订单，避免向生产/履约中或终态单写入错误预留
const CONFIRM_LINK_ALLOWED_ORDER_STATUSES = new Set(['pending', 'confirmed']);
const TRIAGE_INACTIVE_ORDER_STATUS_LIST = Object.freeze([
  'void',
  'rejected',
  'cancelled',
  'fulfilled',
  'delivered',
]);
const TRIAGE_INACTIVE_ORDER_STATUSES = new Set(TRIAGE_INACTIVE_ORDER_STATUS_LIST);
// 与上方 TRIAGE_INACTIVE_ORDER_STATUSES 内存校验严格 1:1 对齐的 SQL 级并发守卫（防止并发归档/作废/完结绕过前置读取）
const ACTIVE_ORDER_TRIAGE_GUARD_SQL = `EXISTS (
  SELECT 1 FROM orders o
  WHERE o.id = preorder_visual_triage_results.order_id
    AND o.archived_at IS NULL
    AND o.status NOT IN (${TRIAGE_INACTIVE_ORDER_STATUS_LIST.map((s) => `'${s}'`).join(', ')})
)`;

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function withTimeout(promise, timeoutMs, code, message) {
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(message);
      err.code = code;
      reject(err);
    }, timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function buildLeaseBudgetError() {
  const err = new Error('预订单视觉归并单批处理超出墙钟预算，剩余待处理行交 Outbox 重试');
  err.code = 'PREORDER_TRIAGE_LEASE_BUDGET';
  return err;
}

/**
 * 解析并校验置信度分档阈值（非法配置回退默认，始终保证 high > medium）。
 */
export function resolveTriageScoreThresholds(env = {}) {
  const parseThreshold = (raw, fallback) => {
    const n = Number(raw);
    if (!Number.isFinite(n) || n < SAFE_SCORE_MIN || n > SAFE_SCORE_MAX) return fallback;
    return n;
  };
  const high = parseThreshold(env?.PREORDER_TRIAGE_HIGH_SCORE, DEFAULT_TRIAGE_HIGH_SCORE);
  let medium = parseThreshold(env?.PREORDER_TRIAGE_MEDIUM_SCORE, DEFAULT_TRIAGE_MEDIUM_SCORE);
  if (medium >= high) medium = DEFAULT_TRIAGE_MEDIUM_SCORE;
  if (medium >= high) {
    return { high: DEFAULT_TRIAGE_HIGH_SCORE, medium: DEFAULT_TRIAGE_MEDIUM_SCORE };
  }
  return { high, medium };
}

/**
 * 纯函数：按最高分映射三档置信度与推荐动作。
 */
export function classifyTriageConfidence(topScore, thresholds = {
  high: DEFAULT_TRIAGE_HIGH_SCORE,
  medium: DEFAULT_TRIAGE_MEDIUM_SCORE,
}) {
  const score = Number(topScore);
  const safeScore = Number.isFinite(score) && score > 0 ? score : 0;
  if (safeScore >= thresholds.high) {
    return { confidenceTier: 'high', recommendedAction: 'link_history', topScore: safeScore };
  }
  if (safeScore >= thresholds.medium) {
    return {
      confidenceTier: 'medium',
      recommendedAction: 'compare_candidates',
      topScore: safeScore,
    };
  }
  return { confidenceTier: 'low', recommendedAction: 'new_sourcing', topScore: safeScore };
}

function toFileUrl(fileId) {
  const id = String(fileId || '').trim();
  if (!id || EXTERNAL_URL_RE.test(id)) return null;
  if (id.startsWith('/file/')) return id;
  return `/file/${encodeURIComponent(id)}`;
}

/**
 * 预审降级原因码白名单（与前端 `order.precheck.errorReason` 词典键集合严格 1:1，防泄露任意上游错误码并避免前端死键）。
 */
export const PREORDER_TRIAGE_ERROR_REASON_CODES = Object.freeze([
  'R2_OBJECT_MISSING',
  'R2_NOT_CONFIGURED',
  'R2_STORAGE_KEY_MISSING',
  'R2_READ_FAILED',
  'IMAGE_FILE_MISSING',
  'IMAGE_TOO_LARGE',
  'INVALID_IMAGE',
  'VISUAL_SEARCH_INDEX_NOT_READY',
  'VISUAL_INDEX_REBUILDING',
  'VISUAL_SEARCH_QUOTA_EXCEEDED',
  'VISUAL_PROVIDER_NOT_CONFIGURED',
  'VISUAL_SEARCH_DISABLED',
  'VISUAL_SEARCH_UNAVAILABLE',
  'VISUAL_SEARCH_ERROR',
  'VISUAL_EMBEDDING_EMPTY',
  'VISUAL_EMBEDDING_DIM_MISMATCH',
  'VISUAL_AI_BINDING_MISSING',
  'VISUAL_PROVIDER_UPSTREAM_ERROR',
  'VISUAL_PROVIDER_UNSUPPORTED',
  'VISUAL_EMBEDDING_TIMEOUT',
  'PREORDER_TRIAGE_SEARCH_TIMEOUT',
]);

const PREORDER_TRIAGE_ERROR_REASON_SET = new Set(PREORDER_TRIAGE_ERROR_REASON_CODES);

function toSafeErrorReasonCode(error, fallback = 'VISUAL_SEARCH_UNAVAILABLE') {
  const safeFallback = PREORDER_TRIAGE_ERROR_REASON_SET.has(fallback)
    ? fallback
    : 'VISUAL_SEARCH_UNAVAILABLE';
  const code = String(error?.code || error?.reasonCode || '').trim().toUpperCase();
  if (PREORDER_TRIAGE_ERROR_REASON_SET.has(code)) return code;
  const message = String(error?.message || '');
  const upperMessage = message.toUpperCase();
  for (const allowed of PREORDER_TRIAGE_ERROR_REASON_SET) {
    if (upperMessage.includes(allowed)) return allowed;
  }
  if (/quota/i.test(message)) return 'VISUAL_SEARCH_QUOTA_EXCEEDED';
  if (/index|snapshot/i.test(message)) return 'VISUAL_SEARCH_INDEX_NOT_READY';
  return safeFallback;
}

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const view = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < view.length; i += 1) {
    hex += view[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function toNonNegativeInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function mapOrderLineForDemand(row = {}) {
  return {
    id: row.id,
    orderLineId: row.id,
    productId: row.product_id || null,
    variantId: row.variant_id || null,
    quantity: toNonNegativeInt(row.ordered_qty),
    ordered_qty: toNonNegativeInt(row.ordered_qty),
    cancelled_qty: toNonNegativeInt(row.cancelled_qty),
    shipped_qty: toNonNegativeInt(row.shipped_qty),
  };
}

function chooseDefaultVariant(variants, { color = '', size = '' } = {}) {
  if (!Array.isArray(variants) || variants.length === 0) return null;
  if (!color && !size) return variants[0];

  let best = variants[0];
  let bestScore = -1;
  for (const v of variants) {
    const opts = Object.values(parseJsonObject(v.options_values, {}))
      .map((val) => String(val || '').toLowerCase())
      .join(' ');
    let score = 0;
    if (color && opts.includes(color)) score += 2;
    if (size && opts.includes(size)) score += 2;
    if (score > bestScore) {
      bestScore = score;
      best = v;
    }
  }
  return best;
}

export class PreorderVisualTriageService {
  constructor(db, deps = {}) {
    this.db = db;
    this.now = typeof deps.now === 'function' ? deps.now : now;
    this.uuid = typeof deps.uuid === 'function' ? deps.uuid : generateId;
    this.demandService = deps.demandService || new DemandService(db);
    this.timelineRepo = deps.timelineRepo || new OrderTimelineRepository(db);
    this.domainOutboxRepo =
      deps.domainOutboxRepo ||
      new DomainOutboxRepository(db, { now: this.now, uuid: this.uuid });
  }

  // ───────────────────────────────────────────────────────────────────────
  // 读取 DTO（内部使用，路由层必须鉴权）
  // ───────────────────────────────────────────────────────────────────────

  async _queryRows({
    orderId = null,
    status = null,
    page = 1,
    limit = 50,
    storeIds = null,
  } = {}) {
    const safeLimit = Math.min(50, Math.max(1, Math.trunc(Number(limit) || 20)));
    const safePage = Math.max(1, Math.trunc(Number(page) || 1));
    if (Array.isArray(storeIds) && storeIds.length === 0) {
      return { items: [], total: 0, page: safePage, limit: safeLimit };
    }

    const conditions = [];
    const params = [];
    if (orderId) {
      conditions.push('t.order_id = ?');
      params.push(orderId);
    }
    if (status) {
      conditions.push('t.status = ?');
      params.push(status);
    }
    if (Array.isArray(storeIds)) {
      conditions.push(
        't.order_id IN (SELECT id FROM orders WHERE archived_at IS NULL AND store_id IN (SELECT value FROM json_each(?)))'
      );
      params.push(JSON.stringify(storeIds));
    }
    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const offset = (safePage - 1) * safeLimit;

    const countRow = await this.db
      .prepare(
        `SELECT COUNT(*) AS total
         FROM preorder_visual_triage_results t
         INNER JOIN orders o ON o.id = t.order_id AND o.archived_at IS NULL
         ${whereSql}`
      )
      .bind(...params)
      .first();
    const total = Number(countRow?.total || 0);

    const columns = `
      t.id, t.order_id, t.order_line_id, t.image_file_id, t.content_hash,
      t.confidence_tier, t.recommended_action, t.top_score, t.candidates_json,
      t.clues_json, t.status, t.trigger_event_id, t.run_seq, t.attempt_count,
      t.error_message, t.reviewed_by, t.reviewed_at, t.review_note,
      t.resolved_product_id, t.resolved_variant_id, t.created_at, t.updated_at,
      o.order_no AS order_no, o.store_name_snapshot AS store_name_snapshot,
      ol.id AS line_join_id,
      ol.snapshot_name AS line_snapshot_name, ol.snapshot_sku AS line_snapshot_sku,
      ol.ordered_qty AS line_ordered_qty, ol.snapshot_image AS line_snapshot_image,
      ol.variant_id AS line_variant_id
    `;
    const { results = [] } = await this.db
      .prepare(
        `SELECT ${columns}
         FROM preorder_visual_triage_results t
         INNER JOIN orders o ON o.id = t.order_id AND o.archived_at IS NULL
         LEFT JOIN order_lines ol ON ol.id = t.order_line_id
         ${whereSql}
         ORDER BY t.created_at ASC, t.id ASC
         LIMIT ? OFFSET ?`
      )
      .bind(...params, safeLimit, offset)
      .all();

    return {
      total,
      page: safePage,
      limit: safeLimit,
      items: (results || []).map((row) => this.toTriageItemDto(row)),
    };
  }

  async listByOrderId(orderId, { limit = 50 } = {}) {
    const res = await this._queryRows({ orderId, page: 1, limit });
    return res.items;
  }

  async listQueue({ orderId = null, status = null, page = 1, limit = 20, storeIds = null } = {}) {
    return this._queryRows({ orderId, status, page, limit, storeIds });
  }

  toTriageItemDto(row) {
    const candidates = parseJsonArray(row.candidates_json, []);
    const clues = parseJsonObject(row.clues_json, {});
    const lineSnapshotImage = row.line_snapshot_image || null;
    return {
      id: row.id,
      orderId: row.order_id,
      orderNo: row.order_no || null,
      storeName: row.store_name_snapshot || null,
      orderLineId: row.order_line_id,
      imageFileId: row.image_file_id || null,
      imageUrl: toFileUrl(row.image_file_id || lineSnapshotImage),
      contentHash: row.content_hash || '',
      confidenceTier: row.confidence_tier || 'low',
      recommendedAction: row.recommended_action || 'new_sourcing',
      topScore: Number(row.top_score || 0),
      status: row.status || 'pending',
      errorMessage: row.error_message || null,
      candidates: Array.isArray(candidates) ? candidates : [],
      clues,
      reviewedBy: row.reviewed_by || null,
      reviewedAt: row.reviewed_at || null,
      reviewNote: row.review_note || null,
      resolvedProductId: row.resolved_product_id || null,
      resolvedVariantId: row.resolved_variant_id || null,
      line: row.line_join_id
        ? {
            snapshotName: row.line_snapshot_name || '',
            snapshotSku: row.line_snapshot_sku || null,
            orderedQty: Number(row.line_ordered_qty || 0),
            snapshotImage: lineSnapshotImage,
            variantId: row.line_variant_id || null,
          }
        : null,
      createdAt: Number(row.created_at || 0),
      updatedAt: Number(row.updated_at || 0),
    };
  }

  // ───────────────────────────────────────────────────────────────────────
  // 异步消费者实现
  // ───────────────────────────────────────────────────────────────────────

  async _loadPendingResultRows(orderId, resultId = null) {
    const whereResult = resultId ? 'AND t.id = ?' : '';
    const params = resultId ? [orderId, resultId] : [orderId];
    const { results = [] } = await this.db
      .prepare(
        `SELECT t.id, t.order_id, t.order_line_id, t.image_file_id, t.run_seq
         FROM preorder_visual_triage_results t
         INNER JOIN orders o ON o.id = t.order_id AND o.archived_at IS NULL
         LEFT JOIN order_lines ol ON ol.id = t.order_line_id
         WHERE t.order_id = ? AND t.status = 'pending'
           AND (
             ol.id IS NULL
             OR (
               ol.variant_id IS NULL
               AND COALESCE(ol.display_status, '') <> 'cancelled'
               AND COALESCE(ol.cancelled_qty, 0) = 0
             )
           )
           ${whereResult}
         ORDER BY t.created_at ASC, t.id ASC
         LIMIT 50`
      )
      .bind(...params)
      .all();
    return results || [];
  }

  async _loadFilesByIds(fileIds) {
    const uniqueIds = [...new Set((fileIds || []).filter(Boolean))];
    const map = new Map();
    if (uniqueIds.length === 0) return map;
    try {
      const { results = [] } = await this.db
        .prepare(
          `SELECT id, storage_key, mime_type, size, content_hash
           FROM files
           WHERE id IN (SELECT value FROM json_each(?)) AND is_deleted = 0`
        )
        .bind(JSON.stringify(uniqueIds))
        .all();
      for (const row of results || []) map.set(row.id, row);
    } catch (error) {
      if (isMissingTableError(error)) return map;
      throw error;
    }
    return map;
  }

  async _fetchAndSearchImage({
    env,
    file,
    visualSearchService,
    config,
    searchTimeoutMs = DEFAULT_SEARCH_TIMEOUT_MS,
    executionCtx = null,
  }) {
    if (!env?.R2_BUCKET || typeof env.R2_BUCKET.get !== 'function') {
      return { degradedReason: 'R2_NOT_CONFIGURED' };
    }
    if (!file?.storage_key) {
      return { degradedReason: 'R2_STORAGE_KEY_MISSING' };
    }

    const r2Obj = await env.R2_BUCKET.get(file.storage_key);
    if (!r2Obj) {
      return { degradedReason: 'R2_OBJECT_MISSING' };
    }

    const objectSize = Number(r2Obj.size);
    if (Number.isFinite(objectSize) && objectSize > config.maxImageBytes) {
      await r2Obj.body?.cancel?.().catch(() => {});
      return { degradedReason: 'IMAGE_TOO_LARGE' };
    }

    const bytes = new Uint8Array(await r2Obj.arrayBuffer());
    if (bytes.byteLength === 0 || bytes.byteLength > config.maxImageBytes) {
      return { degradedReason: 'IMAGE_TOO_LARGE' };
    }

    const contentHash = await sha256Hex(bytes);
    try {
      // 透传 executionCtx 供 VisualSearchService 内部向量 KV 缓存 safeWaitUntil 保活。
      // 注：VisualSearchService.searchByImage 不支持 signal 参数，这里为软超时；
      // 超时后由 _persistTriageOutcome 的 status='pending' + run_seq CAS 防止迟到结果覆盖。
      const result = await withTimeout(
        visualSearchService.searchByImage({
          imageBytes: bytes,
          limit: 12,
          quotaScope: 'backfill',
          executionCtx: executionCtx || undefined,
        }),
        searchTimeoutMs,
        'PREORDER_TRIAGE_SEARCH_TIMEOUT',
        '预订单视觉归并检索超时'
      );
      const rawMatches = Array.isArray(result?.matches) ? result.matches : [];
      const filtered = rawMatches
        .filter(
          (item) =>
            item?.productRow?.id &&
            Number(item?.visualMatch?.similarity || 0) >= MIN_TRIAGE_SIMILARITY
        )
        .slice(0, MAX_TRIAGE_CANDIDATES);
      return {
        contentHash,
        rawMatches: filtered,
        cacheHit: Boolean(result?.meta?.cacheHit),
        degradedReason: null,
      };
    } catch (error) {
      const reasonCode = toSafeErrorReasonCode(error);
      console.warn(
        `[PreorderVisualTriage] 视觉检索降级转新供应商寻源（${reasonCode}）:`,
        String(error?.message || error).slice(0, 200)
      );
      return { contentHash, rawMatches: [], cacheHit: false, degradedReason: reasonCode };
    }
  }

  async _loadCandidateVariants(productIds) {
    if (productIds.length === 0) return new Map();
    try {
      const { results = [] } = await this.db
        .prepare(
          `SELECT id, product_id, sku, moq, order_step, pack_size, options_values, image_id, created_at
           FROM product_variants
           WHERE status = 'active' AND product_id IN (SELECT value FROM json_each(?))
           ORDER BY created_at ASC, id ASC
           LIMIT 200`
        )
        .bind(JSON.stringify(productIds))
        .all();
      const map = new Map();
      for (const row of results || []) {
        if (!map.has(row.product_id)) map.set(row.product_id, []);
        map.get(row.product_id).push(row);
      }
      return map;
    } catch (error) {
      if (isMissingTableError(error)) return new Map();
      throw error;
    }
  }

  async _loadSupplierMap(variantIds) {
    const map = new Map();
    if (variantIds.length === 0) return map;
    try {
      const { results = [] } = await this.db
        .prepare(
          `SELECT variant_id, supplier_name, supplier_code, purchase_price, currency
           FROM variant_upstream_codes
           WHERE status = 'active' AND variant_id IN (SELECT value FROM json_each(?))
           ORDER BY is_primary DESC, sort_order ASC, updated_at DESC`
        )
        .bind(JSON.stringify(variantIds))
        .all();
      for (const row of results || []) {
        if (!map.has(row.variant_id)) map.set(row.variant_id, row);
      }
    } catch (error) {
      if (isMissingTableError(error)) return map;
      throw error;
    }
    return map;
  }

  async _loadMinPurchasePriceMap(variantIds) {
    const map = new Map();
    if (variantIds.length === 0) return map;
    try {
      const { results = [] } = await this.db
        .prepare(
          `SELECT poi.variant_id, MIN(poi.unit_cost) AS min_purchase_price
           FROM purchase_order_items poi
           JOIN purchase_orders po ON po.id = poi.po_id
           WHERE po.status != 'cancelled'
             AND poi.unit_cost IS NOT NULL
             AND poi.unit_cost > 0
             AND poi.variant_id IN (SELECT value FROM json_each(?))
           GROUP BY poi.variant_id`
        )
        .bind(JSON.stringify(variantIds))
        .all();
      for (const row of results || []) {
        map.set(row.variant_id, Number(row.min_purchase_price));
      }
    } catch (error) {
      if (isMissingTableError(error)) return map;
      throw error;
    }
    return map;
  }

  async _loadGlobalInventoryMap(variantIds) {
    const map = new Map();
    if (variantIds.length === 0) return map;
    try {
      const { results = [] } = await this.db
        .prepare(
          `SELECT pv.id AS variant_id, pv.stock_quantity, ib.on_hand, ib.reserved, ib.available
           FROM product_variants pv
           LEFT JOIN inventory_balances ib ON ib.variant_id = pv.id
           WHERE pv.id IN (SELECT value FROM json_each(?))`
        )
        .bind(JSON.stringify(variantIds))
        .all();
      for (const row of results || []) {
        const onHand =
          row.on_hand !== null && row.on_hand !== undefined
            ? toNonNegativeInt(row.on_hand)
            : toNonNegativeInt(row.stock_quantity);
        const reserved = toNonNegativeInt(row.reserved);
        const available =
          row.available !== null && row.available !== undefined
            ? toNonNegativeInt(row.available)
            : Math.max(onHand - reserved, 0);
        map.set(row.variant_id, {
          globalOnHand: onHand,
          globalReserved: reserved,
          globalAvailable: available,
        });
      }
    } catch (error) {
      if (isMissingTableError(error)) return map;
      throw error;
    }
    return map;
  }

  async _loadPeerStoreStockMap(variantIds, storeId) {
    const map = new Map();
    if (variantIds.length === 0) return map;
    try {
      const { results = [] } = await this.db
        .prepare(
          `SELECT sib.variant_id, SUM(sib.on_hand) AS peer_stock
           FROM store_inventory_balances sib
           JOIN stores st ON st.id = sib.store_id
           WHERE st.is_active = 1
             AND st.has_local_inventory = 1
             AND st.share_inventory_to_peers = 1
             AND sib.variant_id IN (SELECT value FROM json_each(?))
             AND sib.store_id <> ?
           GROUP BY sib.variant_id`
        )
        .bind(JSON.stringify(variantIds), String(storeId || ''))
        .all();
      for (const row of results || []) {
        map.set(row.variant_id, toNonNegativeInt(row.peer_stock));
      }
    } catch (error) {
      if (isMissingTableError(error)) return map;
      throw error;
    }
    return map;
  }

  async _loadMergeClueMap(variantIds, orderId, currentStoreId = null) {
    const map = new Map();
    const uniqueVariantIds = [...new Set((variantIds || []).filter(Boolean))];
    if (uniqueVariantIds.length === 0) return map;

    const vidJson = JSON.stringify(uniqueVariantIds);
    const statusJson = JSON.stringify(MERGE_CLUE_ACTIVE_ORDER_STATUSES);
    const normalizedStoreId = currentStoreId ? String(currentStoreId) : null;
    const activeFilterSql = `
      AND o.archived_at IS NULL
      AND o.status IN (SELECT value FROM json_each(?))
      AND o.id <> ?
      AND (? IS NULL OR o.store_id IS NULL OR o.store_id <> ?)
      AND ol.display_status IN ('unprocured', 'partially_procured')
      AND (ol.ordered_qty - COALESCE(ol.cancelled_qty, 0) - COALESCE(ol.procured_qty, 0)) > 0
    `;

    try {
      const [aggRes, sampleRes] = await Promise.all([
        this.db
          .prepare(
            `WITH tv AS MATERIALIZED (SELECT value AS vid FROM json_each(?))
             SELECT tv.vid AS variant_id,
                    COUNT(DISTINCT ol.order_id) AS order_count,
                    COUNT(DISTINCT CASE WHEN o.store_id <> ? THEN o.store_id END) AS other_store_count,
                    COALESCE(SUM(MAX(ol.ordered_qty - COALESCE(ol.cancelled_qty, 0) - COALESCE(ol.procured_qty, 0), 0)), 0) AS total_unmet_qty
             FROM tv
             CROSS JOIN order_lines ol INDEXED BY idx_order_lines_variant_status_created ON ol.variant_id = tv.vid
             CROSS JOIN orders o ON o.id = ol.order_id
             WHERE 1 = 1 ${activeFilterSql}
             GROUP BY tv.vid`
          )
          .bind(
            vidJson,
            normalizedStoreId || '',
            statusJson,
            orderId,
            normalizedStoreId,
            normalizedStoreId
          )
          .all(),
        this.db
          .prepare(
            `WITH tv AS MATERIALIZED (SELECT value AS vid FROM json_each(?)),
             ranked AS (
               SELECT tv.vid AS variant_id, ol.order_id, o.order_no, o.store_id, o.store_name_snapshot,
                      SUM(MAX(ol.ordered_qty - COALESCE(ol.cancelled_qty, 0) - COALESCE(ol.procured_qty, 0), 0)) AS unmet_qty,
                      ROW_NUMBER() OVER (PARTITION BY tv.vid ORDER BY MIN(o.created_at) ASC, ol.order_id ASC) AS rn
               FROM tv
               CROSS JOIN order_lines ol INDEXED BY idx_order_lines_variant_status_created ON ol.variant_id = tv.vid
               CROSS JOIN orders o ON o.id = ol.order_id
               WHERE 1 = 1 ${activeFilterSql}
               GROUP BY tv.vid, ol.order_id
             )
             SELECT variant_id, order_id, order_no, store_id, store_name_snapshot, unmet_qty
             FROM ranked
             WHERE rn <= 5
             ORDER BY variant_id ASC, rn ASC`
          )
          .bind(vidJson, statusJson, orderId, normalizedStoreId, normalizedStoreId)
          .all(),
      ]);

      for (const vid of uniqueVariantIds) {
        map.set(vid, {
          orderCount: 0,
          otherStoreCount: 0,
          totalUnmetQty: 0,
          sampleOrders: [],
        });
      }
      for (const row of aggRes.results || []) {
        map.set(row.variant_id, {
          orderCount: Number(row.order_count || 0),
          otherStoreCount: Number(row.other_store_count || 0),
          totalUnmetQty: Number(row.total_unmet_qty || 0),
          sampleOrders: map.get(row.variant_id)?.sampleOrders || [],
        });
      }
      for (const row of sampleRes.results || []) {
        const bucket = map.get(row.variant_id);
        if (!bucket || bucket.sampleOrders.length >= 5) continue;
        bucket.sampleOrders.push({
          orderId: row.order_id,
          orderNo: row.order_no || '',
          storeId: row.store_id || null,
          storeName: row.store_name_snapshot || null,
          quantity: Number(row.unmet_qty || 0),
        });
      }
    } catch (error) {
      if (isMissingTableError(error)) return map;
      throw error;
    }
    return map;
  }

  async _loadSameImageOrderClue(contentHash, orderId) {
    if (!contentHash) return { sameImageOrderCount: 0, sameImageOrders: [] };
    try {
      const { results = [] } = await this.db
        .prepare(
          `SELECT t.order_id, o.order_no
           FROM preorder_visual_triage_results t
           JOIN orders o ON o.id = t.order_id
           WHERE t.content_hash = ?
             AND t.order_id <> ?
             AND o.archived_at IS NULL
             AND o.status IN ('pending', 'confirmed')
           GROUP BY t.order_id, o.order_no
           ORDER BY MIN(t.created_at) ASC
           LIMIT 20`
        )
        .bind(contentHash, orderId)
        .all();
      const rows = results || [];
      return {
        sameImageOrderCount: rows.length,
        sameImageOrders: rows.slice(0, 5).map((r) => ({
          orderId: r.order_id,
          orderNo: r.order_no || '',
        })),
      };
    } catch (error) {
      if (isMissingTableError(error)) return { sameImageOrderCount: 0, sameImageOrders: [] };
      throw error;
    }
  }

  async _enrichLineCandidates({
    rawMatches,
    lineSpecs = {},
    orderId,
    storeId,
    contentHash,
    cacheHit = false,
    degradedReason = null,
    clueCache = null,
  }) {
    if (!rawMatches || rawMatches.length === 0) {
      const sameImageClue = await this._loadSameImageOrderClue(contentHash, orderId);
      return {
        candidates: [],
        clues: {
          cacheHit: Boolean(cacheHit),
          degradedReason: degradedReason || null,
          ...sameImageClue,
        },
      };
    }

    const productIds = [...new Set(rawMatches.map((m) => m.productRow.id))];
    const variantsByProduct = await this._loadCandidateVariants(productIds);

    const prepared = [];
    for (const match of rawMatches) {
      const variants = variantsByProduct.get(match.productRow.id) || [];
      const defaultVariant = chooseDefaultVariant(variants, lineSpecs);
      if (!defaultVariant) continue;
      prepared.push({ match, variants, defaultVariant });
    }

    const allClueVariantIds = [
      ...new Set(
        prepared.flatMap((p) =>
          p.variants
            .slice(0, MAX_TRIAGE_VARIANTS_PER_CANDIDATE)
            .map((v) => v.id)
            .filter(Boolean)
        )
      ),
    ];
    const cacheKey = `${storeId || ''}:${contentHash || ''}:${[...allClueVariantIds].sort().join(',')}`;
    let cluesPromise = clueCache instanceof Map ? clueCache.get(cacheKey) : null;
    if (!cluesPromise) {
      cluesPromise = Promise.all([
        getLastPurchasePricesByVariant({ db: this.db, variantIds: allClueVariantIds }).catch((err) => {
          if (isMissingTableError(err)) return {};
          throw err;
        }),
        this._loadMinPurchasePriceMap(allClueVariantIds),
        this._loadSupplierMap(allClueVariantIds),
        this._loadGlobalInventoryMap(allClueVariantIds),
        this._loadPeerStoreStockMap(allClueVariantIds, storeId),
        this._loadMergeClueMap(allClueVariantIds, orderId, storeId),
        this._loadSameImageOrderClue(contentHash, orderId),
      ]);
      if (clueCache instanceof Map) clueCache.set(cacheKey, cluesPromise);
    }

    const [
      lastPriceMap,
      minPriceMap,
      supplierMap,
      globalInventoryMap,
      peerStoreStockMap,
      mergeClueMap,
      sameImageClue,
    ] = await cluesPromise;

    const buildCluesForVariant = (vid, maxSamples = 5) => {
      const supplier = supplierMap.get(vid) || null;
      const globalInv = globalInventoryMap.get(vid) || {
        globalOnHand: 0,
        globalReserved: 0,
        globalAvailable: 0,
      };
      const mergeClue = mergeClueMap.get(vid) || {
        orderCount: 0,
        otherStoreCount: 0,
        totalUnmetQty: 0,
        sampleOrders: [],
      };
      return {
        purchase: {
          lastPurchasePrice:
            lastPriceMap && lastPriceMap[vid] != null ? Number(lastPriceMap[vid]) : null,
          minPurchasePrice:
            minPriceMap.get(vid) != null ? Number(minPriceMap.get(vid)) : null,
          currency: supplier?.currency || 'CNY',
          supplierName: supplier?.supplier_name || null,
          supplierCode: supplier?.supplier_code || null,
          upstreamPurchasePrice:
            supplier?.purchase_price != null ? Number(supplier.purchase_price) : null,
        },
        inventory: {
          ...globalInv,
          peerStoreStock: peerStoreStockMap.get(vid) || 0,
        },
        merge: {
          orderCount: mergeClue.orderCount || 0,
          otherStoreCount: mergeClue.otherStoreCount || 0,
          totalUnmetQty: mergeClue.totalUnmetQty || 0,
          sampleOrders: (mergeClue.sampleOrders || []).slice(0, maxSamples),
        },
      };
    };

    const candidates = prepared.map(({ match, variants, defaultVariant }) => {
      const vid = defaultVariant.id;
      const product = match.productRow;
      const globalInv = globalInventoryMap.get(vid) || {
        globalOnHand: 0,
        globalReserved: 0,
        globalAvailable: 0,
      };
      const firstImageId =
        match.visualMatch?.matchedFileId ||
        defaultVariant.image_id ||
        parseJsonArray(product.images, [])[0] ||
        null;
      const variantOptionEntries = variants
        .slice(0, MAX_TRIAGE_VARIANTS_PER_CANDIDATE)
        .map((v) => {
          const vClues = buildCluesForVariant(v.id, 3);
          return {
            variantId: v.id,
            sku: v.sku || '',
            options: parseJsonObject(v.options_values, {}),
            moq: Number(v.moq || 1),
            orderStep: Number(v.order_step || 1),
            packSize: Number(v.pack_size || 1),
            clues: vClues,
            availableQuantity: vClues.inventory.globalAvailable,
          };
        });

      const similarity = Number(match.visualMatch?.similarity || 0);
      return {
        productId: product.id,
        variantId: vid,
        name: product.name || '',
        brand: product.brand || '',
        series: product.series || '',
        category: product.category || '',
        sku: defaultVariant.sku || null,
        imageFileId: firstImageId,
        imageUrl: toFileUrl(firstImageId),
        similarity,
        availableQuantity: globalInv.globalAvailable,
        moq: Number(defaultVariant.moq || 1),
        orderStep: Number(defaultVariant.order_step || 1),
        packSize: Number(defaultVariant.pack_size || 1),
        variants: variantOptionEntries,
        clues: buildCluesForVariant(vid, 5),
      };
    });

    return {
      candidates,
      clues: {
        cacheHit: Boolean(cacheHit),
        degradedReason: degradedReason || null,
        ...sameImageClue,
      },
    };
  }

  async _loadLineSpecsMap(orderLineIds) {
    const map = new Map();
    const uniqueIds = [...new Set((orderLineIds || []).filter(Boolean))];
    if (uniqueIds.length === 0) return map;
    const { results = [] } = await this.db
      .prepare(
        `SELECT id, snapshot_name, snapshot_sku, snapshot_specs, ordered_qty
         FROM order_lines
         WHERE id IN (SELECT value FROM json_each(?))`
      )
      .bind(JSON.stringify(uniqueIds))
      .all();
    for (const row of results || []) {
      const specs = parseJsonObject(row.snapshot_specs, {});
      map.set(row.id, {
        ...extractLineColorSize({ specs }),
        name: row.snapshot_name || '',
        sku: row.snapshot_sku || null,
      });
    }
    return map;
  }

  async _persistTriageOutcome({
    row,
    outcome,
    eventId,
    thresholds,
  }) {
    const timestamp = this.now();
    const topScore = outcome.candidates.length > 0 ? Number(outcome.candidates[0].similarity || 0) : 0;
    const classified = classifyTriageConfidence(topScore, thresholds);
    // Fail-Closed 降级兜底：检索降级原因存在时，强制 low + new_sourcing（即便意外返回候选也绝不误导）
    const degraded = Boolean(outcome.degradedReason) && outcome.candidates.length === 0;
    const confidenceTier = degraded ? 'low' : classified.confidenceTier;
    const recommendedAction = degraded ? 'new_sourcing' : classified.recommendedAction;
    const effectiveTopScore = degraded ? 0 : classified.topScore;

    const res = await this.db
      .prepare(
        `UPDATE preorder_visual_triage_results
         SET content_hash = ?,
             confidence_tier = ?,
             recommended_action = ?,
             top_score = ?,
             candidates_json = ?,
             clues_json = ?,
             status = 'ready',
             error_message = ?,
             trigger_event_id = COALESCE(?, trigger_event_id),
             attempt_count = attempt_count + 1,
             updated_at = ?
         WHERE id = ? AND status = 'pending' AND run_seq = ?`
      )
      .bind(
        outcome.contentHash || '',
        confidenceTier,
        recommendedAction,
        effectiveTopScore,
        JSON.stringify(outcome.candidates || []),
        JSON.stringify(outcome.clues || {}),
        outcome.degradedReason || null,
        eventId || null,
        timestamp,
        row.id,
        row.run_seq
      )
      .run();

    const updated = Number(res?.meta?.changes || 0) === 1;
    return {
      updated,
      confidenceTier: updated ? confidenceTier : undefined,
      recommendedAction: updated ? recommendedAction : undefined,
    };
  }

  /**
   * Outbox 消费者入口（由 consumers/preorder-visual-triage-consumer.js 调用）。
   */
  async processOutboxEvent({ env = {}, event = {}, visualSearchService = null, executionCtx = null } = {}) {
    const payload = safeJsonParse(
      typeof event?.payload_json === 'string' ? event.payload_json : null,
      typeof event?.payload === 'object' && event?.payload ? event.payload : {}
    );
    const orderId =
      payload?.order_id ||
      payload?.orderId ||
      (event?.aggregate_type === 'order' ? event?.aggregate_id : null);
    if (!orderId) return { skipped: true, processed: 0, reason: 'MISSING_ORDER_ID' };

    const orderRow = await this.db
      .prepare('SELECT id, store_id, archived_at FROM orders WHERE id = ? LIMIT 1')
      .bind(orderId)
      .first();
    if (!orderRow?.id || orderRow.archived_at) {
      return { skipped: true, processed: 0, reason: 'ORDER_ARCHIVED_OR_MISSING' };
    }

    const resultId = payload?.result_id || payload?.resultId || null;
    const pendingRows = await this._loadPendingResultRows(orderId, resultId);
    if (pendingRows.length === 0) {
      return { skipped: true, processed: 0 };
    }

    const fileMap = await this._loadFilesByIds(pendingRows.map((r) => r.image_file_id));
    const config = resolveVisualSearchConfig(env);
    const thresholds = resolveTriageScoreThresholds(env);

    // 仅按 R2 图片分组执行向量检索（同图多行共享一次检索 + VisualSearchService 内部 SHA-256 KV 缓存）
    const groups = new Map();
    for (const row of pendingRows) {
      const key = row.image_file_id || `__missing__:${row.id}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }

    const lineSpecsMap = await this._loadLineSpecsMap(pendingRows.map((r) => r.order_line_id));
    const clueCache = new Map();
    const searchTimeoutMs = clampInt(
      env?.PREORDER_TRIAGE_SEARCH_TIMEOUT_MS,
      DEFAULT_SEARCH_TIMEOUT_MS,
      3000,
      60_000
    );
    const batchBudgetMs = clampInt(
      env?.PREORDER_TRIAGE_BATCH_BUDGET_MS,
      DEFAULT_BATCH_BUDGET_MS,
      10_000,
      120_000
    );
    const startedAtMs = Date.now();
    const groupEntries = [...groups.entries()];
    const vSearch = visualSearchService || this._getOrCreateVisualSearch(env);

    // 仅检索阶段允许 Fail-Closed 降级；D1 落库与墙钟预算超限必须向外抛出交 Outbox 退避重试
    let updatedCount = 0;
    let handledRowCount = 0;
    for (let offset = 0; offset < groupEntries.length; offset += SEARCH_CONCURRENCY) {
      if (offset > 0 && Date.now() - startedAtMs > batchBudgetMs) {
        throw buildLeaseBudgetError();
      }
      const batchEntries = groupEntries.slice(offset, offset + SEARCH_CONCURRENCY);
      const batchOutcomes = await Promise.all(
        batchEntries.map(async ([key, rows]) => {
          const file = key.startsWith('__missing__:') ? null : fileMap.get(rows[0].image_file_id);
          if (!file) {
            return {
              key,
              outcome: {
                contentHash: '',
                rawMatches: [],
                cacheHit: false,
                degradedReason: 'IMAGE_FILE_MISSING',
              },
            };
          }
          try {
            const outcome = await this._fetchAndSearchImage({
              env,
              file,
              visualSearchService: vSearch,
              config,
              searchTimeoutMs,
              executionCtx,
            });
            return { key, outcome };
          } catch (error) {
            console.warn(
              '[PreorderVisualTriage] R2 读取降级:',
              String(error?.message || error).slice(0, 200)
            );
            return {
              key,
              outcome: {
                contentHash: String(file.content_hash || ''),
                rawMatches: [],
                cacheHit: false,
                degradedReason: toSafeErrorReasonCode(error, 'R2_READ_FAILED'),
              },
            };
          }
        })
      );

      const rowsByGroupKey = new Map(batchEntries);
      for (const { key, outcome: imageResult } of batchOutcomes) {
        const rows = rowsByGroupKey.get(key) || [];
        for (const row of rows) {
          const lineSpecs = lineSpecsMap.get(row.order_line_id) || {};
          const enriched = await this._enrichLineCandidates({
            rawMatches: imageResult.degradedReason ? [] : imageResult.rawMatches,
            lineSpecs,
            orderId,
            storeId: orderRow.store_id,
            contentHash: imageResult.contentHash,
            cacheHit: imageResult.cacheHit,
            degradedReason: imageResult.degradedReason,
            clueCache,
          });

          const persistRes = await this._persistTriageOutcome({
            row,
            outcome: {
              ...enriched,
              contentHash: imageResult.contentHash,
              degradedReason: imageResult.degradedReason,
            },
            eventId: event?.id || event?.event_id || null,
            thresholds,
          });
          if (persistRes.updated) updatedCount += 1;
        }
        handledRowCount += rows.length;
        if (
          handledRowCount < pendingRows.length &&
          Date.now() - startedAtMs > batchBudgetMs
        ) {
          throw buildLeaseBudgetError();
        }
      }
    }

    return {
      skipped: false,
      processed: pendingRows.length,
      updated: updatedCount,
    };
  }

  _getOrCreateVisualSearch(env) {
    // 实例作用域缓存（非模块级全局状态，不跨请求/跨 isolate 共享）
    if (!this._visualSearchInstance || this._visualSearchEnv !== env) {
      this._visualSearchInstance = new VisualSearchService(env);
      this._visualSearchEnv = env;
    }
    return this._visualSearchInstance;
  }

  // ───────────────────────────────────────────────────────────────────────
  // 人工操作：准备单批原子语句（供 runIdempotentCommand.prepareAtomicBatch 调用）
  // ───────────────────────────────────────────────────────────────────────

  async _loadResultAndOrder(resultId) {
    const resultRow = await this.db
      .prepare(
        `SELECT id, order_id, order_line_id, image_file_id, status, resolved_product_id, resolved_variant_id, run_seq
         FROM preorder_visual_triage_results
         WHERE id = ? LIMIT 1`
      )
      .bind(resultId)
      .first();
    if (!resultRow) throw new NotFoundError('视觉归并预审记录不存在');

    const orderRow = await this.db
      .prepare(
        `SELECT id, order_no, salesperson_id, store_id, status, archived_at, current_data, summary_name, summary_sku
         FROM orders
         WHERE id = ? LIMIT 1`
      )
      .bind(resultRow.order_id)
      .first();
    if (!orderRow || orderRow.archived_at) {
      throw new NotFoundError('关联订单不存在或已归档');
    }
    return { resultRow, orderRow };
  }

  async _loadOrderLines(orderId) {
    const { results = [] } = await this.db
      .prepare(
        `SELECT id, order_id, product_id, variant_id, snapshot_name, snapshot_sku,
                ordered_qty, procured_qty, received_qty, shipped_qty, cancelled_qty, display_status
         FROM order_lines
         WHERE order_id = ?
         ORDER BY created_at ASC, id ASC
         LIMIT 100`
      )
      .bind(orderId)
      .all();
    return results || [];
  }

  _buildOrderCacheOutboxStatements({
    orderRow,
    actorName,
    variantIds = [],
    reason,
    timestamp,
    commandId = null,
    correlationId = null,
  }) {
    const effectiveCommandId = commandId || this.uuid();
    const eventId = this.uuid();
    const definition = DOMAIN_EVENT_CATALOG.order_updated_by_admin;
    const records = [
      {
        id: eventId,
        command_id: effectiveCommandId,
        sequence_in_command: 1,
        event_type: 'order_updated_by_admin',
        event_version: definition?.version || 1,
        aggregate_type: 'order',
        aggregate_id: orderRow.id,
        correlation_id: correlationId || effectiveCommandId,
        causation_id: effectiveCommandId,
        idempotency_key: `${effectiveCommandId}:order_updated_by_admin:${orderRow.id}:${eventId}`,
        payload_json: JSON.stringify({
          order_id: orderRow.id,
          order_no: orderRow.order_no || '',
          salesperson_id: orderRow.salesperson_id || null,
          actor_name: actorName || 'Admin',
          variant_ids: variantIds,
          reason: reason || 'preorder_visual_triage',
        }),
        occurred_at: timestamp,
      },
    ];
    return this.domainOutboxRepo.buildInsertStatements(
      records,
      () => definition?.consumers || []
    );
  }

  async _resolveActiveVariant(productId, variantId) {
    const variant = await this.db
      .prepare(
        `SELECT pv.id, pv.product_id, pv.sku, pv.price, pv.status, p.name AS product_name
         FROM product_variants pv
         JOIN products p ON p.id = pv.product_id
         WHERE pv.id = ? LIMIT 1`
      )
      .bind(variantId)
      .first();
    if (!variant || variant.status !== 'active') {
      throw new BadRequestError('目标商品规格不存在或已停用');
    }
    if (productId && String(productId) !== String(variant.product_id)) {
      throw new BadRequestError('目标规格与所选商品不匹配');
    }
    return variant;
  }

  /**
   * 确认关联历史款：回写无标订单行与头表并触发需求重算（同一原子批次，带 CAS 断言）。
   */
  async prepareConfirmLink({
    resultId,
    productId = null,
    variantId,
    note = '',
    actorId = null,
    actorName = 'Admin',
    commandId = null,
    correlationId = null,
  }) {
    const normalizedVariantId = String(variantId || '').trim();
    if (!normalizedVariantId) throw new BadRequestError('请选择要关联的商品规格');

    const { resultRow, orderRow } = await this._loadResultAndOrder(resultId);
    if (resultRow.status === 'linked' && resultRow.resolved_variant_id === normalizedVariantId) {
      return {
        statements: [],
        responseBody: {
          success: true,
          data: {
            resultId: resultRow.id,
            orderId: orderRow.id,
            status: 'linked',
            resolvedProductId: resultRow.resolved_product_id,
            resolvedVariantId: resultRow.resolved_variant_id,
            alreadyLinked: true,
          },
        },
        affectedVariantIds: [resultRow.resolved_variant_id].filter(Boolean),
      };
    }
    if (resultRow.status !== 'ready') {
      throw new ConflictError(
        resultRow.status === 'pending'
          ? '视觉归并仍在检索中，请稍候再确认'
          : '该预审记录当前状态不可关联历史款（可能已被其他操作处理）'
      );
    }
    // 放在幂等 alreadyLinked 分支之后：已关联同规格的网络重试仍可安全返回成功
    if (!CONFIRM_LINK_ALLOWED_ORDER_STATUSES.has(orderRow.status)) {
      throw new ConflictError('当前订单状态不允许关联历史款（仅待确认/已确认预订单可操作）');
    }

    const variant = await this._resolveActiveVariant(productId, normalizedVariantId);
    const targetProductId = variant.product_id;
    const orderLines = await this._loadOrderLines(orderRow.id);
    const targetLine = orderLines.find((l) => l.id === resultRow.order_line_id);
    if (!targetLine) throw new NotFoundError('关联订单行不存在');

    if (targetLine.variant_id) {
      throw new ConflictError('该订单行已绑定商品规格，不可重复关联');
    }
    if (
      targetLine.display_status === 'cancelled' ||
      toNonNegativeInt(targetLine.cancelled_qty) > 0
    ) {
      throw new ConflictError('已取消的订单行不可关联历史款');
    }
    if (
      toNonNegativeInt(targetLine.procured_qty) > 0 ||
      toNonNegativeInt(targetLine.received_qty) > 0 ||
      toNonNegativeInt(targetLine.shipped_qty) > 0
    ) {
      throw new ConflictError('该订单行已有采购或履约进度，请通过行级命令调整');
    }

    const timestamp = this.now();
    const statements = [];

    // 1. 结果行 CAS（防止并发双人确认同时生效）
    statements.push(
      this.db
        .prepare(
          `UPDATE preorder_visual_triage_results
           SET status = 'linked',
               resolved_product_id = ?,
               resolved_variant_id = ?,
               reviewed_by = ?,
               reviewed_at = ?,
               review_note = ?,
               updated_at = ?
           WHERE id = ? AND status = 'ready'`
        )
        .bind(
          targetProductId,
          variant.id,
          actorName || actorId || null,
          timestamp,
          String(note || '').slice(0, 500) || null,
          timestamp,
          resultRow.id
        ),
      buildPreviousWriteAssertionStatement(this.db)
    );

    // 2. 订单行 CAS 回写绑定（保留原 snapshot_name 与已有 unit_price 报价；仅当 unit_price 为空时回填变体售价；
    //    同时绑定读取时的 ordered_qty，防止 confirmed 态并发改量导致 DemandService 预留台账漂移）
    statements.push(
      this.db
        .prepare(
          `UPDATE order_lines
           SET product_id = ?,
               variant_id = ?,
               snapshot_sku = COALESCE(NULLIF(snapshot_sku, ''), ?),
               unit_price = COALESCE(unit_price, (SELECT price FROM product_variants WHERE id = ?)),
               updated_at = ?
           WHERE id = ?
             AND order_id = ?
             AND variant_id IS NULL
             AND ordered_qty = ?
             AND display_status <> 'cancelled'
             AND COALESCE(cancelled_qty, 0) = 0
             AND COALESCE(reserved_qty, 0) = 0
             AND COALESCE(procured_qty, 0) = 0
             AND COALESCE(received_qty, 0) = 0
             AND COALESCE(shipped_qty, 0) = 0`
        )
        .bind(
          targetProductId,
          variant.id,
          variant.sku || '',
          variant.id,
          timestamp,
          targetLine.id,
          orderRow.id,
          toNonNegativeInt(targetLine.ordered_qty)
        ),
      buildPreviousWriteAssertionStatement(this.db)
    );

    // 3. 头表 orders 同步（单行回写 product_id/variant_id 满足触发器一致性；多行保持头表绑定列为 NULL）
    const isSingleLine = orderLines.length === 1;
    // 绑定快照读取时的订单状态：并发 confirmed -> void 等变更会使 UPDATE 命中 0 行并触发断言整批回滚，杜绝死预留
    if (isSingleLine) {
      statements.push(
        this.db
          .prepare(
            `UPDATE orders
             SET product_id = ?, variant_id = ?, summary_sku = COALESCE(NULLIF(summary_sku, ''), ?), updated_at = ?
             WHERE id = ? AND archived_at IS NULL AND status = ?`
          )
          .bind(targetProductId, variant.id, variant.sku || '', timestamp, orderRow.id, orderRow.status),
        buildPreviousWriteAssertionStatement(this.db)
      );
    } else {
      statements.push(
        this.db
          .prepare(
            `UPDATE orders
             SET summary_sku = COALESCE(NULLIF(summary_sku, ''), ?), updated_at = ?
             WHERE id = ? AND archived_at IS NULL AND status = ?`
          )
          .bind(variant.sku || '', timestamp, orderRow.id, orderRow.status),
        buildPreviousWriteAssertionStatement(this.db)
      );
    }

    // 4. 需求重算（严格经由 DemandService 构建预留与台账语句，绝不直写 inventory_balances.reserved）
    const previousDemandLines = orderLines.map(mapOrderLineForDemand);
    const nextLinesRaw = orderLines.map((row) =>
      row.id === targetLine.id
        ? { ...row, product_id: targetProductId, variant_id: variant.id }
        : row
    );
    const nextDemandLines = nextLinesRaw.map(mapOrderLineForDemand);
    const demandTransitions = buildOrderDemandSyncTransitionsByLines({
      orderId: orderRow.id,
      previousStatus: orderRow.status,
      nextStatus: orderRow.status,
      previousLines: previousDemandLines,
      nextLines: nextDemandLines,
      previousFallback: {},
      nextFallback: {},
    }).map((t) => ({
      ...t,
      reason: 'preorder_visual_triage_linked',
    }));
    const { statements: demandStatements } = this.demandService.buildSyncStatements(
      demandTransitions,
      { timestamp }
    );
    statements.push(...demandStatements);

    // 5. 时间轴 + Outbox 缓存/通知事件
    const timelineStmt = this.timelineRepo.createInsertStatement(orderRow.id, {
      actionType: 'field_updated',
      actorType: 'admin',
      actorId: actorId || null,
      actorName: actorName || 'Admin',
      fieldName: 'variant_id',
      oldValue: targetLine.snapshot_sku || targetLine.snapshot_name || '未绑定规格',
      newValue: variant.sku || variant.id,
      reason: note || '预订单视觉归并人工确认关联历史款',
    });
    if (timelineStmt) statements.push(timelineStmt);

    const previousVariantIds = orderLines.map((l) => l.variant_id).filter(Boolean);
    const outboxStatements = this._buildOrderCacheOutboxStatements({
      orderRow,
      actorName,
      variantIds: [...new Set([...previousVariantIds, variant.id])],
      reason: 'preorder_visual_triage_linked',
      timestamp,
      commandId,
      correlationId,
    });
    statements.push(...outboxStatements);

    // runIdempotentCommand 会再追加 2 条幂等终结语句 + 断言，提前预留 2 个槽位
    if (statements.length + 2 > D1_MAX_BATCH_SIZE) {
      throw new BadRequestError('订单明细过多，预审关联单批超出原子写入上限，请分批处理');
    }

    return {
      statements,
      responseBody: {
        success: true,
        data: {
          resultId: resultRow.id,
          orderId: orderRow.id,
          status: 'linked',
          resolvedProductId: targetProductId,
          resolvedVariantId: variant.id,
          alreadyLinked: false,
        },
      },
      affectedVariantIds: [...new Set([variant.id])],
      conflictMessage: '订单或预审状态已被并发修改，请刷新后重试',
    };
  }

  /**
   * 确认转新供应商寻源（不修改订单行 SKU 绑定）。
   */
  async prepareConfirmSourcing({
    resultId,
    note = '',
    actorId = null,
    actorName = 'Admin',
    commandId = null,
    correlationId = null,
  }) {
    const { resultRow, orderRow } = await this._loadResultAndOrder(resultId);
    if (resultRow.status === 'sourcing_confirmed') {
      return {
        statements: [],
        responseBody: {
          success: true,
          data: { resultId: resultRow.id, orderId: orderRow.id, status: 'sourcing_confirmed' },
        },
      };
    }
    if (resultRow.status !== 'ready') {
      throw new ConflictError('仅检索完成（ready）的预审记录可确认转新供应商寻源');
    }
    if (TRIAGE_INACTIVE_ORDER_STATUSES.has(orderRow.status)) {
      throw new ConflictError('作废或已完结的订单不可确认转新供应商寻源');
    }

    const timestamp = this.now();
    const statements = [
      this.db
        .prepare(
          `UPDATE preorder_visual_triage_results
           SET status = 'sourcing_confirmed',
               reviewed_by = ?,
               reviewed_at = ?,
               review_note = ?,
               updated_at = ?
           WHERE id = ?
             AND status = 'ready'
             AND ${ACTIVE_ORDER_TRIAGE_GUARD_SQL}`
        )
        .bind(
          actorName || actorId || null,
          timestamp,
          String(note || '').slice(0, 500) || null,
          timestamp,
          resultRow.id
        ),
      buildPreviousWriteAssertionStatement(this.db),
    ];

    const timelineStmt = this.timelineRepo.createInsertStatement(orderRow.id, {
      actionType: 'comment',
      actorType: 'admin',
      actorId: actorId || null,
      actorName: actorName || 'Admin',
      comment: `视觉归并确认转新供应商寻源（行：${resultRow.order_line_id}）${note ? `；备注：${note}` : ''}`,
    });
    if (timelineStmt) statements.push(timelineStmt);

    statements.push(
      ...this._buildOrderCacheOutboxStatements({
        orderRow,
        actorName,
        variantIds: [],
        reason: 'preorder_visual_triage_sourcing_confirmed',
        timestamp,
        commandId,
        correlationId,
      })
    );

    if (statements.length + 2 > D1_MAX_BATCH_SIZE) {
      throw new BadRequestError('预审寻源确认语句超出单批原子写入上限');
    }

    return {
      statements,
      responseBody: {
        success: true,
        data: { resultId: resultRow.id, orderId: orderRow.id, status: 'sourcing_confirmed' },
      },
      affectedVariantIds: [],
      conflictMessage: '预审记录状态已变化，请刷新后重试',
    };
  }

  /**
   * 手动重跑视觉检索：重置状态与 run_seq 并在同一批次写入新的 Outbox 事件。
   */
  async prepareRerun({
    resultId,
    note = '',
    actorId = null,
    actorName = 'Admin',
    commandId = null,
    correlationId = null,
  }) {
    const { resultRow, orderRow } = await this._loadResultAndOrder(resultId);
    if (resultRow.status === 'linked') {
      throw new ConflictError('该预审记录已关联历史款，无需重新检索');
    }
    if (TRIAGE_INACTIVE_ORDER_STATUSES.has(orderRow.status)) {
      throw new ConflictError('作废或已完结的订单不可重新触发视觉归并检索');
    }

    // 重新解析当前订单行图片（若订单附件已更换则使用最新行图或订单主图）
    const lineRows = await this.db
      .prepare(
        'SELECT id, variant_id, snapshot_image, display_status, cancelled_qty FROM order_lines WHERE id = ? AND order_id = ? LIMIT 1'
      )
      .bind(resultRow.order_line_id, orderRow.id)
      .first();
    if (!lineRows?.id) throw new NotFoundError('关联订单行不存在');
    if (lineRows.variant_id) {
      throw new ConflictError('订单行已绑定商品规格，无需重新检索');
    }
    if (lineRows.display_status === 'cancelled' || toNonNegativeInt(lineRows.cancelled_qty) > 0) {
      throw new ConflictError('已取消的订单行不可重新触发视觉归并检索');
    }
    const headerImage = await this.db
      .prepare('SELECT main_image_id FROM orders WHERE id = ? LIMIT 1')
      .bind(orderRow.id)
      .first();
    const candidateLineImage = String(lineRows?.snapshot_image || '').trim();
    const safeLineImageId =
      candidateLineImage &&
      !EXTERNAL_URL_RE.test(candidateLineImage) &&
      !candidateLineImage.startsWith('/')
        ? candidateLineImage
        : null;
    const nextImageFileId =
      safeLineImageId || resultRow.image_file_id || headerImage?.main_image_id || null;

    const timestamp = this.now();
    const statements = [
      this.db
        .prepare(
          `UPDATE preorder_visual_triage_results
           SET status = 'pending',
               run_seq = run_seq + 1,
               confidence_tier = 'low',
               recommended_action = 'new_sourcing',
               top_score = 0,
               candidates_json = '[]',
               clues_json = '{}',
               image_file_id = COALESCE(?, image_file_id),
               error_message = NULL,
               reviewed_by = NULL,
               reviewed_at = NULL,
               review_note = ?,
               updated_at = ?
           WHERE id = ?
             AND status <> 'linked'
             AND ${ACTIVE_ORDER_TRIAGE_GUARD_SQL}
             AND EXISTS (
               SELECT 1 FROM order_lines ol
               WHERE ol.id = preorder_visual_triage_results.order_line_id
                 AND ol.order_id = preorder_visual_triage_results.order_id
                 AND ol.variant_id IS NULL
                 AND COALESCE(ol.display_status, '') <> 'cancelled'
                 AND COALESCE(ol.cancelled_qty, 0) = 0
             )`
        )
        .bind(
          nextImageFileId,
          String(note || '').trim().slice(0, 500) || null,
          timestamp,
          resultRow.id
        ),
      buildPreviousWriteAssertionStatement(this.db),
    ];

    statements.push(
      ...buildPreorderVisualTriageOutboxStatements(this.db, {
        orderId: orderRow.id,
        orderNo: orderRow.order_no || '',
        storeId: orderRow.store_id || null,
        timestamp,
        commandId,
        correlationId,
        triggerSource: 'manual_rerun',
        extraPayload: { result_id: resultRow.id },
        uuidFn: this.uuid,
      })
    );

    const timelineStmt = this.timelineRepo.createInsertStatement(orderRow.id, {
      actionType: 'comment',
      actorType: 'admin',
      actorId: actorId || null,
      actorName: actorName || 'Admin',
      comment: `手动重新触发预订单视觉归并检索（行：${resultRow.order_line_id}）${note ? `；备注：${String(note).slice(0, 500)}` : ''}`,
    });
    if (timelineStmt) statements.push(timelineStmt);

    if (statements.length + 2 > D1_MAX_BATCH_SIZE) {
      throw new BadRequestError('手动重跑语句超出单批原子写入上限');
    }

    return {
      statements,
      responseBody: {
        success: true,
        data: { resultId: resultRow.id, orderId: orderRow.id, status: 'pending' },
      },
      affectedVariantIds: [],
      conflictMessage: '预审记录状态已变化，请刷新后重试',
    };
  }
}
