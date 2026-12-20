/**
 * 销售端目录只读快照服务 (SalesCatalogSnapshotService)
 * ====================================================
 *
 * 将销售端高频聚合/检索（默认筛选分面、`/suggest` 发现态与实时联想、拼音召回、全维度查询）
 * 及文件分发 Tier 1 全商品/变体图集引用白名单，从每请求数千行 D1 扫描收敛到统一的 Workers-safe
 * 版本化 KV + Isolate 有界同步内存缓存（`createVersionedKvCache`）：
 *
 * - KV Key: `sales:catalog:snapshot:v2:g:${generation}`（绑定 `CACHE_SCOPES.SALES_PRODUCTS` 代际号）
 * - KV TTL: 600s；Isolate 内存 TTL: 15s（严禁模块级保存任何跨请求 Promise/thenable）
 * - 强制透传 `{ env, executionCtx }`，非关键 KV 回填一律走双层兜底 `safeWaitUntil` 异步落盘
 * - 字段白名单：仅包含销售端展示与检索必要字段，绝不包含 `cost_price`、`supplier_sku`、`suggested_purchase_price` 等内部采购字段
 * - 优雅降级：KV 缺失、KV 读写抛错、或序列化超过 4MiB 上限时静默返回 `null`，由调用方透明回退 D1 查询，绝不缓存异常状态
 *
 * @module services/SalesCatalogSnapshotService
 */

import { CACHE_SCOPES } from '../lib/hono/_shared/cache-generation.js';
import { createVersionedKvCache, normalizeCacheRuntime } from '../lib/cache/kv-cache.js';
import { parseJsonArray } from '../api/utils/json.js';
import { checkFtsTable, sanitizeFts5Query } from '../api/utils/fts.js';
import { buildContainsPattern, LIKE_ESCAPE_CLAUSE } from '../api/utils/like.js';
import { normalizeLookupToken } from '../../shared/utils/upstream-code-normalizer.js';
import { isNonSellableBoutiqueCategory } from '../../shared/utils/category-taxonomy.js';
import {
  buildDiscoveryFromSnapshot,
  buildFacetsFromSnapshot,
  buildSuggestionsFromSnapshot,
  queryCatalogFromSnapshot,
  resolvePinyinRecallFromSnapshot,
} from '../../shared/utils/sales-catalog-query.js';
import {
  buildActiveSellableProductClause,
  hasProjectionBoutiqueVmColumn,
} from './SalesCatalogPolicy.js';

const SNAPSHOT_KEY_PREFIX = 'sales:catalog:snapshot:v2:g:';
const SNAPSHOT_KV_TTL_SECONDS = 600;
const SNAPSHOT_MEMORY_TTL_MS = 15_000;
const SNAPSHOT_MAX_BYTES = 4 * 1024 * 1024;
const SNAPSHOT_PRODUCT_LIMIT = 6000;

const snapshotCache = createVersionedKvCache({
  keyPrefix: SNAPSHOT_KEY_PREFIX,
  scopes: [CACHE_SCOPES.SALES_PRODUCTS],
  kvTtlSeconds: SNAPSHOT_KV_TTL_SECONDS,
  memoryTtlMs: SNAPSHOT_MEMORY_TTL_MS,
  maxBytes: SNAPSHOT_MAX_BYTES,
  maxMemoryEntries: 1,
  requireKv: true,
  validate: (cached) => Boolean(cached && Array.isArray(cached.items) && Array.isArray(cached.categories)),
  label: 'sales-catalog-snapshot-put',
});

// 按快照对象引用懒缓存全部在售商品图集与活跃变体图引用集合，供 FileDeliveryService Tier 1 零 DB 短路使用
const snapshotImageRefsCache = new WeakMap();

function addNormalizedImageRef(refs, rawRef) {
  const raw = typeof rawRef === 'string' ? rawRef.trim() : '';
  if (!raw) return;
  refs.add(raw);
  if (raw.startsWith('/file/')) {
    const stripped = raw.slice(6).trim();
    if (stripped) refs.add(stripped);
  }
}

/**
 * 从销售快照提取全部在售商品图集与活跃变体图引用集合（含原始值与剥离 `/file/` 前缀值）。
 * 仅作为在售商品素材的严格子集加速判断，未命中时调用方必须回退 DB 全链路鉴权。
 */
export function getSnapshotImageRefs(snapshot) {
  if (!snapshot || !Array.isArray(snapshot.items)) return null;
  const cached = snapshotImageRefsCache.get(snapshot);
  if (cached) return cached;
  const refs = new Set();
  if (Array.isArray(snapshot.imageRefs)) {
    for (const ref of snapshot.imageRefs) {
      addNormalizedImageRef(refs, ref);
    }
  }
  for (const item of snapshot.items) {
    addNormalizedImageRef(refs, item?.primaryImage);
  }
  snapshotImageRefsCache.set(snapshot, refs);
  return refs;
}

/** 测试隔离：清空 Isolate 内快照缓存与写租约 */
export function resetSalesCatalogSnapshotCache() {
  snapshotCache.reset();
}

export class SalesCatalogSnapshotService {
  /**
   * 获取当前代际的销售端目录只读快照。
   * 支持透传 `{ env, executionCtx }`、Hono `c` 或 Cloudflare Pages `context`，
   * 非关键 KV 回填一律通过双层兜底 `safeWaitUntil` 异步落盘，消除冷启动同步阻塞。
   *
   * @param {import('hono').Context | { env?: any, executionCtx?: any, waitUntil?: Function, DB?: any, KV?: any }} contextOrEnv
   * @returns {Promise<{ generation: string, builtAt: number, items: Array<object>, categories: Array<object>, imageRefs?: Array<string> } | null>}
   */
  async getSnapshot(contextOrEnv) {
    const { env, executionCtx } = normalizeCacheRuntime(contextOrEnv);
    if (!env?.KV || !env?.DB || typeof env.DB.prepare !== 'function') {
      return null;
    }

    return snapshotCache.get({
      env,
      executionCtx,
      build: async ({ generation }) => {
        const hasBoutiqueVm = await hasProjectionBoutiqueVmColumn(env.DB);
        if (!hasBoutiqueVm) {
          return null;
        }
        return this._buildSnapshotFromDb(env.DB, generation);
      },
    });
  }

  /**
   * 导出下发给前端 IndexedDB 的安全只读目录索引：
   * 剥离 `alertThreshold` 原始运营阈值与服务端 `imageRefs` 鉴权索引，仅保留脱敏布尔标记 `isLowStock`，确保零敏感字段暴露。
   */
  toClientCatalogIndex(snapshot) {
    if (!snapshot || !Array.isArray(snapshot.items)) {
      return { available: false };
    }
    return {
      available: true,
      generation: String(snapshot.generation ?? '0'),
      builtAt: Number(snapshot.builtAt || Date.now()),
      categories: Array.isArray(snapshot.categories) ? snapshot.categories : [],
      items: snapshot.items.map(({ alertThreshold, ...rest }) => {
        const available = Math.max(0, Number(rest.available || 0));
        const threshold = Number(alertThreshold ?? 10);
        return {
          ...rest,
          isLowStock: available > 0 && available <= threshold,
        };
      }),
    };
  }

  async _buildSnapshotFromDb(db, generation) {
    const sellable = await buildActiveSellableProductClause(db, 'p', 'pp');

    const [productsRes, pcRes, categoriesRes, variantImagesRes] = await Promise.all([
      db
        .prepare(
          `SELECT
             p.id,
             p.name,
             p.brand,
             p.series,
             p.category,
             p.spu,
             p.product_code,
             p.images,
             p.currency,
             p.created_at,
             p.updated_at,
             COALESCE(pp.min_price, 0) AS price,
             COALESCE(pp.total_available, COALESCE(pp.total_stock, 0)) AS available,
             COALESCE(pp.min_alert_threshold, 10) AS alert_threshold,
             COALESCE(pp.recommended_weight, 30) AS weight
           FROM products p
           JOIN product_projection pp ON pp.product_id = p.id
           WHERE ${sellable.clause}
           ORDER BY
             CASE WHEN COALESCE(pp.total_available, COALESCE(pp.total_stock, 0)) > 0 THEN 0 ELSE 1 END ASC,
             CASE WHEN p.images IS NOT NULL AND p.images != '[]' AND p.images != '' THEN 0 ELSE 1 END ASC,
             COALESCE(pp.total_available, 0) DESC,
             p.updated_at DESC
           LIMIT ${SNAPSHOT_PRODUCT_LIMIT + 1}`
        )
        .bind(...sellable.params)
        .all(),
      db
        .prepare(
          `SELECT pc.product_id, pc.category_id
           FROM product_categories pc
           JOIN products p ON p.id = pc.product_id
           JOIN product_projection pp ON pp.product_id = pc.product_id
           WHERE ${sellable.clause}`
        )
        .bind(...sellable.params)
        .all()
        .catch(() => ({ results: [] })),
      db
        .prepare(
          `SELECT id, name, parent_id, sort_order
           FROM categories
           ORDER BY sort_order ASC, name COLLATE NOCASE`
        )
        .all()
        .catch(() => ({ results: [] })),
      db
        .prepare(
          `SELECT DISTINCT image_ref FROM (
             SELECT pv.image_id AS image_ref
             FROM product_variants pv
             JOIN products p ON p.id = pv.product_id
             JOIN product_projection pp ON pp.product_id = p.id
             WHERE pv.status = 'active'
               AND pv.image_id IS NOT NULL
               AND TRIM(pv.image_id) != ''
               AND ${sellable.clause}
             UNION
             SELECT vi.image_id AS image_ref
             FROM variant_images vi
             JOIN product_variants pv ON pv.id = vi.variant_id AND pv.status = 'active'
             JOIN products p ON p.id = pv.product_id
             JOIN product_projection pp ON pp.product_id = p.id
             WHERE vi.image_id IS NOT NULL
               AND TRIM(vi.image_id) != ''
               AND ${sellable.clause}
           )`
        )
        .bind(...sellable.params, ...sellable.params)
        .all()
        .catch(() => ({ results: [] })),
    ]);

    const productRows = productsRes?.results || [];
    if (productRows.length > SNAPSHOT_PRODUCT_LIMIT) {
      return null;
    }

    const catIdsByProductId = new Map();
    for (const row of pcRes?.results || []) {
      if (!row?.product_id || !row?.category_id) continue;
      if (!catIdsByProductId.has(row.product_id)) {
        catIdsByProductId.set(row.product_id, []);
      }
      catIdsByProductId.get(row.product_id).push(row.category_id);
    }

    const imageRefSet = new Set();
    const items = [];
    for (const row of productRows) {
      if (!row?.id) continue;
      if (row.category && isNonSellableBoutiqueCategory(row.category)) continue;

      const images = parseJsonArray(row.images, []);
      const priceNum = Number(row.price);
      const availableNum = Math.max(0, Number(row.available || 0));
      const alertThresholdNum = Number(row.alert_threshold ?? 10);
      const weightNum = Number(row.weight ?? 30);

      // Tier 1 扩面：收集该在售商品的全部图集引用（不仅是主图 images[0]）
      if (Array.isArray(images)) {
        for (const img of images) {
          if (typeof img === 'string' && img.trim()) {
            imageRefSet.add(img.trim());
          }
        }
      }

      // 严格字段白名单：绝不包含 cost_price / supplier_sku / suggested_purchase_price 等采购成本字段
      const hasImages = Array.isArray(images) && images.length > 0;
      items.push({
        id: row.id,
        name: row.name || '',
        brand: row.brand || '',
        series: row.series || '',
        category: row.category || '',
        spu: row.spu || '',
        productCode: row.product_code || '',
        primaryImage: hasImages ? images[0] : null,
        hasImages,
        currency: row.currency || 'CNY',
        price: Number.isFinite(priceNum) && priceNum > 0 ? priceNum : 0,
        available: availableNum,
        alertThreshold: Number.isFinite(alertThresholdNum) ? alertThresholdNum : 10,
        weight: Number.isFinite(weightNum) ? weightNum : 30,
        createdAt: Number(row.created_at || 0),
        updatedAt: Number(row.updated_at || 0),
        catIds: catIdsByProductId.get(row.id) || [],
      });
    }

    // Tier 1 扩面：合并全部在售商品的活跃变体图引用（product_variants.image_id + variant_images.image_id）
    for (const row of variantImagesRes?.results || []) {
      const ref = typeof row?.image_ref === 'string' ? row.image_ref.trim() : '';
      if (ref) {
        imageRefSet.add(ref);
      }
    }

    const categories = (categoriesRes?.results || [])
      .filter((row) => row?.id && row?.name)
      .map((row) => ({
        id: row.id,
        name: row.name,
        parentId: row.parent_id || null,
        sortOrder: Number(row.sort_order) || 0,
      }));

    return {
      generation,
      builtAt: Date.now(),
      items,
      categories,
      imageRefs: [...imageRefSet],
    };
  }

  /**
   * 搜索关键词时的轻量增量 D1 召回（仅在 search 非空时触发，最多 3 条带上限查询）：
   * 1. `products_fts` 补全 description 正文等全文检索召回；
   * 2. 当包含字母或数字时，补查 `product_variants`（sku / variant_code / supplier_sku）与 `variant_upstream_codes`。
   *
   * @param {D1Database} db
   * @param {string} rawSearch
   * @returns {Promise<Set<string>>}
   */
  async loadSearchExtraProductIds(db, rawSearch) {
    const trimmed = String(rawSearch || '').trim();
    const extraIds = new Set();
    if (!trimmed || !db || typeof db.prepare !== 'function') {
      return extraIds;
    }

    const normToken = normalizeLookupToken(trimmed);
    const hasAlphaNum = /[a-zA-Z0-9]/.test(normToken);
    const term = buildContainsPattern(trimmed);
    const normTerm = normToken ? buildContainsPattern(normToken) : '';
    const sellable = await buildActiveSellableProductClause(db, 'p', 'pp');

    const ftsPromise = (async () => {
      try {
        const hasFts = await checkFtsTable(db, 'products_fts');
        if (!hasFts) return [];
        const sanitized = sanitizeFts5Query(trimmed);
        if (!sanitized) return [];
        const res = await db
          .prepare(
            `SELECT p.id AS product_id
             FROM products p
             JOIN product_projection pp ON pp.product_id = p.id
             WHERE p.rowid IN (SELECT rowid FROM products_fts WHERE products_fts MATCH ?)
               AND ${sellable.clause}
             LIMIT 500`
          )
          .bind(`"${sanitized}"*`, ...sellable.params)
          .all();
        return res?.results || [];
      } catch {
        return [];
      }
    })();

    const variantPromise = hasAlphaNum
      ? db
          .prepare(
            `SELECT DISTINCT pv.product_id
             FROM product_variants pv
             JOIN products p ON p.id = pv.product_id
             JOIN product_projection pp ON pp.product_id = pv.product_id
             WHERE pv.status = 'active'
               AND ${sellable.clause}
               AND (pv.sku LIKE ? ${LIKE_ESCAPE_CLAUSE} OR pv.variant_code LIKE ? ${LIKE_ESCAPE_CLAUSE} OR pv.supplier_sku LIKE ? ${LIKE_ESCAPE_CLAUSE})
             LIMIT 200`
          )
          .bind(...sellable.params, term, term, term)
          .all()
          .then((res) => res?.results || [])
          .catch(() => [])
      : Promise.resolve([]);

    const upstreamPromise =
      hasAlphaNum && normTerm
        ? db
            .prepare(
              `SELECT DISTINCT vuc.product_id
               FROM variant_upstream_codes vuc
               JOIN products p ON p.id = vuc.product_id
               JOIN product_projection pp ON pp.product_id = vuc.product_id
               WHERE vuc.status = 'active'
                 AND ${sellable.clause}
                 AND (vuc.system_code_norm LIKE ? ${LIKE_ESCAPE_CLAUSE} OR vuc.supplier_code_norm LIKE ? ${LIKE_ESCAPE_CLAUSE})
               LIMIT 200`
            )
            .bind(...sellable.params, normTerm, normTerm)
            .all()
            .then((res) => res?.results || [])
            .catch(() => [])
        : Promise.resolve([]);

    const [ftsRows, variantRows, upstreamRows] = await Promise.all([
      ftsPromise,
      variantPromise,
      upstreamPromise,
    ]);

    for (const rows of [ftsRows, variantRows, upstreamRows]) {
      for (const row of rows) {
        if (row?.product_id) {
          extraIds.add(row.product_id);
        }
      }
    }

    return extraIds;
  }

  queryCatalogFromSnapshot(snapshot, options = {}) {
    return queryCatalogFromSnapshot(snapshot, options);
  }

  buildFacetsFromSnapshot(snapshot, options = {}) {
    return buildFacetsFromSnapshot(snapshot, options);
  }

  buildDiscoveryFromSnapshot(snapshot) {
    return buildDiscoveryFromSnapshot(snapshot);
  }

  buildSuggestionsFromSnapshot(snapshot, rawQuery, limit = 10, upstreamMatchByProduct = new Map()) {
    return buildSuggestionsFromSnapshot(snapshot, rawQuery, limit, upstreamMatchByProduct);
  }

  resolvePinyinRecallFromSnapshot(snapshot, rawSearch) {
    return resolvePinyinRecallFromSnapshot(snapshot, rawSearch);
  }
}
