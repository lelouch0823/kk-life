/**
 * 销售端目录快照纯逻辑查询引擎 (前后端共享，零运行时耦合)
 * ============================================================
 *
 * 供后端 `SalesCatalogSnapshotService` 与前端 `useSalesCatalogCache` 共同消费，
 * 保证服务端 KV 快照计算与客户端 IndexedDB 本地联想/筛选预览 100% 口径一致。
 */

import {
  expandStaticCategoryTokens,
  isNonSellableBoutiqueCategory,
  matchSellableCategoriesByKeyword,
  SELLABLE_CATEGORY_TREE,
} from './category-taxonomy.js';
import {
  isPinyinCandidateQuery,
  sanitizePinyinInput,
} from './pinyin-query-utils.js';
import { matchTextWithPinyin } from './pinyin-match.js';
import { normalizeLookupToken } from './upstream-code-normalizer.js';

export function compareCaseInsensitive(a, b) {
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

export function filterItemsByStockState(items = [], stockState = 'in_stock') {
  const normalized = String(stockState || '').trim().toLowerCase();
  if (normalized === 'all') {
    return items;
  }
  if (normalized === 'out_of_stock') {
    return items.filter((item) => Number(item.available || 0) <= 0);
  }
  if (normalized === 'low_stock') {
    return items.filter((item) => {
      if (typeof item.isLowStock === 'boolean') {
        return item.isLowStock;
      }
      const avail = Number(item.available || 0);
      const threshold = Number(item.alertThreshold ?? 10);
      return avail > 0 && avail <= threshold;
    });
  }
  return items.filter((item) => Number(item.available || 0) > 0);
}

export function buildCategoryGroupsFromItems(matchedItems = [], snapshotCategories = []) {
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

/**
 * 基于快照内存计算默认状态下的筛选分面（品牌、品类、系列、6 大一级分类树及款数）。
 */
export function buildFacetsFromSnapshot(snapshot, { stockState = 'in_stock' } = {}) {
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
 * 基于快照内存计算拼音/中拼混合检索词的召回 ID 与品类列表。
 */
export function resolvePinyinRecallFromSnapshot(snapshot, rawSearch) {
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

/**
 * 基于快照执行全维度商品筛选、搜索匹配、联动分面聚合、排序与分页。
 */
export function queryCatalogFromSnapshot(snapshot, options = {}) {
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

  let baseItems = filterItemsByStockState(snapshotItems, stockState);
  if (
    (minPrice !== undefined && minPrice !== null && String(minPrice).trim() !== '') ||
    (maxPrice !== undefined && maxPrice !== null && String(maxPrice).trim() !== '')
  ) {
    baseItems = baseItems.filter((item) => matchesPriceRange(item, minPrice, maxPrice));
  }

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
        ? resolvePinyinRecallFromSnapshot(snapshot, trimmedSearch)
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
 * 基于快照构建 `/suggest` 空输入发现态（热门词池、在售大类、精选带图单品）。
 */
export function buildDiscoveryFromSnapshot(snapshot) {
  const facets = buildFacetsFromSnapshot(snapshot, { stockState: 'all' });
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
export function buildSuggestionsFromSnapshot(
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
  const lowerRaw = String(rawQuery || '').toLowerCase();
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
