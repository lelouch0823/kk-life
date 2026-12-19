/**
 * 销售端目录只读快照服务 (SalesCatalogSnapshotService)
 * ====================================================
 *
 * 将销售端高频聚合/检索（默认筛选分面、`/suggest` 发现态与实时联想、拼音召回、全维度查询）
 * 从每请求数千行 D1 扫描收敛到 KV 共享版本化快照 + 15s Isolate 单条目内存缓存，并支持下发
 * 脱敏精简版 `toClientCatalogIndex()` 供前端 IndexedDB 离线/本地缓存消费：
 *
 * - KV Key: `sales:catalog:snapshot:v2:g:${generation}`（绑定 `CACHE_SCOPES.SALES_PRODUCTS` 代际号）
 * - KV TTL: 600s；Isolate 内存 TTL: 15s（严格单条目有界缓存，不随请求无限增长）
 * - 字段白名单：仅包含销售端展示与检索必要字段，绝不包含 `cost_price`、`supplier_sku`、`suggested_purchase_price` 等内部采购字段
 * - 优雅降级：KV 缺失、KV 读写抛错、或序列化超过 4MiB 上限时静默返回 `null`，由调用方透明回退 D1 查询，绝不缓存异常状态
 *
 * @module services/SalesCatalogSnapshotService
 */

import { CACHE_SCOPES, getCacheGeneration } from '../lib/hono/_shared/cache-generation.js';
import { safeWaitUntil } from '../lib/async/wait-until.js';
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
import { hasProjectionBoutiqueVmColumn } from './SalesCatalogPolicy.js';

const SNAPSHOT_KEY_PREFIX = 'sales:catalog:snapshot:v2:g:';
const SNAPSHOT_KV_TTL_SECONDS = 600;
const SNAPSHOT_MEMORY_TTL_MS = 15_000;
const SNAPSHOT_MAX_BYTES = 4 * 1024 * 1024;
const SNAPSHOT_PRODUCT_LIMIT = 6000;

// 严格单条目 Isolate 内存缓存：{ key: string, snapshot: object, expiresAt: number } | null
let memoryEntry = null;
// 严格单条目冷建去重 Promise：{ key: string, promise: Promise<object | null> } | null
let inFlightBuild = null;
// 按快照对象引用懒缓存主图引用集合，供 FileDeliveryService Tier 1 零 DB 短路使用
const snapshotPrimaryImageRefsCache = new WeakMap();

/**
 * 从销售快照提取主图引用集合（含原始值与剥离 `/file/` 前缀值）。
 * 仅作为在售商品主图的严格子集加速判断，未命中时调用方必须回退 DB 全链路鉴权。
 */
export function getSnapshotImageRefs(snapshot) {
  if (!snapshot || !Array.isArray(snapshot.items)) return null;
  const cached = snapshotPrimaryImageRefsCache.get(snapshot);
  if (cached) return cached;
  const refs = new Set();
  for (const item of snapshot.items) {
    const raw = typeof item?.primaryImage === 'string' ? item.primaryImage.trim() : '';
    if (!raw) continue;
    refs.add(raw);
    if (raw.startsWith('/file/')) {
      const stripped = raw.slice(6).trim();
      if (stripped) refs.add(stripped);
    }
  }
  snapshotPrimaryImageRefsCache.set(snapshot, refs);
  return refs;
}

/** 测试隔离：清空 Isolate 内快照缓存 */
export function resetSalesCatalogSnapshotCache() {
  memoryEntry = null;
  inFlightBuild = null;
}

function measureUtf8Bytes(text) {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text).length;
  }
  return String(text || '').length * 2;
}

export class SalesCatalogSnapshotService {
  /**
   * 获取当前代际的销售端目录只读快照。
   * 仅当 `env.KV` 可用且 `product_projection.is_boutique_vm` 列已就绪时启用；
   * 任意 KV/D1 异常或超体积时返回 `null`，由调用方回退 D1 查询。
   *
   * @param {import('hono').Context | { env?: any, DB?: any, KV?: any }} contextOrEnv
   * @returns {Promise<{ generation: string, builtAt: number, items: Array<object>, categories: Array<object> } | null>}
   */
  async getSnapshot(contextOrEnv) {
    const env = contextOrEnv?.env || contextOrEnv;
    if (!env?.KV || !env?.DB || typeof env.DB.prepare !== 'function') {
      return null;
    }

    let generation;
    try {
      generation = await getCacheGeneration(env, CACHE_SCOPES.SALES_PRODUCTS);
    } catch {
      return null;
    }

    const key = `${SNAPSHOT_KEY_PREFIX}${generation}`;
    const now = Date.now();

    // 1. 命中 Isolate 单条目内存缓存（15s）
    if (memoryEntry && memoryEntry.key === key && memoryEntry.expiresAt > now) {
      return memoryEntry.snapshot;
    }

    // 2. 查 KV 共享快照
    try {
      const cached = await env.KV.get(key, 'json');
      if (cached && Array.isArray(cached.items) && Array.isArray(cached.categories)) {
        memoryEntry = {
          key,
          snapshot: cached,
          expiresAt: now + SNAPSHOT_MEMORY_TTL_MS,
        };
        return cached;
      }
    } catch {
      // KV 读取异常时静默降级至 D1，且不缓存异常态
      return null;
    }

    // 3. KV 未命中：单条目 singleflight 防止冷启动并发重复构建快照
    if (inFlightBuild && inFlightBuild.key === key) {
      return inFlightBuild.promise;
    }

    const buildPromise = (async () => {
      const hasBoutiqueVm = await hasProjectionBoutiqueVmColumn(env.DB);
      if (!hasBoutiqueVm) {
        return null;
      }

      let snapshot;
      try {
        snapshot = await this._buildSnapshotFromDb(env.DB, generation);
      } catch {
        return null;
      }

      if (!snapshot) return null;

      // 4. 校验体积上限（<= 4 MiB），超限时直接放弃缓存并回退
      let serialized;
      try {
        serialized = JSON.stringify(snapshot);
      } catch {
        return null;
      }

      if (measureUtf8Bytes(serialized) > SNAPSHOT_MAX_BYTES) {
        return null;
      }

      memoryEntry = {
        key,
        snapshot,
        expiresAt: Date.now() + SNAPSHOT_MEMORY_TTL_MS,
      };

      const putTask = () =>
        env.KV.put(key, serialized, {
          expirationTtl: SNAPSHOT_KV_TTL_SECONDS,
        });

      if (contextOrEnv?.env) {
        safeWaitUntil(contextOrEnv, putTask, 'sales-catalog-snapshot-put');
      } else {
        try {
          await putTask();
        } catch {
          // KV 写入失败不影响本次请求返回
        }
      }

      return snapshot;
    })().finally(() => {
      if (inFlightBuild && inFlightBuild.promise === buildPromise) {
        inFlightBuild = null;
      }
    });

    inFlightBuild = { key, promise: buildPromise };
    return buildPromise;
  }

  /**
   * 导出下发给前端 IndexedDB 的安全只读目录索引：
   * 剥离 `alertThreshold` 原始运营阈值，仅保留脱敏布尔标记 `isLowStock`，确保零敏感字段暴露。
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
    const [productsRes, pcRes, categoriesRes] = await Promise.all([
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
           WHERE pp.active_variant_count > 0
             AND pp.is_boutique_vm = 0
           ORDER BY
             CASE WHEN COALESCE(pp.total_available, COALESCE(pp.total_stock, 0)) > 0 THEN 0 ELSE 1 END ASC,
             CASE WHEN p.images IS NOT NULL AND p.images != '[]' AND p.images != '' THEN 0 ELSE 1 END ASC,
             COALESCE(pp.total_available, 0) DESC,
             p.updated_at DESC
           LIMIT ${SNAPSHOT_PRODUCT_LIMIT + 1}`
        )
        .all(),
      db
        .prepare(
          `SELECT pc.product_id, pc.category_id
           FROM product_categories pc
           JOIN product_projection pp ON pp.product_id = pc.product_id
           WHERE pp.active_variant_count > 0
             AND pp.is_boutique_vm = 0`
        )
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

    const items = [];
    for (const row of productRows) {
      if (!row?.id) continue;
      if (row.category && isNonSellableBoutiqueCategory(row.category)) continue;

      const images = parseJsonArray(row.images, []);
      const priceNum = Number(row.price);
      const availableNum = Math.max(0, Number(row.available || 0));
      const alertThresholdNum = Number(row.alert_threshold ?? 10);
      const weightNum = Number(row.weight ?? 30);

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
               AND pp.active_variant_count > 0
               AND pp.is_boutique_vm = 0
             LIMIT 500`
          )
          .bind(`"${sanitized}"*`)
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
             JOIN product_projection pp ON pp.product_id = pv.product_id
             WHERE pv.status = 'active'
               AND pp.active_variant_count > 0
               AND pp.is_boutique_vm = 0
               AND (pv.sku LIKE ? ${LIKE_ESCAPE_CLAUSE} OR pv.variant_code LIKE ? ${LIKE_ESCAPE_CLAUSE} OR pv.supplier_sku LIKE ? ${LIKE_ESCAPE_CLAUSE})
             LIMIT 200`
          )
          .bind(term, term, term)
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
               JOIN product_projection pp ON pp.product_id = vuc.product_id
               WHERE vuc.status = 'active'
                 AND pp.active_variant_count > 0
                 AND pp.is_boutique_vm = 0
                 AND (vuc.system_code_norm LIKE ? ${LIKE_ESCAPE_CLAUSE} OR vuc.supplier_code_norm LIKE ? ${LIKE_ESCAPE_CLAUSE})
               LIMIT 200`
            )
            .bind(normTerm, normTerm)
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
