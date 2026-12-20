import type { LocationQuery } from 'vue-router';
import { isNonSellableBoutiqueCategory } from '../../shared/utils/category-taxonomy.js';
import { matchTextWithPinyinReactive } from '@/composables/usePinyinMatcher';
import type {
  SalesCategoryGroupItem,
  SalesProductFiltersMeta,
} from '@/composables/useSalesProducts';

export interface SalesFilterState {
  stockState: string;
  brands: string[];
  categories: string[];
  series: string[];
  sortBy: string;
  sortOrder?: string;
  minPrice?: number | null;
  maxPrice?: number | null;
}

export interface SearchFilterIntentSuggestion {
  id: string;
  kind: 'category' | 'brand';
  label: string;
  value: string;
  parentName?: string;
  count?: number;
}

const VALID_STOCK_STATES = new Set(['all', 'in_stock', 'low_stock', 'out_of_stock']);
const VALID_SORT_BY = new Set(['', 'stock', 'updatedAt', 'name', 'price']);
const VALID_SORT_ORDER = new Set(['asc', 'desc']);

function parseOptionalPriceParam(raw: unknown): number | null {
  const first = Array.isArray(raw) ? raw[0] : raw;
  if (first === undefined || first === null) return null;
  const trimmed = String(first).trim();
  if (!trimmed) return null;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0) return null;
  return num;
}

function normalizeMultiParam(raw: unknown): string[] {
  const parts: string[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string') {
        parts.push(...item.split(','));
      }
    }
  } else if (typeof raw === 'string') {
    parts.push(...raw.split(','));
  }
  return [...new Set(parts.map((item) => item.trim()).filter(Boolean))].slice(0, 20);
}

/**
 * 从 Vue Router query 解析完整的销售端搜索 + 多维筛选态
 */
export function parseSalesFilterRouteQuery(query: LocationQuery | Record<string, unknown> = {}): {
  keyword: string;
  filters: SalesFilterState;
} {
  const rawQ = Array.isArray(query.q) ? query.q[0] : query.q;
  const keyword = typeof rawQ === 'string' ? rawQ : '';

  const rawStock = Array.isArray(query.stockState) ? query.stockState[0] : query.stockState;
  const stockCandidate = typeof rawStock === 'string' ? rawStock.trim() : 'all';
  const stockState = VALID_STOCK_STATES.has(stockCandidate) ? stockCandidate : 'all';

  const rawSort = Array.isArray(query.sortBy) ? query.sortBy[0] : query.sortBy;
  const sortCandidate = typeof rawSort === 'string' ? rawSort.trim() : '';
  const sortBy = VALID_SORT_BY.has(sortCandidate) ? sortCandidate : '';

  const rawOrder = Array.isArray(query.sortOrder) ? query.sortOrder[0] : query.sortOrder;
  const orderCandidate = typeof rawOrder === 'string' ? rawOrder.trim().toLowerCase() : '';
  const sortOrder = sortBy && VALID_SORT_ORDER.has(orderCandidate) ? orderCandidate : '';

  let minPrice = parseOptionalPriceParam(query.minPrice);
  let maxPrice = parseOptionalPriceParam(query.maxPrice);
  if (minPrice !== null && maxPrice !== null && minPrice > maxPrice) {
    [minPrice, maxPrice] = [maxPrice, minPrice];
  }

  return {
    keyword,
    filters: {
      stockState,
      brands: normalizeMultiParam(query.brand ?? query.brands),
      categories: normalizeMultiParam(query.category ?? query.categories),
      series: normalizeMultiParam(query.series),
      sortBy,
      sortOrder,
      minPrice,
      maxPrice,
    },
  };
}

/**
 * 将关键词与多维筛选态序列化为干净的路由 query（空值/默认值不写入 URL）
 */
export function buildSalesFilterRouteQuery(
  keyword: string,
  filters: Partial<SalesFilterState> = {}
): Record<string, string> {
  const nextQuery: Record<string, string> = {};
  const trimmed = String(keyword || '').trim();
  if (trimmed) nextQuery.q = trimmed;

  const stockState = String(filters.stockState || 'all').trim();
  if (stockState && stockState !== 'all' && VALID_STOCK_STATES.has(stockState)) {
    nextQuery.stockState = stockState;
  }

  const categories = normalizeMultiParam(filters.categories);
  if (categories.length > 0) nextQuery.category = categories.join(',');

  const brands = normalizeMultiParam(filters.brands);
  if (brands.length > 0) nextQuery.brand = brands.join(',');

  const series = normalizeMultiParam(filters.series);
  if (series.length > 0) nextQuery.series = series.join(',');

  const sortBy = String(filters.sortBy || '').trim();
  if (sortBy && VALID_SORT_BY.has(sortBy)) {
    nextQuery.sortBy = sortBy;
    const sortOrder = String(filters.sortOrder || '').trim().toLowerCase();
    if (sortOrder && VALID_SORT_ORDER.has(sortOrder)) {
      nextQuery.sortOrder = sortOrder;
    }
  }

  let minPrice = parseOptionalPriceParam(filters.minPrice);
  let maxPrice = parseOptionalPriceParam(filters.maxPrice);
  if (minPrice !== null && maxPrice !== null && minPrice > maxPrice) {
    [minPrice, maxPrice] = [maxPrice, minPrice];
  }
  if (minPrice !== null) nextQuery.minPrice = String(minPrice);
  if (maxPrice !== null) nextQuery.maxPrice = String(maxPrice);

  return nextQuery;
}

export function areSalesRouteQueriesEqual(
  a: Record<string, string>,
  b: LocationQuery | Record<string, unknown>
): boolean {
  const normalizedB = buildSalesFilterRouteQuery(
    String(Array.isArray(b.q) ? b.q[0] || '' : b.q || ''),
    parseSalesFilterRouteQuery(b).filters
  );
  const keysA = Object.keys(a);
  const keysB = Object.keys(normalizedB);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((key) => a[key] === normalizedB[key]);
}

/**
 * 根据当前选中的品类列表解析唯一命中的一级大类（用于展开该大类的二级细类快捷胶囊条）
 */
export function resolveActiveMajorCategoryGroup(
  selectedCategories: string[],
  categoryGroups: SalesCategoryGroupItem[] = []
): SalesCategoryGroupItem | null {
  if (!Array.isArray(selectedCategories) || selectedCategories.length === 0) return null;
  if (!Array.isArray(categoryGroups) || categoryGroups.length === 0) return null;

  const matchedGroups = new Set<SalesCategoryGroupItem>();
  for (const selected of selectedCategories) {
    for (const group of categoryGroups) {
      if (group.name === selected) {
        matchedGroups.add(group);
        break;
      }
      if (Array.isArray(group.children) && group.children.some((c) => c.name === selected)) {
        matchedGroups.add(group);
        break;
      }
    }
  }

  // 当所有选中项都归属于同一个一级大类（且该大类下有细类可进一步精筛）时展开子条
  if (matchedGroups.size === 1) {
    const [only] = [...matchedGroups];
    if (Array.isArray(only.children) && only.children.length > 0) {
      return only;
    }
  }
  return null;
}

/**
 * 在一级大类与二级细类之间切换时的互斥归并逻辑（与抽屉内规则完全一致）：
 * - 点「全部本类」：选中该大类并清理其下已单选的子细类；若已选中则取消
 * - 点具体二级细类：解除父大类整选并切换该细类
 */
export function toggleMajorCategorySelection(
  current: string[],
  group: SalesCategoryGroupItem
): string[] {
  if (!group?.name) return [...current];
  const next = [...current];
  const childNames = new Set((group.children || []).map((c) => c?.name).filter(Boolean));
  const majorIdx = next.indexOf(group.name);
  if (majorIdx >= 0) {
    next.splice(majorIdx, 1);
    return next;
  }
  const filtered = next.filter((item) => !childNames.has(item));
  filtered.push(group.name);
  return filtered;
}

export function toggleMinorCategorySelection(
  current: string[],
  group: SalesCategoryGroupItem,
  childName: string
): string[] {
  if (!childName) return [...current];
  const next = current.filter((item) => item !== group?.name);
  const idx = next.indexOf(childName);
  if (idx >= 0) {
    next.splice(idx, 1);
  } else {
    next.push(childName);
  }
  return next;
}

/**
 * 过滤掉专柜非卖品/试用装与本地演示分组，确保前端兜底隔离与后端权威树一致
 */
export function filterSellableCategoryGroups(
  groups: SalesCategoryGroupItem[] = []
): SalesCategoryGroupItem[] {
  if (!Array.isArray(groups)) return [];
  return groups
    .filter(
      (group) =>
        Boolean(group?.name) &&
        !isNonSellableBoutiqueCategory(group.id) &&
        !isNonSellableBoutiqueCategory(group.name)
    )
    .map((group) => ({
      ...group,
      children: Array.isArray(group.children)
        ? group.children.filter(
            (child) =>
              Boolean(child?.name) &&
              !isNonSellableBoutiqueCategory(child.id) &&
              !isNonSellableBoutiqueCategory(child.name)
          )
        : [],
    }));
}

/**
 * 提取不在 categoryGroups 分组树中的在售自定义/遗留扁平品类，避免混合数据场景下漏显
 */
export function getUnmappedFlatCategories(
  flatCategories: string[] = [],
  categoryGroups: SalesCategoryGroupItem[] = []
): string[] {
  if (!Array.isArray(flatCategories) || flatCategories.length === 0) return [];
  const covered = new Set<string>();
  for (const group of categoryGroups || []) {
    if (group?.name) covered.add(group.name);
    for (const child of group?.children || []) {
      if (child?.name) covered.add(child.name);
    }
  }
  return flatCategories.filter(
    (cat) => Boolean(cat) && !covered.has(cat) && !isNonSellableBoutiqueCategory(cat)
  );
}

/**
 * 搜索框点击「筛选品类」直达意图胶囊时的层级去重选中：
 * - 命中一级大类：加入大类并自动收敛其下已单选子细类（避免父子重复并存）
 * - 命中二级细类：自动解除所属一级大类整选并精确加入该二级细类（避免大类覆盖细类导致筛选失效）
 */
export function applyCategoryIntentSelection(
  current: string[],
  value: string,
  categoryGroups: SalesCategoryGroupItem[] = []
): string[] {
  const target = String(value || '').trim();
  if (!target) return [...current];

  for (const group of categoryGroups || []) {
    if (group.name === target) {
      const childNames = new Set((group.children || []).map((c) => c?.name).filter(Boolean));
      const cleaned = current.filter((item) => item !== target && !childNames.has(item));
      return [...cleaned, target];
    }
    if (Array.isArray(group.children) && group.children.some((c) => c?.name === target)) {
      const cleaned = current.filter((item) => item !== group.name && item !== target);
      return [...cleaned, target];
    }
  }

  return current.includes(target) ? [...current] : [...current, target];
}

/**
 * 搜索框输入关键词时即时匹配结构化品类/品牌直达意图（最多 4 项，优先细类精确命中 -> 大类 -> 品牌）
 */
export function buildSearchFilterIntentSuggestions(
  rawKeyword: string,
  options: Partial<SalesProductFiltersMeta> = {},
  activeFilters: Partial<SalesFilterState> = {}
): SearchFilterIntentSuggestion[] {
  const q = String(rawKeyword || '').trim().toLowerCase();
  if (q.length < 1) return [];

  const activeCatSet = new Set(activeFilters.categories || []);
  const activeBrandSet = new Set(activeFilters.brands || []);
  const results: SearchFilterIntentSuggestion[] = [];
  const seen = new Set<string>();

  const pushUnique = (item: SearchFilterIntentSuggestion) => {
    if (results.length >= 4 || seen.has(item.id)) return;
    seen.add(item.id);
    results.push(item);
  };

  const groups = filterSellableCategoryGroups(
    Array.isArray(options.categoryGroups) ? options.categoryGroups : []
  );
  // 1. 先匹配二级细类（最精准，支持中文与拼音如「汤盘」「tp」「蜡烛」「lz」）
  for (const group of groups) {
    for (const child of group.children || []) {
      if (!child?.name || activeCatSet.has(child.name)) continue;
      if (matchTextWithPinyinReactive(child.name, rawKeyword).matched) {
        pushUnique({
          id: `cat:${child.name}`,
          kind: 'category',
          label: child.name,
          value: child.name,
          parentName: group.name,
          ...(typeof child.count === 'number' ? { count: child.count } : {}),
        });
      }
    }
  }

  // 2. 再匹配一级大类（如搜「餐瓷」「cc」「香氛」「xf」）
  for (const group of groups) {
    if (!group?.name || activeCatSet.has(group.name)) continue;
    if (matchTextWithPinyinReactive(group.name, rawKeyword).matched) {
      pushUnique({
        id: `cat:${group.name}`,
        kind: 'category',
        label: group.name,
        value: group.name,
        ...(typeof group.count === 'number' ? { count: group.count } : {}),
      });
    }
  }

  // 3. 匹配扁平或未归入分组树的在售自定义品类
  const flatCandidates =
    groups.length === 0
      ? (options.categories || []).filter((cat) => !isNonSellableBoutiqueCategory(cat))
      : getUnmappedFlatCategories(options.categories || [], groups);
  for (const cat of flatCandidates) {
    if (!cat || activeCatSet.has(cat)) continue;
    if (matchTextWithPinyinReactive(cat, rawKeyword).matched) {
      pushUnique({
        id: `cat:${cat}`,
        kind: 'category',
        label: cat,
        value: cat,
      });
    }
  }

  // 4. 匹配品牌（如搜「Astier」「Trudon」）
  for (const brand of options.brands || []) {
    if (!brand || activeBrandSet.has(brand)) continue;
    if (matchTextWithPinyinReactive(brand, rawKeyword).matched) {
      pushUnique({
        id: `brand:${brand}`,
        kind: 'brand',
        label: brand,
        value: brand,
      });
    }
  }

  return results;
}
