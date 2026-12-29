/**
 * 销售端目录只读快照服务 (SalesCatalogSnapshotService)
 * ====================================================
 *
 * 将销售端高频聚合/检索（默认筛选分面、`/suggest` 发现态与实时联想、拼音召回、全维度查询）
 * 及文件分发 Tier 1 商品图集引用白名单，从每请求数千行 D1 扫描收敛到统一的 Workers-safe
 * 版本化 KV + Isolate 有界同步内存缓存（`createVersionedKvCache`）：
 *
 * - KV Key: `sales:catalog:snapshot:v2:g:${generation}`（绑定 `CACHE_SCOPES.SALES_PRODUCTS` 代际号）
 * - KV TTL: 3600s（代际号保证写变更即时失效，延长 TTL 降低无变更自然过期重建频率）；
 *   Isolate 内存 TTL: 30s（严禁模块级保存任何跨请求 Promise/thenable）
 * - 强制透传 `{ env, executionCtx }`，非关键 KV 回填一律走双层兜底 `safeWaitUntil` 异步落盘；
 *   高频子资源（如 `/file/:id`）须传 `{ allowBuild: false }` 仅读热缓存，严禁触发冷建风暴
 * - 免费额度守卫：严禁在快照构建中全扫 `product_variants` / `variant_images`（单次 2 万+ 行）；
 *   `imageRefs` 仅复用主查询已取出的 `products.images`，变体专属图由 `FileDeliveryService` Tier 2 单点索引查承接
 * - 字段白名单：仅包含销售端展示与检索必要字段，绝不包含 `cost_price`、`supplier_sku`、`suggested_purchase_price` 等内部采购字段
 * - 优雅降级：KV 缺失、KV 读写抛错、D1 故障或序列化超过 4MiB 上限时静默返回 `null`，绝不缓存残缺或异常状态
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
const SNAPSHOT_KV_TTL_SECONDS = 3600;
const SNAPSHOT_MEMORY_TTL_MS = 30_000;
const SNAPSHOT_MAX_BYTES = 4 * 1024 * 1024;
const SNAPSHOT_PRODUCT_LIMIT = 6000;

function isMissingTableError(error) {
  return /no such table/i.test(String(error?.message || error || ''));
}

/**
 * 计算 SQLite BINARY 排序下的前缀范围上界（`col >= prefix AND col < upperBound`），
 * 使规范化大写编码列在默认大小写不敏感 `LIKE` 之外也能 100% 命中 B-Tree 范围索引。
 */
export function buildAsciiPrefixUpperBound(prefix) {
  const str = String(prefix || '');
  if (!str) return null;
  for (let i = str.length - 1; i >= 0; i -= 1) {
    const code = str.charCodeAt(i);
    if (code < 0xffff) {
      return str.slice(0, i) + String.fromCharCode(code + 1);
    }
  }
  return null;
}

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
   * @param {{ allowBuild?: boolean }} [options]
   * @returns {Promise<{ generation: string, builtAt: number, items: Array<object>, categories: Array<object>, imageRefs?: Array<string> } | null>}
   */
  async getSnapshot(contextOrEnv, { allowBuild = true } = {}) {
    const { env, executionCtx } = normalizeCacheRuntime(contextOrEnv);
    if (!env?.KV || !env?.DB || typeof env.DB.prepare !== 'function') {
      return null;
    }

    return snapshotCache.get({
      env,
      executionCtx,
      allowBuild,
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

    // 免费额度防爆设计：
    // 1. 严禁全表扫 product_variants / variant_images（单次 2.2 万+ 行）；变体图由 FileDeliveryService Tier 2 单点索引查承接；
    // 2. product_categories 直接走主键覆盖扫描并在内存中按在售商品集合过滤，避免 3 表 JOIN 放大 4 倍读行数；
    // 3. 仅在明确 `no such table` 时回退空数组，D1 超额/瞬态错一律向上抛出，严禁把残缺空分类写入 KV。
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
        .prepare('SELECT product_id, category_id FROM product_categories')
        .all()
        .catch((err) => {
          if (isMissingTableError(err)) return { results: [] };
          throw err;
        }),
      db
        .prepare(
          `SELECT id, name, parent_id, sort_order
           FROM categories
           ORDER BY sort_order ASC, name COLLATE NOCASE`
        )
        .all()
        .catch((err) => {
          if (isMissingTableError(err)) return { results: [] };
          throw err;
        }),
    ]);

    const productRows = productsRes?.results || [];
    if (productRows.length > SNAPSHOT_PRODUCT_LIMIT) {
      return null;
    }

    const validProductIdSet = new Set();
    for (const row of productRows) {
      if (!row?.id) continue;
      if (row.category && isNonSellableBoutiqueCategory(row.category)) continue;
      validProductIdSet.add(row.id);
    }

    const catIdsByProductId = new Map();
    for (const row of pcRes?.results || []) {
      if (!row?.product_id || !row?.category_id) continue;
      if (!validProductIdSet.has(row.product_id)) continue;
      if (!catIdsByProductId.has(row.product_id)) {
        catIdsByProductId.set(row.product_id, []);
      }
      catIdsByProductId.get(row.product_id).push(row.category_id);
    }

    const imageRefSet = new Set();
    const items = [];
    for (const row of productRows) {
      if (!row?.id || !validProductIdSet.has(row.id)) continue;

      const images = parseJsonArray(row.images, []);
      const priceNum = Number(row.price);
      const availableNum = Math.max(0, Number(row.available || 0));
      const alertThresholdNum = Number(row.alert_threshold ?? 10);
      const weightNum = Number(row.weight ?? 30);

      // Tier 1 零额外读取：仅复用主查询已取出的在售商品图集（含主图与副图）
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
   * 搜索关键词时的轻量增量 D1 召回（仅在 search 非空时触发，最多 3 条索引驱动查询）：
   * 1. `products_fts` 通过 `CROSS JOIN` 强制 FTS 倒排驱动，杜绝先扫全表 `product_projection`；
   * 2. 当包含字母或数字时，`variant_upstream_codes` 与 `product_variants` 优先走 B-Tree 前缀范围索引
   *    （未命中仅读个位数行，不因拼音搜索误扫全表）；仅在含数字且前缀无命中时执行有界 `MATERIALIZED` 包含兜底。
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
    const hasDigit = /\d/.test(normToken);
    const term = buildContainsPattern(trimmed);
    const normTerm = normToken ? buildContainsPattern(normToken) : '';
    const sellable = await buildActiveSellableProductClause(db, 'p', 'pp');
    const needsProductsJoin = sellable.params.length > 0;
    const projectionJoinSql = needsProductsJoin
      ? 'CROSS JOIN products p ON p.id = matched.product_id CROSS JOIN product_projection pp ON pp.product_id = p.id'
      : 'CROSS JOIN product_projection pp ON pp.product_id = matched.product_id';

    // 1. FTS5 驱动：使用 CROSS JOIN 锁定 products_fts 为外层驱动表（避免 SQLite 重排先扫 2,000+ 行 pp）
    const ftsPromise = (async () => {
      try {
        const hasFts = await checkFtsTable(db, 'products_fts');
        if (!hasFts) return [];
        const sanitized = sanitizeFts5Query(trimmed);
        if (!sanitized) return [];
        const res = await db
          .prepare(
            `SELECT p.id AS product_id
             FROM products_fts
             CROSS JOIN products p ON p.rowid = products_fts.rowid
             CROSS JOIN product_projection pp ON pp.product_id = p.id
             WHERE products_fts MATCH ?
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

    // 2. product_variants：优先走 +status 抑制 + B-Tree 前缀范围索引，仅含数字且无前缀命中时回退有界包含查
    const variantPromise = hasAlphaNum
      ? (async () => {
          try {
            const rawPrefix = trimmed;
            const upperPrefix = trimmed.toUpperCase();
            const rawUpperBound = buildAsciiPrefixUpperBound(rawPrefix);
            const upperBound = buildAsciiPrefixUpperBound(upperPrefix);
            if (rawUpperBound && upperBound) {
              const branches = [
                'SELECT product_id FROM product_variants WHERE +status = \'active\' AND sku >= ? AND sku < ?',
                'SELECT product_id FROM product_variants WHERE +status = \'active\' AND variant_code >= ? AND variant_code < ?',
                'SELECT product_id FROM product_variants WHERE +status = \'active\' AND supplier_sku >= ? AND supplier_sku < ?',
              ];
              const params = [
                rawPrefix,
                rawUpperBound,
                rawPrefix,
                rawUpperBound,
                rawPrefix,
                rawUpperBound,
              ];
              if (upperPrefix !== rawPrefix) {
                branches.push(
                  'SELECT product_id FROM product_variants WHERE +status = \'active\' AND sku >= ? AND sku < ?',
                  'SELECT product_id FROM product_variants WHERE +status = \'active\' AND variant_code >= ? AND variant_code < ?',
                  'SELECT product_id FROM product_variants WHERE +status = \'active\' AND supplier_sku >= ? AND supplier_sku < ?'
                );
                params.push(
                  upperPrefix,
                  upperBound,
                  upperPrefix,
                  upperBound,
                  upperPrefix,
                  upperBound
                );
              }
              const prefixRes = await db
                .prepare(
                  `WITH matched AS MATERIALIZED (
                     ${branches.join('\n                     UNION\n                     ')}
                   )
                   SELECT matched.product_id
                   FROM matched
                   ${projectionJoinSql}
                   WHERE ${sellable.clause}
                   LIMIT 200`
                )
                .bind(...params, ...sellable.params)
                .all();
              const prefixRows = prefixRes?.results || [];
              if (prefixRows.length > 0 || !hasDigit) {
                return prefixRows;
              }
            }
            if (!hasDigit) {
              return [];
            }
            const fallbackRes = await db
              .prepare(
                `WITH matched AS MATERIALIZED (
                   SELECT DISTINCT product_id
                   FROM product_variants
                   WHERE status = 'active'
                     AND (sku LIKE ? ${LIKE_ESCAPE_CLAUSE} OR variant_code LIKE ? ${LIKE_ESCAPE_CLAUSE} OR supplier_sku LIKE ? ${LIKE_ESCAPE_CLAUSE})
                   LIMIT 200
                 )
                 SELECT matched.product_id
                 FROM matched
                 ${projectionJoinSql}
                 WHERE ${sellable.clause}
                 LIMIT 200`
              )
              .bind(term, term, term, ...sellable.params)
              .all();
            return fallbackRes?.results || [];
          } catch {
            return [];
          }
        })()
      : Promise.resolve([]);

    // 3. variant_upstream_codes：优先走 B-Tree 前缀范围索引（命中 idx_vuc_system_code_norm_active / idx_vuc_supplier_code_norm），
    //    纯拼音输入未命中仅读 ~2 行；仅含数字且前缀无命中时再走 MATERIALIZED 包含兜底（杜绝先扫全表 pp）
    const upstreamPromise =
      hasAlphaNum && normToken
        ? (async () => {
            try {
              const upperBound = buildAsciiPrefixUpperBound(normToken);
              if (upperBound) {
                const prefixRes = await db
                  .prepare(
                    `WITH matched AS MATERIALIZED (
                       SELECT product_id
                       FROM variant_upstream_codes
                       WHERE status = 'active'
                         AND TRIM(system_code_norm) <> ''
                         AND system_code_norm >= ? AND system_code_norm < ?
                       UNION
                       SELECT product_id
                       FROM variant_upstream_codes
                       WHERE status = 'active'
                         AND supplier_code_norm IS NOT NULL AND supplier_code_norm <> ''
                         AND supplier_code_norm >= ? AND supplier_code_norm < ?
                     )
                     SELECT matched.product_id
                     FROM matched
                     ${projectionJoinSql}
                     WHERE ${sellable.clause}
                     LIMIT 200`
                  )
                  .bind(normToken, upperBound, normToken, upperBound, ...sellable.params)
                  .all();
                const prefixRows = prefixRes?.results || [];
                if (prefixRows.length > 0 || !hasDigit) {
                  return prefixRows;
                }
              }
              if (!hasDigit || !normTerm) {
                return [];
              }
              const fallbackRes = await db
                .prepare(
                  `WITH matched AS MATERIALIZED (
                     SELECT DISTINCT product_id
                     FROM variant_upstream_codes
                     WHERE status = 'active'
                       AND (system_code_norm LIKE ? ${LIKE_ESCAPE_CLAUSE} OR supplier_code_norm LIKE ? ${LIKE_ESCAPE_CLAUSE})
                     LIMIT 200
                   )
                   SELECT matched.product_id
                   FROM matched
                   ${projectionJoinSql}
                   WHERE ${sellable.clause}
                   LIMIT 200`
                )
                .bind(normTerm, normTerm, ...sellable.params)
                .all();
              return fallbackRes?.results || [];
            } catch {
              return [];
            }
          })()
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
