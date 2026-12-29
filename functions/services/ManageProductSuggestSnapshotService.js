/**
 * 管理端商品联想轻量目录快照服务 (ManageProductSuggestSnapshotService)
 * ===================================================================
 *
 * 复用 Wave 2A Workers-safe `createVersionedKvCache` 双层缓存原语（Isolate 有界同步内存 + KV）：
 * - 绑定 `CACHE_SCOPES.MANAGE_PRODUCTS` 代际号，商品/分类变更立即切换新代际 Key，零陈旧窗；
 * - 严格最小字段白名单：仅缓存联想必需字段（id/name/brand/series/category/spu/productCode/status/primaryImage/currency/price/availableQuantity），
 *   绝不包含 `cost_price`、`min_cost_price`、`supplier_sku`、`suggested_purchase_price`、`description`、`specifications` 等成本或大文本字段；
 * - 严禁模块级保存任何 `Promise` / thenable，冷启动非关键 KV 回填一律经双层兜底 `safeWaitUntil` 异步落盘；
 * - 优雅降级：KV 缺失、KV 读写抛错、商品超 6000 行或序列化超过 4MiB 时静默返回 `null`（且绝不缓存异常状态），
 *   由调用方透明回退 D1 查询路径。
 *
 * @module services/ManageProductSuggestSnapshotService
 */

import { CACHE_SCOPES } from '../lib/hono/_shared/cache-generation.js';
import { createVersionedKvCache, normalizeCacheRuntime } from '../lib/cache/kv-cache.js';
import { parseJsonArray } from '../api/utils/json.js';
import {
  expandStaticCategoryTokens,
  SELLABLE_CATEGORY_TREE,
} from '../../shared/utils/category-taxonomy.js';
import {
  isPinyinCandidateQuery,
  matchTextWithPinyin,
  sanitizePinyinInput,
} from '../../shared/utils/pinyin-match.js';
import { normalizeLookupToken } from '../../shared/utils/upstream-code-normalizer.js';

const SNAPSHOT_KEY_PREFIX = 'manage:products:suggest:snapshot:v1:g:';
const SNAPSHOT_KV_TTL_SECONDS = 3600;
const SNAPSHOT_MEMORY_TTL_MS = 30_000;
const SNAPSHOT_MAX_BYTES = 4 * 1024 * 1024;
const SNAPSHOT_PRODUCT_LIMIT = 6000;
const SNAPSHOT_UPSTREAM_CODE_LIMIT = 15000;

function isMissingTableError(error) {
  return /no such table/i.test(String(error?.message || error || ''));
}

const snapshotCache = createVersionedKvCache({
  keyPrefix: SNAPSHOT_KEY_PREFIX,
  scopes: [CACHE_SCOPES.MANAGE_PRODUCTS],
  kvTtlSeconds: SNAPSHOT_KV_TTL_SECONDS,
  memoryTtlMs: SNAPSHOT_MEMORY_TTL_MS,
  maxBytes: SNAPSHOT_MAX_BYTES,
  maxMemoryEntries: 1,
  requireKv: true,
  validate: (cached) =>
    Boolean(
      cached &&
        Array.isArray(cached.items) &&
        Array.isArray(cached.brands) &&
        Array.isArray(cached.upstreamCodes)
    ),
  label: 'manage-product-suggest-snapshot-put',
});

/** 测试隔离：清空 Isolate 内管理端商品联想快照缓存与写租约 */
export function resetManageProductSuggestSnapshotCache() {
  snapshotCache.reset();
}

function compareCaseInsensitiveAscii(a, b) {
  const la = String(a || '').toLowerCase();
  const lb = String(b || '').toLowerCase();
  if (la < lb) return -1;
  if (la > lb) return 1;
  return 0;
}

/**
 * 归一化单条商品行（兼容快照条目与 D1 原始查询行），供快照路径与 D1 降级路径共用。
 */
function normalizeSuggestCandidate(row) {
  if (!row?.id) return null;
  const priceNum = Number(row.price);
  let primaryImage = row.primaryImage ?? null;
  if (primaryImage === null && row.images !== undefined) {
    const images = parseJsonArray(row.images, []);
    primaryImage = Array.isArray(images) && images.length > 0 ? images[0] : null;
  }
  const availableRaw =
    row.availableQuantity !== undefined ? row.availableQuantity : row.available_quantity;

  return {
    id: row.id,
    name: row.name || '',
    brand: row.brand || '',
    series: row.series || '',
    category: row.category || '',
    spu: row.spu || '',
    productCode: row.productCode ?? row.product_code ?? '',
    status: row.status === 'active' ? 'active' : 'archived',
    primaryImage,
    currency: row.currency || 'CNY',
    price: Number.isFinite(priceNum) && priceNum > 0 ? priceNum : null,
    availableQuantity: Math.max(0, Number(availableRaw || 0)),
  };
}

/**
 * 从快照内的 `upstreamCodes` 匹配当前归一化款号（exact > prefix > contains）。
 */
export function resolveUpstreamMatchesFromSnapshot(snapshot, normCodeToken) {
  const upstreamMatchByProduct = new Map();
  const normalizedQuery = String(normCodeToken || '').toUpperCase();
  if (
    !snapshot?.upstreamCodesComplete ||
    !Array.isArray(snapshot.upstreamCodes) ||
    !normalizedQuery
  ) {
    return upstreamMatchByProduct;
  }

  for (const entry of snapshot.upstreamCodes) {
    if (!entry?.pid) continue;
    const sysNorm = String(entry.sysNorm || '').toUpperCase();
    const supNorm = String(entry.supNorm || '').toUpperCase();
    const sysHit = Boolean(sysNorm) && sysNorm.includes(normalizedQuery);
    const supHit = Boolean(supNorm) && supNorm.includes(normalizedQuery);
    if (!sysHit && !supHit) continue;

    const matchedNorm = sysHit ? sysNorm : supNorm;
    const isExact = matchedNorm === normalizedQuery;
    const isPrefix = matchedNorm.startsWith(normalizedQuery);
    const rank = isExact ? 3 : isPrefix ? 2 : 1;

    const existing = upstreamMatchByProduct.get(entry.pid);
    if (existing && existing._rank >= rank) continue;

    const code = sysHit ? entry.sys || entry.sup : entry.sup || entry.sys;
    upstreamMatchByProduct.set(entry.pid, {
      code,
      isExact,
      isPrefix,
      _rank: rank,
    });
  }

  return upstreamMatchByProduct;
}

/**
 * 构建管理端「发现态」（空输入）载荷，与 D1 降级路径 100% 契约一致。
 */
export function buildManageDiscoveryPayload({
  categoryTree = [],
  brands = [],
  featuredProducts = [],
} = {}) {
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

  const minorNodes = (categoryTree || [])
    .flatMap((g) => (g.children || []).map((child) => ({ ...child, parentName: g.name })))
    .sort((a, b) => Number(b.product_count || 0) - Number(a.product_count || 0));
  for (const minor of minorNodes.slice(0, 6)) {
    pushHot(minor.name, 'category', {
      count: Number(minor.product_count || 0),
      parentName: minor.parentName,
    });
  }
  for (const major of (categoryTree || []).slice(0, 4)) {
    pushHot(major.name, 'category', { count: Number(major.product_count || 0) });
  }
  for (const brand of (brands || []).slice(0, 6)) {
    pushHot(brand, 'brand');
  }
  for (const prod of (featuredProducts || []).slice(0, 6)) {
    if (prod?.name && prod.name.length <= 18) {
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
      categories: (categoryTree || []).map((g) => ({
        id: g.id,
        name: g.name,
        count: Number(g.product_count || 0),
      })),
    },
  };
}

/**
 * 构建管理端实时搜索联想结果（品类直达 + 品牌直达 + 商品联想与高亮下标）。
 * 快照快路径与 D1 降级路径共享此唯一实现，确保排序、得分与高亮下标 100% 一致。
 */
export function buildManageSuggestionsFromItems({
  items = [],
  categoryTree = [],
  rawQuery = '',
  cleanedQuery = '',
  limit = 10,
  upstreamMatchByProduct = new Map(),
} = {}) {
  const normCodeToken = normalizeLookupToken(rawQuery);
  const hasCodeDigit = /\d/.test(normCodeToken);
  const shouldMatchCode = Boolean(normCodeToken) && (hasCodeDigit || normCodeToken.length >= 3);

  const categorySuggestions = [];
  for (const group of categoryTree || []) {
    const majorMatch = matchTextWithPinyin(group.name || '', rawQuery);
    if (majorMatch.matched) {
      categorySuggestions.push({
        type: 'category',
        id: `cat:${group.id}`,
        categoryId: group.id,
        text: group.name,
        value: group.name,
        count: Number(group.product_count || 0),
        matchIndices: majorMatch.indices,
        matchKind: majorMatch.kind,
        _score: majorMatch.score + 5,
      });
    }
    for (const child of group.children || []) {
      const childMatch = matchTextWithPinyin(child.name || '', rawQuery);
      if (childMatch.matched) {
        categorySuggestions.push({
          type: 'category',
          id: `cat:${child.id}`,
          categoryId: child.id,
          parentId: group.id,
          text: child.name,
          value: child.name,
          parentName: group.name,
          count: Number(child.product_count || 0),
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

  for (const rawRow of items || []) {
    const row = normalizeSuggestCandidate(rawRow);
    if (!row) continue;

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
      shouldMatchCode &&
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
      productMatches.push({
        type: 'product',
        id: row.id,
        text: row.name,
        brand: row.brand,
        series: row.series,
        category: row.category,
        spu: row.spu,
        sku: matchedCode || row.spu || '',
        matchedCode,
        status: row.status,
        price: row.price,
        currency: row.currency,
        primaryImage: row.primaryImage,
        availableQuantity: row.availableQuantity,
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
      (b.status === 'active' ? 1 : 0) - (a.status === 'active' ? 1 : 0) ||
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
 * 基于管理端轻量快照在内存中完成拼音召回（替代 `ProductRepository._resolvePinyinRecall` 的 4,000 行 D1 扫描）。
 */
export function resolveManagePinyinRecallFromSnapshot(
  snapshot,
  rawSearch,
  { status = 'active' } = {}
) {
  const cleaned = sanitizePinyinInput(rawSearch);
  if (!cleaned || !isPinyinCandidateQuery(cleaned) || !Array.isArray(snapshot?.items)) {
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
  for (const row of snapshot.items) {
    if (!row?.id) continue;
    if (status === 'active' && row.status !== 'active') continue;
    if (status === 'archived' && row.status !== 'archived') continue;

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

export class ManageProductSuggestSnapshotService {
  /**
   * 获取当前代际的管理端商品联想轻量目录快照。
   * 支持透传 `{ env, executionCtx }`、Hono `c` 或 Cloudflare Pages `context`，
   * 非关键 KV 回填经双层兜底 `safeWaitUntil` 异步落盘。
   */
  async getSnapshot(contextOrEnv) {
    const { env, executionCtx } = normalizeCacheRuntime(contextOrEnv);
    if (!env?.KV || !env?.DB || typeof env.DB.prepare !== 'function') {
      return null;
    }

    return snapshotCache.get({
      env,
      executionCtx,
      build: async ({ generation }) => this._buildSnapshotFromDb(env.DB, generation),
    });
  }

  async _buildSnapshotFromDb(db, generation) {
    const [productsRes, upstreamRes] = await Promise.all([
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
             COALESCE(pp.total_available, COALESCE(pp.total_stock, 0)) AS available_quantity,
             CASE WHEN COALESCE(pp.active_variant_count, 0) > 0 THEN 'active' ELSE 'archived' END AS status
           FROM products p
           LEFT JOIN product_projection pp ON pp.product_id = p.id
           ORDER BY
             CASE WHEN p.images IS NOT NULL AND p.images != '[]' AND p.images != '' THEN 0 ELSE 1 END ASC,
             p.updated_at DESC
           LIMIT ${SNAPSHOT_PRODUCT_LIMIT + 1}`
        )
        .all(),
      db
        .prepare(
          `SELECT product_id, system_code, supplier_code, system_code_norm, supplier_code_norm
           FROM variant_upstream_codes
           LIMIT ${SNAPSHOT_UPSTREAM_CODE_LIMIT + 1}`
        )
        .all()
        .catch((err) => {
          if (isMissingTableError(err)) return { results: [] };
          throw err;
        }),
    ]);

    const productRows = productsRes?.results || [];
    if (productRows.length > SNAPSHOT_PRODUCT_LIMIT) {
      // 超过快照容量上限时返回 null，交由调用方回退 D1 查询避免静默截断
      return null;
    }

    const items = [];
    const brandSet = new Set();
    for (const row of productRows) {
      const normalized = normalizeSuggestCandidate(row);
      if (!normalized) continue;
      items.push(normalized);
      if (normalized.brand) {
        brandSet.add(normalized.brand);
      }
    }

    const brands = [...brandSet].sort(compareCaseInsensitiveAscii);

    const rawUpstreamRows = upstreamRes?.results || [];
    const upstreamCodesComplete = rawUpstreamRows.length <= SNAPSHOT_UPSTREAM_CODE_LIMIT;
    const upstreamCodes = upstreamCodesComplete
      ? rawUpstreamRows
          .filter((row) => row?.product_id && (row.system_code_norm || row.supplier_code_norm))
          .map((row) => ({
            pid: row.product_id,
            sys: row.system_code || '',
            sup: row.supplier_code || '',
            sysNorm: String(row.system_code_norm || '').toUpperCase(),
            supNorm: String(row.supplier_code_norm || '').toUpperCase(),
          }))
      : [];

    return {
      generation,
      builtAt: Date.now(),
      items,
      brands,
      upstreamCodes,
      upstreamCodesComplete,
    };
  }

  buildDiscoveryFromSnapshot(snapshot, categoryTree = []) {
    return buildManageDiscoveryPayload({
      categoryTree,
      brands: snapshot?.brands || [],
      featuredProducts: (snapshot?.items || []).slice(0, 12),
    });
  }

  resolveUpstreamMatches(snapshot, normCodeToken) {
    return resolveUpstreamMatchesFromSnapshot(snapshot, normCodeToken);
  }

  buildSuggestionsFromSnapshot(
    snapshot,
    { categoryTree = [], rawQuery = '', cleanedQuery = '', limit = 10, upstreamMatchByProduct } = {}
  ) {
    return buildManageSuggestionsFromItems({
      items: snapshot?.items || [],
      categoryTree,
      rawQuery,
      cleanedQuery,
      limit,
      upstreamMatchByProduct,
    });
  }

  resolvePinyinRecallFromSnapshot(snapshot, rawSearch, options = {}) {
    return resolveManagePinyinRecallFromSnapshot(snapshot, rawSearch, options);
  }
}
