/**
 * 销售端商品检索 URL-First 单向查询同步 Composable
 *
 * - 将 Vue Router `route.query` 作为搜索词与多维筛选的单一事实源；
 * - 每次响应 URL 变更（包括浏览器后退、Keep-Alive 重入或外部带参跳入）均全量解析并覆写全部维度，
 *   缺失参数显式归回默认值，彻底根治旧筛选条件残留与双写死循环；
 * - 仅在处于激活路由（`route.name === routeName`）时消费 query 变更，跳往商品详情页时绝不清空搜索态。
 *
 * @module composables/sales/useSalesCatalogQuery
 */
import { computed, ref, watch } from 'vue';
import type { LocationQuery, RouteLocationNormalizedLoaded, Router } from 'vue-router';
import {
  areSalesRouteQueriesEqual,
  buildSalesFilterRouteQuery,
  parseSalesFilterRouteQuery,
  type SalesFilterState,
} from '@/utils/sales-filter-query';

export function createDefaultSalesFilters(): SalesFilterState {
  return {
    stockState: 'all',
    brands: [],
    categories: [],
    series: [],
    sortBy: '',
    sortOrder: '',
    minPrice: null,
    maxPrice: null,
  };
}

export interface UseSalesCatalogQueryOptions {
  route: RouteLocationNormalizedLoaded;
  router: Router;
  routeName?: string;
  /** 可选 Keep-Alive 激活态判断函数，失活时绝不消费外部路由变动 */
  isActive?: () => boolean;
  /** 当外部 URL query 驱动状态发生真实变化时的回调（如浏览器后退或从目录跳转） */
  onExternalQueryChange?: (snapshot: { keyword: string; filters: SalesFilterState }) => void;
}

export function useSalesCatalogQuery(options: UseSalesCatalogQueryOptions) {
  const { route, router, routeName = 'SalesSearch', isActive, onExternalQueryChange } = options;

  const initialParsed = parseSalesFilterRouteQuery(route.query);
  const keyword = ref<string>(initialParsed.keyword);
  const filters = ref<SalesFilterState>({
    ...createDefaultSalesFilters(),
    ...initialParsed.filters,
  });

  // 标记本端刚提交的 URL 序列化快照，防止 router.replace 回调触发二次外部重载
  let lastCommittedSerialized = JSON.stringify(
    buildSalesFilterRouteQuery(keyword.value, filters.value)
  );

  const isRouteActive = computed<boolean>(() => {
    if (typeof isActive === 'function' && !isActive()) return false;
    if (!routeName) return true;
    if (route.name) return route.name === routeName;
    if (route.path) return route.path.replace(/\/+$/, '') === '/sales/search';
    return true;
  });

  const activeFilterCount = computed<number>(() => {
    let count = 0;
    if (filters.value.stockState && filters.value.stockState !== 'all') count += 1;
    count += filters.value.brands.length;
    count += filters.value.categories.length;
    count += filters.value.series.length;
    if (filters.value.sortBy) count += 1;
    if (
      (filters.value.minPrice !== null && filters.value.minPrice !== undefined) ||
      (filters.value.maxPrice !== null && filters.value.maxPrice !== undefined)
    ) {
      count += 1;
    }
    return count;
  });

  const hasActiveCriteria = computed<boolean>(
    () => Boolean(keyword.value.trim()) || activeFilterCount.value > 0
  );

  /**
   * 强制从给定 route.query 全量派生态（缺失维度回归默认值，绝不做增量局部合并）
   */
  const hydrateFromQuery = (rawQuery: LocationQuery | Record<string, unknown>): boolean => {
    const parsed = parseSalesFilterRouteQuery(rawQuery);
    const nextNormalizedQuery = buildSalesFilterRouteQuery(parsed.keyword, parsed.filters);
    const nextSerialized = JSON.stringify(nextNormalizedQuery);
    const currentNormalized = buildSalesFilterRouteQuery(keyword.value, filters.value);
    const changed = JSON.stringify(currentNormalized) !== nextSerialized;

    keyword.value = parsed.keyword;
    filters.value = {
      ...createDefaultSalesFilters(),
      ...parsed.filters,
    };
    lastCommittedSerialized = nextSerialized;
    return changed;
  };

  /**
   * 将当前（或传入的）检索态同步写入 URL Query（单向提交，同值幂等跳过）
   */
  const commitToUrl = (
    nextKeyword: string = keyword.value,
    nextFilters: SalesFilterState = filters.value,
    extraParams?: Record<string, string | undefined>,
    commitOptions?: { preserveKeywordRef?: boolean }
  ): void => {
    if (!commitOptions?.preserveKeywordRef) {
      keyword.value = nextKeyword;
    }
    filters.value = {
      ...createDefaultSalesFilters(),
      ...nextFilters,
    };

    const canonical = buildSalesFilterRouteQuery(nextKeyword, filters.value);
    const mergedQuery: Record<string, string> = { ...canonical };
    if (extraParams) {
      for (const [k, v] of Object.entries(extraParams)) {
        if (v) mergedQuery[k] = v;
      }
    }

    lastCommittedSerialized = JSON.stringify(canonical);

    if (typeof router?.replace !== 'function') return;

    const hasTransientRouteParams = Boolean(route.query?.focus || route.query?.visual);
    const sameBrowse =
      String(mergedQuery.browse || '') === String(route.query?.browse || '');
    if (
      !hasTransientRouteParams &&
      sameBrowse &&
      areSalesRouteQueriesEqual(canonical, route.query || {})
    ) {
      return;
    }

    Promise.resolve(
      router.replace({
        name: routeName,
        query: mergedQuery,
      })
    ).catch(() => {});
  };

  /**
   * 重置所有筛选与关键词并同步清空 URL
   */
  const resetAll = (optionsArg: { keepKeyword?: boolean } = {}): void => {
    const nextKeyword = optionsArg.keepKeyword ? keyword.value : '';
    commitToUrl(nextKeyword, createDefaultSalesFilters());
  };

  watch(
    () => JSON.stringify(route.query || {}),
    () => {
      if (!isRouteActive.value) return;
      const nextQuery = route.query || {};
      const parsed = parseSalesFilterRouteQuery(nextQuery);
      const incomingSerialized = JSON.stringify(
        buildSalesFilterRouteQuery(parsed.keyword, parsed.filters)
      );
      if (incomingSerialized === lastCommittedSerialized) {
        return;
      }
      hydrateFromQuery(nextQuery);
      onExternalQueryChange?.({
        keyword: keyword.value,
        filters: filters.value,
      });
    }
  );

  return {
    keyword,
    filters,
    isRouteActive,
    activeFilterCount,
    hasActiveCriteria,
    hydrateFromQuery,
    commitToUrl,
    resetAll,
  };
}
