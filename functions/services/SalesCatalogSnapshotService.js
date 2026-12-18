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
import { normalizeLookupToken } from '../../shared/utils/upstream-code-normalizer.js';
import {
  expandStaticCategoryTokens,
  isNonSellableBoutiqueCategory,
  SELLABLE_CATEGORY_TREE,
} from '../../shared/utils/category-taxonomy.js';
import {
  isPinyinCandidateQuery,
  matchTextWithPinyin,
  sanitizePinyinInput,
} from '../../shared/utils/pinyin-match.js';
import { hasProjectionBoutiqueVmColumn } from './SalesCatalogPolicy.js';

const SNAPSHOT_KEY_PREFIX = 'sales:catalog:snapshot:v1:g:';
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
      items.push({
        id: row.id,
        name: row.name || '',
        brand: row.brand || '',
        series: row.series || '',
        category: row.category || '',
        spu: row.spu || '',
        productCode: row.product_code || '',
        primaryImage: Array.isArray(images) && images.length > 0 ? images[0] : null,
        currency: row.currency || 'CNY',
        price: Number.isFinite(priceNum) && priceNum > 0 ? priceNum : 0,
        available: availableNum,
        alertThreshold: Number.isFinite(alertThresholdNum) ? alertThresholdNum : 10,
        weight: Number.isFinite(weightNum) ? weightNum : 30,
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
   * 基于快照内存计算默认状态下的筛选分面（品牌、品类、系列、6 大一级分类树及款数）。
   */
  buildFacetsFromSnapshot(snapshot, { stockState = 'in_stock' } = {}) {
    const matchedItems = filterItemsByStockState(snapshot?.items || [], stockState);
    const snapshotCategories = snapshot?.categories || [];
    const catNameById = new Map(snapshotCategories.map((c) => [c.id, c.name]));

    const brandSet = new Set();
    const seriesSet = new Set();
    const categorySet = new Set();

    for (const item of matchedItems) {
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

    const brands = [...brandSet].sort(compareCaseInsensitive);
    const series = [...seriesSet].sort(compareCaseInsensitive);
    const categories = [...categorySet].sort(compareCaseInsensitive);
    const categoryGroups = buildCategoryGroupsFromItems(matchedItems, snapshotCategories);

    return {
      total: matchedItems.length,
      filters: {
        brands,
        categories,
        series,
        ...(categoryGroups.length > 0 ? { categoryGroups } : {}),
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
