/**
 * 销售端目录只读快照服务 (SalesCatalogSnapshotService)
 * ====================================================
 *
 * 将销售端高频聚合/检索（默认筛选分面、`/suggest` 发现态与实时联想、拼音召回）
 * 从每请求数千行 D1 扫描收敛到 KV 共享版本化快照 + 15s Isolate 单条目内存缓存：
 *
 * - KV Key: `sales:catalog:snapshot:v1:g:${generation}`（绑定 `CACHE_SCOPES.SALES_PRODUCTS` 代际号）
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
import {
  expandStaticCategoryTokens,
  isNonSellableBoutiqueCategory,
  matchSellableCategoriesByKeyword,
  SELLABLE_CATEGORY_TREE,
} from '../../shared/utils/category-taxonomy.js';
import {
  isPinyinCandidateQuery,
  matchTextWithPinyin,
  sanitizePinyinInput,
} from '../../shared/utils/pinyin-match.js';
import { hasProjectionBoutiqueVmColumn } from './SalesCatalogPolicy.js';

const SNAPSHOT_KEY_PREFIX = 'sales:catalog:snapshot:v2:g:';
const SNAPSHOT_KV_TTL_SECONDS = 600;
const SNAPSHOT_MEMORY_TTL_MS = 15_000;
const SNAPSHOT_MAX_BYTES = 4 * 1024 * 1024;
const SNAPSHOT_PRODUCT_LIMIT = 6000;

// 严格单条目 Isolate 内存缓存：{ key: string, snapshot: object, expiresAt: number } | null
let memoryEntry = null;

/** 测试隔离：清空 Isolate 内快照缓存 */
export function resetSalesCatalogSnapshotCache() {
  memoryEntry = null;
}

function measureUtf8Bytes(text) {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text).length;
  }
  return String(text || '').length * 2;
}

function compareCaseInsensitive(a, b) {
  return String(a || '').localeCompare(String(b || ''), undefined, { sensitivity: 'base' });
}

function compareTieBreakDesc(a, b) {
  const diffCreated = Number(b?.createdAt || 0) - Number(a?.createdAt || 0);
  if (diffCreated !== 0) return diffCreated;
  const idA = String(a?.id || '');
  const idB = String(b?.id || '');
  if (idB > idA) return 1;
  if (idB < idA) return -1;
  return 0;
}

function normalizeTokenArray(input = []) {
  const out = [];
  for (const item of Array.isArray(input) ? input : []) {
    const trimmed = String(item ?? '').trim();
    if (trimmed) out.push(trimmed);
  }
  return [...new Set(out)];
}

function buildCategoryExpansionMatcher(rawCategories = [], snapshotCategories = []) {
  const categories = normalizeTokenArray(rawCategories).slice(0, 100);
  if (categories.length === 0) return null;

  const staticProbe = expandStaticCategoryTokens(categories);
  const shouldExpandHierarchy =
    staticProbe.recognized || categories.some((token) => token.startsWith('cat_'));

  if (!shouldExpandHierarchy) {
    const exactSet = new Set(categories);
    return (item) => exactSet.has(item.category);
  }

  if (Array.isArray(snapshotCategories) && snapshotCategories.length > 0) {
    const seedTokens = new Set([...categories, ...staticProbe.names, ...staticProbe.ids]);
    const childrenByParentId = new Map();
    const expandedIds = new Set();
    const expandedNames = new Set(seedTokens);
    const queue = [];

    for (const cat of snapshotCategories) {
      if (!cat?.id) continue;
      if (cat.parentId) {
        if (!childrenByParentId.has(cat.parentId)) {
          childrenByParentId.set(cat.parentId, []);
        }
        childrenByParentId.get(cat.parentId).push(cat);
      }
      if (seedTokens.has(cat.id) || (cat.name && seedTokens.has(cat.name))) {
        expandedIds.add(cat.id);
        if (cat.name) expandedNames.add(cat.name);
        queue.push(cat.id);
      }
    }

    for (const token of seedTokens) {
      expandedIds.add(token);
    }

    while (queue.length > 0) {
      const parentId = queue.shift();
      for (const child of childrenByParentId.get(parentId) || []) {
        if (!expandedIds.has(child.id)) {
          expandedIds.add(child.id);
          if (child.name) expandedNames.add(child.name);
          queue.push(child.id);
        }
      }
    }

    return (item) =>
      expandedNames.has(item.category) ||
      (Array.isArray(item.catIds) && item.catIds.some((cid) => expandedIds.has(cid)));
  }

  const targetNames = new Set(staticProbe.names.length > 0 ? staticProbe.names : categories);
  const targetIds = new Set(staticProbe.ids);
  return (item) =>
    targetNames.has(item.category) ||
    (targetIds.size > 0 &&
      Array.isArray(item.catIds) &&
      item.catIds.some((cid) => targetIds.has(cid)));
}

function matchesPriceRange(item, minPrice, maxPrice) {
  const hasMin = minPrice !== undefined && minPrice !== null && String(minPrice).trim() !== '';
  const hasMax = maxPrice !== undefined && maxPrice !== null && String(maxPrice).trim() !== '';
  const parsedMin = hasMin ? Number(minPrice) : NaN;
  const parsedMax = hasMax ? Number(maxPrice) : NaN;
  const price = Number(item?.price || 0);

  if (Number.isFinite(parsedMin) && parsedMin > 0 && price < parsedMin) {
    return false;
  }
  if (Number.isFinite(parsedMax) && parsedMax >= 0) {
    if (parsedMax === 0) {
      if (price > 0) return false;
    } else if (!(price > 0 && price <= parsedMax)) {
      return false;
    }
  }
  return true;
}

function collectFacetsForItems(items = [], snapshotCategories = []) {
  const catNameById = new Map(
    (Array.isArray(snapshotCategories) ? snapshotCategories : []).map((c) => [c.id, c.name])
  );
  const brandSet = new Set();
  const seriesSet = new Set();
  const categorySet = new Set();

  for (const item of items) {
    if (item.brand) brandSet.add(item.brand);
    if (item.series) seriesSet.add(item.series);
    if (item.category && !isNonSellableBoutiqueCategory(item.category)) {
      categorySet.add(item.category);
    }
    if (Array.isArray(item.catIds)) {
      for (const cid of item.catIds) {
        const cname = catNameById.get(cid);
        if (cname && !isNonSellableBoutiqueCategory(cname)) {
          categorySet.add(cname);
        }
      }
    }
  }

  return {
    brands: [...brandSet].sort(compareCaseInsensitive),
    categories: [...categorySet].sort(compareCaseInsensitive),
    series: [...seriesSet].sort(compareCaseInsensitive),
    categoryGroups: buildCategoryGroupsFromItems(items, snapshotCategories),
  };
}

function filterItemsByStockState(items = [], stockState = 'in_stock') {
  const normalized = String(stockState || '').trim().toLowerCase();
  if (normalized === 'all') {
    return items;
  }
  if (normalized === 'out_of_stock') {
    return items.filter((item) => Number(item.available || 0) <= 0);
  }
  if (normalized === 'low_stock') {
    return items.filter((item) => {
      const avail = Number(item.available || 0);
      const threshold = Number(item.alertThreshold ?? 10);
      return avail > 0 && avail <= threshold;
    });
  }
  return items.filter((item) => Number(item.available || 0) > 0);
}

function buildCategoryGroupsFromItems(matchedItems = [], snapshotCategories = []) {
  const byId = new Map();
  const byName = new Map();
  for (const cat of Array.isArray(snapshotCategories) ? snapshotCategories : []) {
    if (!cat?.id) continue;
    byId.set(cat.id, cat);
    if (cat.name && !byName.has(cat.name)) {
      byName.set(cat.name, cat);
    }
  }

  const minorCounts = new Map();
  const majorCounts = new Map();
  const hasCategoryRows = byId.size > 0;

  if (hasCategoryRows) {
    for (const item of matchedItems) {
      const minorIds = new Set();
      const majorIds = new Set();

      if (item.category) {
        const direct = byName.get(item.category) || byId.get(item.category);
        if (direct?.id) {
          minorIds.add(direct.id);
          majorIds.add(direct.parentId || direct.id);
        }
      }
      if (Array.isArray(item.catIds)) {
        for (const cid of item.catIds) {
          const cat = byId.get(cid);
          if (!cat?.id) continue;
          minorIds.add(cat.id);
          majorIds.add(cat.parentId || cat.id);
        }
      }

      for (const mid of minorIds) {
        minorCounts.set(mid, (minorCounts.get(mid) || 0) + 1);
      }
      for (const majId of majorIds) {
        majorCounts.set(majId, (majorCounts.get(majId) || 0) + 1);
      }
    }
  } else {
    // categories 表为空时回退静态权威分类树映射
    const minorIdByName = new Map();
    const majorIdByName = new Map();
    const majorIdByMinorId = new Map();
    for (const group of SELLABLE_CATEGORY_TREE) {
      majorIdByName.set(group.name, group.id);
      for (const child of group.children) {
        minorIdByName.set(child.name, child.id);
        majorIdByMinorId.set(child.id, group.id);
      }
    }

    for (const item of matchedItems) {
      const catName = String(item.category || '').trim();
      if (!catName) continue;
      const minorId = minorIdByName.get(catName);
      if (minorId) {
        minorCounts.set(minorId, (minorCounts.get(minorId) || 0) + 1);
        const majorId = majorIdByMinorId.get(minorId);
        if (majorId) {
          majorCounts.set(majorId, (majorCounts.get(majorId) || 0) + 1);
        }
        continue;
      }
      const directMajorId = majorIdByName.get(catName);
      if (directMajorId) {
        majorCounts.set(directMajorId, (majorCounts.get(directMajorId) || 0) + 1);
      }
    }
  }

  const knownChildIds = new Set(
    SELLABLE_CATEGORY_TREE.flatMap((g) => (g.children || []).map((c) => c.id))
  );
  const extraChildrenByMajor = new Map();
  if (hasCategoryRows) {
    for (const [id, count] of minorCounts.entries()) {
      if (count <= 0 || knownChildIds.has(id) || isNonSellableBoutiqueCategory(id)) continue;
      const cat = byId.get(id);
      if (!cat?.parentId) continue;
      if (isNonSellableBoutiqueCategory(cat.parentId) || isNonSellableBoutiqueCategory(cat.name)) {
        continue;
      }
      if (!extraChildrenByMajor.has(cat.parentId)) {
        extraChildrenByMajor.set(cat.parentId, []);
      }
      extraChildrenByMajor.get(cat.parentId).push({
        id: cat.id,
        name: cat.name,
        sortOrder: Number(cat.sortOrder) || 999,
        count,
      });
    }
    for (const list of extraChildrenByMajor.values()) {
      list.sort((a, b) => a.sortOrder - b.sortOrder || compareCaseInsensitive(a.name, b.name));
    }
  }

  const groups = [];
  for (const group of SELLABLE_CATEGORY_TREE) {
    const children = [];
    let sumChildren = 0;
    for (const child of group.children) {
      const childCount = minorCounts.get(child.id) || 0;
      if (childCount <= 0) continue;
      sumChildren += childCount;
      children.push({
        id: child.id,
        name: child.name,
        sortOrder: child.sortOrder,
        count: childCount,
      });
    }
    for (const extraChild of extraChildrenByMajor.get(group.id) || []) {
      sumChildren += extraChild.count;
      children.push(extraChild);
    }
    const groupCount = majorCounts.get(group.id) || sumChildren;
    if (children.length > 0 || groupCount > 0) {
      groups.push({
        id: group.id,
        name: group.name,
        sortOrder: group.sortOrder,
        count: groupCount,
        children,
      });
    }
  }

  return groups;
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

    // 3. KV 未命中：仅在投影列已迁移就绪时构建快照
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

  /**
   * 基于 KV 快照执行全维度商品筛选、搜索匹配、联动分面聚合、排序与分页（替代 6 遍重型 SQL）。
   */
  queryCatalogFromSnapshot(snapshot, options = {}) {
    const {
      search = '',
      brands = [],
      categories = [],
      seriesList = [],
      stockState = 'in_stock',
      minPrice = undefined,
      maxPrice = undefined,
      sortBy = 'recommended',
      sortOrder = 'desc',
      page = 1,
      limit = 12,
      includeFilters = false,
      facetsOnly = false,
      extraMatchedProductIds = null,
    } = options;

    const snapshotItems = Array.isArray(snapshot?.items) ? snapshot.items : [];
    const snapshotCategories = Array.isArray(snapshot?.categories) ? snapshot.categories : [];

    // 1. 先应用库存状态 + 价格区间过滤
    let baseItems = filterItemsByStockState(snapshotItems, stockState);
    if (
      (minPrice !== undefined && minPrice !== null && String(minPrice).trim() !== '') ||
      (maxPrice !== undefined && maxPrice !== null && String(maxPrice).trim() !== '')
    ) {
      baseItems = baseItems.filter((item) => matchesPriceRange(item, minPrice, maxPrice));
    }

    // 2. 应用搜索关键词过滤（名称/品牌/系列/品类/SPU/商品编码 + 多词交集 + 品类语义 + 拼音 + D1 增量 FTS/变体/上游码召回）
    const trimmedSearch = String(search || '').trim();
    if (trimmedSearch) {
      const lowerRaw = trimmedSearch.toLowerCase();
      const searchTokens = trimmedSearch
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 4)
        .map((t) => t.toLowerCase());
      const kwCats = matchSellableCategoriesByKeyword(trimmedSearch);
      const kwCatNames = new Set(kwCats.names);
      const kwCatIds = new Set(kwCats.ids);

      const cleanedPinyin = sanitizePinyinInput(trimmedSearch);
      const pinyinRecall =
        cleanedPinyin && isPinyinCandidateQuery(cleanedPinyin)
          ? this.resolvePinyinRecallFromSnapshot(snapshot, trimmedSearch)
          : { productIds: [], categoryNames: [], categoryIds: [] };
      const pyProductIds = new Set(pinyinRecall.productIds);
      const pyCatNames = new Set(pinyinRecall.categoryNames);
      const pyCatIds = new Set(pinyinRecall.categoryIds);

      const extraIdSet =
        extraMatchedProductIds instanceof Set
          ? extraMatchedProductIds
          : new Set(Array.isArray(extraMatchedProductIds) ? extraMatchedProductIds : []);

      baseItems = baseItems.filter((item) => {
        if (extraIdSet.has(item.id)) return true;

        const fields = [
          item.name,
          item.brand,
          item.series,
          item.category,
          item.spu,
          item.productCode,
        ];
        if (fields.some((val) => val && String(val).toLowerCase().includes(lowerRaw))) {
          return true;
        }

        if (searchTokens.length >= 2) {
          const combined = fields.map((v) => String(v || '')).join(' ').toLowerCase();
          if (searchTokens.every((tk) => combined.includes(tk))) {
            return true;
          }
        }

        const catIds = Array.isArray(item.catIds) ? item.catIds : [];
        if (
          (kwCatNames.size > 0 && kwCatNames.has(item.category)) ||
          (kwCatIds.size > 0 && catIds.some((cid) => kwCatIds.has(cid)))
        ) {
          return true;
        }

        if (
          pyProductIds.has(item.id) ||
          (pyCatNames.size > 0 && pyCatNames.has(item.category)) ||
          (pyCatIds.size > 0 && catIds.some((cid) => pyCatIds.has(cid)))
        ) {
          return true;
        }

        return false;
      });
    }

    // 3. 构建品牌、品类、系列维度判定器，并计算联动分面（与 ProductRepository omit 语义一致）
    const normalizedBrands = normalizeTokenArray(brands);
    const normalizedSeries = normalizeTokenArray(seriesList);
    const brandSet = new Set(normalizedBrands);
    const seriesSet = new Set(normalizedSeries);
    const matchCategory = buildCategoryExpansionMatcher(categories, snapshotCategories);

    const matchBrand = (item) => brandSet.size === 0 || brandSet.has(item.brand);
    const matchSeries = (item) => seriesSet.size === 0 || seriesSet.has(item.series);
    const matchCategoryFn = (item) => (matchCategory ? matchCategory(item) : true);

    const matchedItems = [];
    const brandFacetItems = [];
    const categoryFacetItems = [];
    const seriesFacetItems = [];
    const needFilters = Boolean(includeFilters || facetsOnly);

    for (const item of baseItems) {
      const okBrand = matchBrand(item);
      const okCategory = matchCategoryFn(item);
      const okSeries = matchSeries(item);

      if (okBrand && okCategory && okSeries) {
        matchedItems.push(item);
      }
      if (needFilters) {
        if (okCategory && okSeries) brandFacetItems.push(item);
        if (okBrand && okSeries) categoryFacetItems.push(item);
        if (okBrand && okCategory) seriesFacetItems.push(item);
      }
    }

    let filters;
    if (needFilters) {
      const brandFacets = collectFacetsForItems(brandFacetItems, snapshotCategories);
      const categoryFacets = collectFacetsForItems(categoryFacetItems, snapshotCategories);
      const seriesFacets = collectFacetsForItems(seriesFacetItems, snapshotCategories);
      filters = {
        brands: brandFacets.brands,
        categories: categoryFacets.categories,
        series: seriesFacets.series,
        ...(categoryFacets.categoryGroups.length > 0
          ? { categoryGroups: categoryFacets.categoryGroups }
          : {}),
      };
    }

    const safePage = Number.isFinite(Number(page)) && Number(page) >= 1 ? Math.floor(Number(page)) : 1;
    const safeLimit =
      Number.isFinite(Number(limit)) && Number(limit) >= 1
        ? Math.min(Math.floor(Number(limit)), 100)
        : 12;

    if (facetsOnly) {
      return {
        total: matchedItems.length,
        page: 1,
        limit: 0,
        pageIds: [],
        filters,
      };
    }

    // 4. 排序（严格对齐 ProductRepository.search SQL 排序与平局规则）
    const dir = String(sortOrder || '').toLowerCase() === 'asc' ? 1 : -1;
    const sorted = [...matchedItems].sort((a, b) => {
      if (sortBy === 'recommended') {
        const diffWeight = Number(b.weight ?? 30) - Number(a.weight ?? 30);
        if (diffWeight !== 0) return diffWeight;
        const stockRankA = Number(a.available || 0) > 0 ? 0 : 1;
        const stockRankB = Number(b.available || 0) > 0 ? 0 : 1;
        if (stockRankA !== stockRankB) return stockRankA - stockRankB;
        const imgRankA = a.hasImages || Boolean(a.primaryImage) ? 0 : 1;
        const imgRankB = b.hasImages || Boolean(b.primaryImage) ? 0 : 1;
        if (imgRankA !== imgRankB) return imgRankA - imgRankB;
        return compareTieBreakDesc(a, b);
      }

      if (sortBy === 'price') {
        const priceA = Number(a.price || 0);
        const priceB = Number(b.price || 0);
        const zeroRankA = priceA > 0 ? 0 : 1;
        const zeroRankB = priceB > 0 ? 0 : 1;
        if (zeroRankA !== zeroRankB) return zeroRankA - zeroRankB;
        if (priceA !== priceB) return (priceA - priceB) * dir;
        return compareTieBreakDesc(a, b);
      }

      if (sortBy === 'stock') {
        const availA = Number(a.available || 0);
        const availB = Number(b.available || 0);
        if (availA !== availB) return (availA - availB) * dir;
        return compareTieBreakDesc(a, b);
      }

      if (sortBy === 'updatedAt') {
        const updA = Number(a.updatedAt || 0);
        const updB = Number(b.updatedAt || 0);
        if (updA !== updB) return (updA - updB) * dir;
        return compareTieBreakDesc(a, b);
      }

      if (sortBy === 'name') {
        const nameCmp = compareCaseInsensitive(a.name, b.name);
        if (nameCmp !== 0) return nameCmp * dir;
        return compareTieBreakDesc(a, b);
      }

      return compareTieBreakDesc(a, b);
    });

    const offset = (safePage - 1) * safeLimit;
    const pageIds = sorted.slice(offset, offset + safeLimit).map((item) => item.id);

    return {
      total: matchedItems.length,
      page: safePage,
      limit: safeLimit,
      pageIds,
      ...(filters ? { filters } : {}),
    };
  }

  /**
   * 基于快照内存计算默认状态下的筛选分面（品牌、品类、系列、6 大一级分类树及款数）。
   */
  buildFacetsFromSnapshot(snapshot, { stockState = 'in_stock' } = {}) {
    const matchedItems = filterItemsByStockState(snapshot?.items || [], stockState);
    const facets = collectFacetsForItems(matchedItems, snapshot?.categories || []);

    return {
      total: matchedItems.length,
      filters: {
        brands: facets.brands,
        categories: facets.categories,
        series: facets.series,
        ...(facets.categoryGroups.length > 0 ? { categoryGroups: facets.categoryGroups } : {}),
      },
    };
  }

  /**
   * 基于快照构建 `/suggest` 空输入发现态（热门词池、在售大类、精选带图单品）。
   */
  buildDiscoveryFromSnapshot(snapshot) {
    const facets = this.buildFacetsFromSnapshot(snapshot, { stockState: 'all' });
    const categoryGroups = facets.filters.categoryGroups || [];
    const brands = facets.filters.brands || [];
    const series = facets.filters.series || [];
    const featuredRows = (snapshot?.items || []).slice(0, 12);

    const featuredProducts = featuredRows.slice(0, 6).map((item) => {
      const priceNum = Number(item.price);
      return {
        id: item.id,
        name: item.name,
        brand: item.brand || '',
        series: item.series || '',
        category: item.category || '',
        sku: item.spu || '',
        price: Number.isFinite(priceNum) && priceNum > 0 ? priceNum : null,
        currency: item.currency || 'CNY',
        primaryImage: item.primaryImage || null,
        availableQuantity: Math.max(0, Number(item.available || 0)),
      };
    });

    const hotPool = [];
    const seenHot = new Set();
    const pushHot = (text, kind, extra = {}) => {
      const normalized = String(text || '').trim();
      if (!normalized) return;
      const key = normalized.toLowerCase();
      if (seenHot.has(key)) return;
      seenHot.add(key);
      hotPool.push({ text: normalized, kind, ...extra });
    };

    const sortedMinors = categoryGroups
      .flatMap((g) => (g.children || []).map((child) => ({ ...child, parentName: g.name })))
      .sort((a, b) => (b.count || 0) - (a.count || 0));
    for (const minor of sortedMinors.slice(0, 6)) {
      pushHot(minor.name, 'category', { count: minor.count, parentName: minor.parentName });
    }
    for (const brand of brands.slice(0, 6)) {
      pushHot(brand, 'brand');
    }
    for (const ser of series.slice(0, 6)) {
      pushHot(ser, 'keyword');
    }
    for (const prod of featuredRows.slice(0, 8)) {
      if (prod?.name && prod.name.length <= 16) {
        pushHot(prod.name, 'product', { id: prod.id });
      }
    }

    return {
      mode: 'discovery',
      query: '',
      suggestions: [],
      totalMatched: 0,
      discovery: {
        hotKeywords: hotPool.slice(0, 24),
        categories: categoryGroups.map((g) => ({
          id: g.id,
          name: g.name,
          count: g.count || 0,
          childrenCount: Array.isArray(g.children) ? g.children.length : 0,
        })),
        featuredProducts,
      },
    };
  }

  /**
   * 基于快照构建 `/suggest?q=...` 实时联想（品类直达 + 品牌直达 + 商品拼音/中文/款号联想）。
   */
  buildSuggestionsFromSnapshot(
    snapshot,
    rawQuery,
    limit = 10,
    upstreamMatchByProduct = new Map()
  ) {
    const cleanedQuery = sanitizePinyinInput(rawQuery);
    const normCodeToken = normalizeLookupToken(rawQuery);
    const hasCodeDigit = /\d/.test(normCodeToken);
    const shouldQueryUpstreamCodes =
      Boolean(normCodeToken) && (hasCodeDigit || normCodeToken.length >= 3);

    const categoryGroups = buildCategoryGroupsFromItems(
      snapshot?.items || [],
      snapshot?.categories || []
    );

    const categorySuggestions = [];
    for (const group of categoryGroups) {
      const majorMatch = matchTextWithPinyin(group.name, rawQuery);
      if (majorMatch.matched) {
        categorySuggestions.push({
          type: 'category',
          id: `cat:${group.name}`,
          text: group.name,
          value: group.name,
          count: group.count || 0,
          matchIndices: majorMatch.indices,
          matchKind: majorMatch.kind,
          _score: majorMatch.score + 5,
        });
      }
      for (const child of group.children || []) {
        const childMatch = matchTextWithPinyin(child.name, rawQuery);
        if (childMatch.matched) {
          categorySuggestions.push({
            type: 'category',
            id: `cat:${child.name}`,
            text: child.name,
            value: child.name,
            parentName: group.name,
            count: child.count || 0,
            matchIndices: childMatch.indices,
            matchKind: childMatch.kind,
            _score: childMatch.score + 12,
          });
        }
      }
    }
    categorySuggestions.sort((a, b) => b._score - a._score || (b.count || 0) - (a.count || 0));

    const brandMap = new Map();
    const productMatches = [];
    const lowerRaw = rawQuery.toLowerCase();
    const tokens = cleanedQuery.split(/\s+/).filter(Boolean);

    for (const row of snapshot?.items || []) {
      if (!row?.id) continue;

      if (row.brand) {
        const bKey = row.brand.toLowerCase();
        if (!brandMap.has(bKey)) {
          const bMatch = matchTextWithPinyin(row.brand, rawQuery);
          brandMap.set(bKey, {
            matched: bMatch.matched,
            name: row.brand,
            score: bMatch.score,
            indices: bMatch.indices,
            kind: bMatch.kind,
            count: 1,
          });
        } else {
          brandMap.get(bKey).count += 1;
        }
      }

      const nameMatch = matchTextWithPinyin(row.name || '', rawQuery);
      let bestScore = nameMatch.matched ? nameMatch.score + 30 : 0;
      let matchIndices = nameMatch.matched ? nameMatch.indices : [];
      let matchKind = nameMatch.matched ? nameMatch.kind : 'none';
      let matchedCode = '';

      const upstreamHit = upstreamMatchByProduct.get(row.id);
      if (upstreamHit?.code) {
        matchedCode = upstreamHit.code;
        const codeScore = upstreamHit.isExact
          ? 135
          : hasCodeDigit
            ? upstreamHit.isPrefix
              ? 122
              : 115
            : upstreamHit.isPrefix
              ? 96
              : 74;
        if (bestScore < codeScore) {
          bestScore = codeScore;
          matchKind = 'code';
        }
      } else if (
        shouldQueryUpstreamCodes &&
        ((row.spu && String(row.spu).toLowerCase().includes(lowerRaw)) ||
          (row.productCode && String(row.productCode).toLowerCase().includes(lowerRaw)))
      ) {
        matchedCode = row.spu || row.productCode || '';
        const codeScore = hasCodeDigit ? 114 : 74;
        if (bestScore < codeScore) {
          bestScore = codeScore;
          matchKind = 'code';
        }
      }

      if (bestScore === 0) {
        const brandHit = matchTextWithPinyin(row.brand || '', rawQuery);
        const seriesHit = matchTextWithPinyin(row.series || '', rawQuery);
        const catHit = matchTextWithPinyin(row.category || '', rawQuery);
        if (brandHit.matched) {
          bestScore = brandHit.score;
          matchKind = brandHit.kind;
        } else if (seriesHit.matched) {
          bestScore = seriesHit.score;
          matchKind = seriesHit.kind;
        } else if (catHit.matched) {
          bestScore = catHit.score - 5;
          matchKind = catHit.kind;
        } else if (tokens.length >= 2) {
          const combined = `${row.name || ''} ${row.brand || ''} ${row.series || ''} ${row.category || ''}`;
          const combinedHit = matchTextWithPinyin(combined, rawQuery);
          if (combinedHit.matched) {
            bestScore = combinedHit.score;
            matchKind = combinedHit.kind;
          }
        }
      }

      if (bestScore > 0) {
        const priceNum = Number(row.price);
        const availableQuantity = Math.max(0, Number(row.available || 0));
        productMatches.push({
          type: 'product',
          id: row.id,
          text: row.name,
          brand: row.brand || '',
          series: row.series || '',
          category: row.category || '',
          sku: matchedCode || row.spu || '',
          matchedCode,
          price: Number.isFinite(priceNum) && priceNum > 0 ? priceNum : null,
          currency: row.currency || 'CNY',
          primaryImage: row.primaryImage || null,
          availableQuantity,
          matchIndices,
          matchKind,
          _score: bestScore,
        });
      }
    }

    const brandSuggestions = [...brandMap.values()]
      .filter((entry) => entry.matched)
      .sort((a, b) => b.score - a.score || b.count - a.count)
      .slice(0, 2)
      .map((entry) => ({
        type: 'brand',
        id: `brand:${entry.name}`,
        text: entry.name,
        value: entry.name,
        count: entry.count,
        matchIndices: entry.indices,
        matchKind: entry.kind,
      }));

    productMatches.sort(
      (a, b) =>
        b._score - a._score ||
        (b.availableQuantity > 0 ? 1 : 0) - (a.availableQuantity > 0 ? 1 : 0) ||
        String(a.text || '').length - String(b.text || '').length
    );

    const topCategories = categorySuggestions.slice(0, 2).map(({ _score, ...rest }) => rest);
    const productSlots = Math.max(4, limit - topCategories.length - brandSuggestions.length);
    const topProducts = productMatches.slice(0, productSlots).map(({ _score, ...rest }) => rest);

    return {
      mode: 'suggest',
      query: rawQuery,
      normalizedQuery: cleanedQuery,
      totalMatched: productMatches.length,
      suggestions: [...topCategories, ...brandSuggestions, ...topProducts],
    };
  }

  /**
   * 基于快照内存计算拼音/中拼混合检索词的召回 ID 与品类列表，替代 ProductRepository._resolvePinyinRecall 的 D1 4000 行扫描。
   */
  resolvePinyinRecallFromSnapshot(snapshot, rawSearch) {
    const cleaned = sanitizePinyinInput(rawSearch);
    if (!cleaned || !isPinyinCandidateQuery(cleaned)) {
      return { productIds: [], categoryNames: [], categoryIds: [] };
    }

    const matchedCatTokens = [];
    for (const group of SELLABLE_CATEGORY_TREE) {
      if (matchTextWithPinyin(group.name, cleaned).matched) {
        matchedCatTokens.push(group.name);
      }
      for (const child of group.children || []) {
        if (matchTextWithPinyin(child.name, cleaned).matched) {
          matchedCatTokens.push(child.name);
        }
      }
    }
    const expandedCats =
      matchedCatTokens.length > 0
        ? expandStaticCategoryTokens(matchedCatTokens)
        : { names: [], ids: [] };

    const scoredIds = [];
    const tokens = cleaned.split(/\s+/).filter(Boolean);
    for (const row of snapshot?.items || []) {
      if (!row?.id) continue;
      const nameMatch = matchTextWithPinyin(row.name || '', cleaned);
      if (nameMatch.matched) {
        scoredIds.push({ id: row.id, score: nameMatch.score + 20 });
        continue;
      }
      const catMatch = matchTextWithPinyin(row.category || '', cleaned);
      if (catMatch.matched) {
        scoredIds.push({ id: row.id, score: catMatch.score });
        continue;
      }
      if (tokens.length >= 2) {
        const combined = `${row.name || ''} ${row.brand || ''} ${row.series || ''} ${row.category || ''}`;
        const combinedMatch = matchTextWithPinyin(combined, cleaned);
        if (combinedMatch.matched) {
          scoredIds.push({ id: row.id, score: combinedMatch.score });
        }
      }
    }

    scoredIds.sort((a, b) => b.score - a.score);
    const maxIds = cleaned.replace(/\s+/g, '').length <= 1 ? 250 : 2000;
    return {
      productIds: scoredIds.slice(0, maxIds).map((item) => item.id),
      categoryNames: expandedCats.names,
      categoryIds: expandedCats.ids,
    };
  }
}
