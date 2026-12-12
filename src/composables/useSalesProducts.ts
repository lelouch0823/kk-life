import { ref } from 'vue';
import { useRequestAdapters } from '@/composables/useRequestAdapters';
import type { PaginationMeta } from '@/composables/useResource';
import { API } from '@/utils/constants';
import { classifyError, extractErrorMessage } from '@/utils/api-helpers';
import { isAppError } from '@/utils/app-error';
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

export interface SalesVariantStoreStockEntry {
  storeId: string;
  storeName: string;
  storeCode?: string;
  inStock: boolean;
  onHand?: number;
}

export interface SalesVariantStoreInventory {
  visibilityMode: 'off' | 'availability_only' | 'exact_quantity';
  ownStores: SalesVariantStoreStockEntry[];
  peerStores: SalesVariantStoreStockEntry[];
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
  visualMatch?: SalesVisualMatchMeta | null;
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

export interface SalesVisualMatchMeta {
  similarity: number;
  tier: 'high' | 'medium' | 'reference';
  matchedFileId?: string | null;
}

export interface SalesVisualSearchStatus {
  enabled: boolean;
  available: boolean;
  reason?: string;
  indexedImageCount: number;
  quotaRemainingRatio: number;
  retryAfterSeconds?: number;
}

export interface SalesVisualSearchMeta {
  cacheHit: boolean;
  edgeCacheHit: boolean;
  snapshotId: string;
  indexedImages: number;
  totalMatched: number;
  latencyMs: number;
}

export interface SalesVisualSearchResult {
  ok: boolean;
  items: SalesProduct[];
  meta: SalesVisualSearchMeta | null;
  error: string | null;
  errorCode: string | null;
  retryAfterSeconds?: number;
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
  const visualLoading = ref<boolean>(false);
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
  let visualRequestId = 0;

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
    {
      includeOutOfStock = false,
      storeId = null,
    }: { includeOutOfStock?: boolean; storeId?: string | null } = {}
  ): Promise<SalesProduct | null> => {
    if (!productId) return null;
    error.value = null;
    errorCode.value = null;
    try {
      const query = new URLSearchParams();
      if (includeOutOfStock) query.set('includeOutOfStock', '1');
      if (storeId) query.set('storeId', storeId);
      const qs = query.toString();
      const suffix = qs ? `?${qs}` : '';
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

  /**
   * 探测销售端以图搜图开关与当日零超额配额状态（异常静默降级为关闭，不阻塞目录与文本搜索）
   */
  const fetchSalesVisualSearchStatus = async (): Promise<SalesVisualSearchStatus> => {
    try {
      const res = await requestSales(API.SALES_PRODUCT_VISUAL_SEARCH_STATUS).then((r) => r.json());
      if (res?.success && res?.data && typeof res.data === 'object') {
        const data = res.data as Record<string, unknown>;
        return {
          enabled: Boolean(data.enabled),
          available: Boolean(data.available),
          ...(typeof data.reason === 'string' && data.reason ? { reason: data.reason } : {}),
          indexedImageCount: Number(data.indexedImageCount || 0),
          quotaRemainingRatio: Number(data.quotaRemainingRatio || 0),
          ...(Number.isFinite(Number(data.retryAfterSeconds))
            ? { retryAfterSeconds: Number(data.retryAfterSeconds) }
            : {}),
        };
      }
      return {
        enabled: false,
        available: false,
        reason: 'VISUAL_SEARCH_DISABLED',
        indexedImageCount: 0,
        quotaRemainingRatio: 0,
      };
    } catch {
      return {
        enabled: false,
        available: false,
        reason: 'UNAVAILABLE',
        indexedImageCount: 0,
        quotaRemainingRatio: 0,
      };
    }
  };

  /**
   * 销售端拍照 / 以图搜图（支持二次筛选联动，同图自动命中服务端 KV 向量缓存 0 AI 消耗）
   */
  const searchSalesProductsByImage = async (
    imageBlob: Blob,
    params: SalesProductQuery = {}
  ): Promise<SalesVisualSearchResult> => {
    const requestId = ++visualRequestId;
    visualLoading.value = true;

    const {
      brands = [],
      categories = [],
      series = [],
      stockState = 'all',
      minPrice = null,
      maxPrice = null,
      limit = 24,
    } = params;

    try {
      const formData = new FormData();
      const mime = imageBlob.type || 'image/webp';
      const ext = mime.includes('png') ? 'png' : mime.includes('jpeg') ? 'jpg' : 'webp';
      formData.append('image', imageBlob, `visual-query.${ext}`);
      formData.append('stockState', stockState || 'all');
      if (brands.length > 0) formData.append('brand', brands.join(','));
      if (categories.length > 0) formData.append('category', categories.join(','));
      if (series.length > 0) formData.append('series', series.join(','));
      if (minPrice !== null && minPrice !== undefined && Number.isFinite(Number(minPrice))) {
        formData.append('minPrice', String(minPrice));
      }
      if (maxPrice !== null && maxPrice !== undefined && Number.isFinite(Number(maxPrice))) {
        formData.append('maxPrice', String(maxPrice));
      }
      if (limit) formData.append('limit', String(limit));

      const res = await requestSales(API.SALES_PRODUCT_VISUAL_SEARCH, {
        method: 'POST',
        body: formData,
      }).then((r) => r.json());

      if (requestId !== visualRequestId) {
        return {
          ok: false,
          items: [],
          meta: null,
          error: null,
          errorCode: null,
          stale: true,
        };
      }

      if (res?.success) {
        const items = Array.isArray(res.data) ? (res.data as SalesProduct[]) : [];
        const rawMeta = res.meta && typeof res.meta === 'object' ? res.meta : null;
        const parsedMeta: SalesVisualSearchMeta | null = rawMeta
          ? {
              cacheHit: Boolean(rawMeta.cacheHit),
              edgeCacheHit: Boolean(rawMeta.edgeCacheHit),
              snapshotId: String(rawMeta.snapshotId || ''),
              indexedImages: Number(rawMeta.indexedImages || 0),
              totalMatched: Number(rawMeta.totalMatched ?? items.length),
              latencyMs: Number(rawMeta.latencyMs || 0),
            }
          : null;
        return {
          ok: true,
          items,
          meta: parsedMeta,
          error: null,
          errorCode: null,
        };
      }

      return {
        ok: false,
        items: [],
        meta: null,
        error: String(res?.error || res?.message || 'Visual search failed'),
        errorCode: typeof res?.code === 'string' ? res.code : null,
        ...(Number.isFinite(Number(res?.retryAfterSeconds))
          ? { retryAfterSeconds: Number(res.retryAfterSeconds) }
          : {}),
      };
    } catch (e: unknown) {
      if (requestId !== visualRequestId) {
        return {
          ok: false,
          items: [],
          meta: null,
          error: null,
          errorCode: null,
          stale: true,
        };
      }

      let code: string | null = null;
      let retryAfterSeconds: number | undefined;
      if (isAppError(e)) {
        const data = e.data || {};
        if (typeof data.code === 'string' && data.code) {
          code = data.code;
        } else if (typeof e.code === 'string' && e.code) {
          code = e.code;
        } else if (
          data.error &&
          typeof data.error === 'object' &&
          typeof (data.error as Record<string, unknown>).code === 'string'
        ) {
          code = String((data.error as Record<string, unknown>).code);
        }
        const parsedRetry = Number(data.retryAfterSeconds);
        if (Number.isFinite(parsedRetry) && parsedRetry > 0) {
          retryAfterSeconds = parsedRetry;
        }
      }

      return {
        ok: false,
        items: [],
        meta: null,
        error: extractErrorMessage(e, 'Visual search failed'),
        errorCode: code || classifyError(e),
        ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
      };
    } finally {
      if (requestId === visualRequestId) {
        visualLoading.value = false;
      }
    }
  };

  return {
    products,
    loading,
    loadingMore,
    visualLoading,
    error,
    errorCode,
    meta,
    filterOptions,
    loadSalesProducts,
    previewSalesFilterFacets,
    fetchSalesSearchSuggestions,
    fetchSalesVisualSearchStatus,
    searchSalesProductsByImage,
    retryLoadSalesProducts,
    loadSalesProduct,
  };
}
