import { ref } from 'vue';
import { useRequestAdapters } from '@/composables/useRequestAdapters';
import type { PaginationMeta } from '@/composables/useResource';
import { API } from '@/utils/constants';
import { classifyError, extractErrorMessage } from '@/utils/api-helpers';
import { isNonSellableBoutiqueCategory } from '../../shared/utils/category-taxonomy.js';

/** 销售端脱敏上游查货款号项（绝不含供应商名称与采购价） */
export interface SalesUpstreamCodeItem {
  id: string;
  system_code: string;
  supplier_code: string;
  year?: string | null;
  standard_price?: number | null;
  is_primary?: boolean;
}

export interface SalesMatchedUpstreamCode {
  id: string | null;
  code: string;
  field: 'system_code' | 'supplier_code';
  index: number;
  isFolded: boolean;
}

/** 销售产品接口（白名单字段） */
export interface SalesProduct {
  id: string;
  name: string;
  sku?: string;
  spu?: string;
  brand?: string;
  series?: string;
  category?: string;
  price?: number | null;
  currency?: string;
  description?: string;
  images?: string[];
  primaryImage?: string | null;
  availableQuantity?: number;
  replenishmentQuantity?: number;
  variantCount?: number;
  inStockVariantCount?: number;
  colorSwatches?: string[];
  singleVariant?: {
    id: string;
    sku?: string;
    availableQuantity?: number;
    replenishmentQuantity?: number;
    specLabel?: string;
  } | null;
  upstreamCodeCount?: number;
  primaryUpstreamCode?: SalesUpstreamCodeItem | null;
  matchedUpstreamCode?: SalesMatchedUpstreamCode | null;
  upstream_codes?: SalesUpstreamCodeItem[];
  variants?: Array<Record<string, unknown>>;
  dimensions?: Array<Record<string, unknown>>;
  dimension_map?: Record<string, string>;
  specifications?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface SalesCategoryGroupItem {
  id: string;
  name: string;
  count?: number;
  children?: SalesCategoryGroupItem[];
}

export interface SalesProductFiltersMeta {
  brands: string[];
  categories: string[];
  categoryGroups?: SalesCategoryGroupItem[];
  series: string[];
}

export interface SalesProductQuery {
  search?: string;
  brands?: string[];
  categories?: string[];
  series?: string[];
  stockState?: string;
  sortBy?: string;
  sortOrder?: string;
  minPrice?: number | null;
  maxPrice?: number | null;
  includeFilters?: boolean;
  page?: number;
  limit?: number;
  append?: boolean;
}

export interface SalesSearchSuggestionItem {
  type: 'category' | 'brand' | 'product';
  id: string;
  text: string;
  value?: string;
  parentName?: string;
  brand?: string;
  series?: string;
  category?: string;
  sku?: string;
  matchedCode?: string;
  price?: number | null;
  currency?: string;
  primaryImage?: string | null;
  availableQuantity?: number;
  count?: number;
  matchIndices?: number[];
  matchKind?: string;
}

export interface SalesSearchDiscoveryPayload {
  hotKeywords: Array<{
    text: string;
    kind: 'category' | 'brand' | 'product' | 'keyword';
    id?: string;
    count?: number;
    parentName?: string;
  }>;
  categories: Array<{
    id: string;
    name: string;
    count: number;
    childrenCount: number;
  }>;
  featuredProducts: SalesProduct[];
}

export interface SalesSearchSuggestResult {
  ok: boolean;
  mode: 'discovery' | 'suggest';
  query: string;
  totalMatched: number;
  suggestions: SalesSearchSuggestionItem[];
  discovery?: SalesSearchDiscoveryPayload;
  stale?: boolean;
}

/** 加载结果接口 */
export interface LoadResult {
  ok: boolean;
  items: SalesProduct[];
  meta: PaginationMeta;
  filters?: SalesProductFiltersMeta;
  error: string | null;
  stale?: boolean;
}

export interface SalesFilterPreviewResult {
  ok: boolean;
  total: number | null;
  filters?: SalesProductFiltersMeta;
  stale?: boolean;
}

/** API 响应结构 */
interface SalesProductsApiResponse {
  success: boolean;
  data?: SalesProduct[] | SalesProduct;
  pagination?: PaginationMeta;
  filters?: SalesProductFiltersMeta;
  error?: string;
  message?: string;
  [key: string]: unknown;
}

function normalizeCategoryGroupNodes(rawNodes: unknown): SalesCategoryGroupItem[] {
  if (!Array.isArray(rawNodes)) return [];
  const normalized: SalesCategoryGroupItem[] = [];
  for (const raw of rawNodes) {
    if (!raw || typeof raw !== 'object') continue;
    const record = raw as Record<string, unknown>;
    const name = String(record.name ?? record.label ?? '').trim();
    const id = String(record.id ?? record.value ?? name).trim();
    if (!name || isNonSellableBoutiqueCategory(id) || isNonSellableBoutiqueCategory(name)) continue;
    const rawCount = Number(
      record.total_product_count ?? record.product_count ?? record.count ?? NaN
    );
    const rawChildren = Array.isArray(record.children)
      ? record.children
      : Array.isArray(record.subcategories)
        ? record.subcategories
        : Array.isArray(record.items)
          ? record.items
          : [];
    normalized.push({
      id,
      name,
      ...(Number.isFinite(rawCount) && rawCount > 0 ? { count: rawCount } : {}),
      children: normalizeCategoryGroupNodes(rawChildren),
    });
  }
  return normalized;
}
export function useSalesProducts() {
  const { requestSales } = useRequestAdapters();
  const products = ref<SalesProduct[]>([]);
  const loading = ref<boolean>(false);
  const loadingMore = ref<boolean>(false);
  const error = ref<string | null>(null);
  const errorCode = ref<string | null>(null);
  const meta = ref<PaginationMeta>({ total: 0, page: 1, limit: 12, totalPages: 1 });
  const filterOptions = ref<SalesProductFiltersMeta>({
    brands: [],
    categories: [],
    series: [],
  });
  const lastQuery = ref<SalesProductQuery>({ search: '', page: 1, limit: 12 });
  let listRequestId = 0;
  let previewRequestId = 0;
  let suggestRequestId = 0;

  const loadSalesProducts = async (params: SalesProductQuery = {}): Promise<LoadResult> => {
    const {
      search = '',
      brands = [],
      categories = [],
      series = [],
      stockState = '',
      sortBy = '',
      sortOrder = '',
      minPrice = null,
      maxPrice = null,
      includeFilters = false,
      page = 1,
      limit = 12,
      append = false,
    } = params;

    const requestId = ++listRequestId;
    if (append) {
      loadingMore.value = true;
    } else {
      loading.value = true;
    }
    error.value = null;
    errorCode.value = null;
    lastQuery.value = {
      search,
      brands,
      categories,
      series,
      stockState,
      sortBy,
      sortOrder,
      minPrice,
      maxPrice,
      includeFilters,
      page,
      limit,
      append: false,
    };

    try {
      const query = new URLSearchParams({
        page: String(page || 1),
        limit: String(limit || 12),
      });
      if (String(search || '').trim()) query.set('search', String(search).trim());
      if (brands.length > 0) query.set('brand', brands.join(','));
      if (categories.length > 0) query.set('category', categories.join(','));
      if (series.length > 0) query.set('series', series.join(','));
      if (stockState) query.set('stockState', stockState);
      if (sortBy) query.set('sortBy', sortBy);
      if (sortOrder) query.set('sortOrder', sortOrder);
      if (minPrice !== null && minPrice !== undefined && Number.isFinite(Number(minPrice))) {
        query.set('minPrice', String(minPrice));
      }
      if (maxPrice !== null && maxPrice !== undefined && Number.isFinite(Number(maxPrice))) {
        query.set('maxPrice', String(maxPrice));
      }
      if (includeFilters) query.set('includeFilters', '1');

      const res: SalesProductsApiResponse = await requestSales(
        `${API.SALES_PRODUCTS}?${query.toString()}`
      ).then((r) => r.json());

      if (requestId !== listRequestId) {
        return { ok: false, items: products.value, meta: meta.value, error: null, stale: true };
      }

      if (res.success) {
        const incoming = Array.isArray(res.data) ? res.data : [];
        products.value = append ? [...products.value, ...incoming] : incoming;
        meta.value = res.pagination || {
          total: products.value.length,
          page: Number(page || 1),
          limit: Number(limit || 12),
          totalPages: 1,
        };
        if (res.filters) {
          const rawFilters = res.filters as unknown as Record<string, unknown>;
          const normalizedGroups = normalizeCategoryGroupNodes(
            rawFilters.categoryGroups ?? rawFilters.categoryTree
          );
          filterOptions.value = {
            brands: Array.isArray(res.filters.brands) ? res.filters.brands : [],
            categories: Array.isArray(res.filters.categories) ? res.filters.categories : [],
            ...(normalizedGroups.length > 0 ? { categoryGroups: normalizedGroups } : {}),
            series: Array.isArray(res.filters.series) ? res.filters.series : [],
          };
        }
        return {
          ok: true,
          items: products.value,
          meta: meta.value,
          filters: filterOptions.value,
          error: null,
        };
      }

      error.value = res.error || res.message || 'Load products failed';
      if (!append) products.value = [];
      return {
        ok: false,
        items: products.value,
        meta: { total: 0, page: 1, limit: Number(limit || 12), totalPages: 1 },
        error: error.value,
      };
    } catch (e: unknown) {
      if (requestId !== listRequestId) {
        return { ok: false, items: products.value, meta: meta.value, error: null, stale: true };
      }
      errorCode.value = classifyError(e);
      error.value = extractErrorMessage(e, 'Load products failed');
      if (!append) products.value = [];
      return {
        ok: false,
        items: products.value,
        meta: { total: 0, page: 1, limit: Number(limit || 12), totalPages: 1 },
        error: error.value,
      };
    } finally {
      if (requestId === listRequestId) {
        loading.value = false;
        loadingMore.value = false;
      }
    }
  };

  const retryLoadSalesProducts = async (): Promise<LoadResult> =>
    loadSalesProducts(lastQuery.value);

  /**
   * 轻量实时预览筛选结果总数与联动分面（facetsOnly=1），不干扰主列表状态
   */
  const previewSalesFilterFacets = async (
    params: SalesProductQuery = {}
  ): Promise<SalesFilterPreviewResult> => {
    const requestId = ++previewRequestId;
    const {
      search = '',
      brands = [],
      categories = [],
      series = [],
      stockState = '',
      sortBy = '',
      sortOrder = '',
      minPrice = null,
      maxPrice = null,
    } = params;

    try {
      const query = new URLSearchParams({
        facetsOnly: '1',
        includeFilters: '1',
      });
      if (String(search || '').trim()) query.set('search', String(search).trim());
      if (brands.length > 0) query.set('brand', brands.join(','));
      if (categories.length > 0) query.set('category', categories.join(','));
      if (series.length > 0) query.set('series', series.join(','));
      if (stockState) query.set('stockState', stockState);
      if (sortBy) query.set('sortBy', sortBy);
      if (sortOrder) query.set('sortOrder', sortOrder);
      if (minPrice !== null && minPrice !== undefined && Number.isFinite(Number(minPrice))) {
        query.set('minPrice', String(minPrice));
      }
      if (maxPrice !== null && maxPrice !== undefined && Number.isFinite(Number(maxPrice))) {
        query.set('maxPrice', String(maxPrice));
      }

      const res: SalesProductsApiResponse = await requestSales(
        `${API.SALES_PRODUCTS}?${query.toString()}`
      ).then((r) => r.json());

      if (requestId !== previewRequestId) {
        return { ok: false, total: null, stale: true };
      }

      if (res.success) {
        let parsedFilters: SalesProductFiltersMeta | undefined;
        if (res.filters) {
          const rawFilters = res.filters as unknown as Record<string, unknown>;
          const normalizedGroups = normalizeCategoryGroupNodes(
            rawFilters.categoryGroups ?? rawFilters.categoryTree
          );
          parsedFilters = {
            brands: Array.isArray(res.filters.brands) ? res.filters.brands : [],
            categories: Array.isArray(res.filters.categories) ? res.filters.categories : [],
            ...(normalizedGroups.length > 0 ? { categoryGroups: normalizedGroups } : {}),
            series: Array.isArray(res.filters.series) ? res.filters.series : [],
          };
        }
        return {
          ok: true,
          total: Number(res.pagination?.total ?? 0),
          ...(parsedFilters ? { filters: parsedFilters } : {}),
        };
      }
      return { ok: false, total: null };
    } catch {
      if (requestId !== previewRequestId) {
        return { ok: false, total: null, stale: true };
      }
      return { ok: false, total: null };
    }
  };

  /**
   * 销售端实时搜索联想（含全拼/首字母/IME 未上屏拼音）与发现态热词拉取，内置请求序号防竞态
   */
  const fetchSalesSearchSuggestions = async (
    q: string = '',
    { limit = 10 }: { limit?: number } = {}
  ): Promise<SalesSearchSuggestResult> => {
    const requestId = ++suggestRequestId;
    const trimmed = String(q || '').trim();
    try {
      const query = new URLSearchParams({ limit: String(limit) });
      if (trimmed) query.set('q', trimmed);

      const res = await requestSales(`${API.SALES_PRODUCT_SUGGEST}?${query.toString()}`).then((r) =>
        r.json()
      );

      if (requestId !== suggestRequestId) {
        return {
          ok: false,
          mode: trimmed ? 'suggest' : 'discovery',
          query: trimmed,
          totalMatched: 0,
          suggestions: [],
          stale: true,
        };
      }

      if (res?.success && res?.data) {
        return {
          ok: true,
          mode: res.data.mode === 'suggest' ? 'suggest' : 'discovery',
          query: String(res.data.query || trimmed),
          totalMatched: Number(res.data.totalMatched || 0),
          suggestions: Array.isArray(res.data.suggestions) ? res.data.suggestions : [],
          ...(res.data.discovery ? { discovery: res.data.discovery } : {}),
        };
      }
      return {
        ok: false,
        mode: trimmed ? 'suggest' : 'discovery',
        query: trimmed,
        totalMatched: 0,
        suggestions: [],
      };
    } catch {
      if (requestId !== suggestRequestId) {
        return {
          ok: false,
          mode: trimmed ? 'suggest' : 'discovery',
          query: trimmed,
          totalMatched: 0,
          suggestions: [],
          stale: true,
        };
      }
      return {
        ok: false,
        mode: trimmed ? 'suggest' : 'discovery',
        query: trimmed,
        totalMatched: 0,
        suggestions: [],
      };
    }
  };

  const loadSalesProduct = async (
    productId: string,
    { includeOutOfStock = false }: { includeOutOfStock?: boolean } = {}
  ): Promise<SalesProduct | null> => {
    if (!productId) return null;
    error.value = null;
    errorCode.value = null;
    try {
      const suffix = includeOutOfStock ? '?includeOutOfStock=1' : '';
      const res: SalesProductsApiResponse = await requestSales(
        `${API.SALES_PRODUCT_DETAIL(productId)}${suffix}`
      ).then((r) => r.json());
      if (res.success && res.data && !Array.isArray(res.data)) {
        return res.data as SalesProduct;
      }
      error.value = res.error || res.message || 'Load product failed';
      return null;
    } catch (e: unknown) {
      errorCode.value = classifyError(e);
      error.value = extractErrorMessage(e, 'Load product failed');
      return null;
    }
  };

  return {
    products,
    loading,
    loadingMore,
    error,
    errorCode,
    meta,
    filterOptions,
    loadSalesProducts,
    previewSalesFilterFacets,
    fetchSalesSearchSuggestions,
    retryLoadSalesProducts,
    loadSalesProduct,
  };
}
