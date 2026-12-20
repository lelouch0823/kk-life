import { getCurrentScope, onScopeDispose, ref } from 'vue';
import { useRequestAdapters } from '@/composables/useRequestAdapters';
import { useI18n } from '@/composables/useI18n';
import type { PaginationMeta } from '@/composables/useResource';
import { API } from '@/utils/constants';
import { classifyError, extractErrorMessage } from '@/utils/api-helpers';
import { isAbortError, isAppError } from '@/utils/app-error';
import { useSalesCatalogCache } from '@/composables/sales/useSalesCatalogCache';
import { ensurePinyinForQuery } from '@/composables/usePinyinMatcher';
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
    price?: number | null;
    currency?: string;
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

export interface SalesProductDetailResult {
  ok: boolean;
  product: SalesProduct | null;
  status: number;
  error: string | null;
  stale?: boolean;
  aborted?: boolean;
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

function mergeUniqueProducts(existing: SalesProduct[], incoming: SalesProduct[]): SalesProduct[] {
  if (existing.length === 0) return incoming;
  if (incoming.length === 0) return existing;
  const seen = new Set(existing.map((item) => item.id));
  const merged = [...existing];
  for (const item of incoming) {
    if (!item?.id || seen.has(item.id)) continue;
    seen.add(item.id);
    merged.push(item);
  }
  return merged;
}

function parseSalesFiltersMeta(rawFiltersObj: unknown): SalesProductFiltersMeta | undefined {
  if (!rawFiltersObj || typeof rawFiltersObj !== 'object') return undefined;
  const record = rawFiltersObj as Record<string, unknown>;
  const normalizedGroups = normalizeCategoryGroupNodes(
    record.categoryGroups ?? record.categoryTree
  );
  return {
    brands: Array.isArray(record.brands) ? (record.brands as string[]) : [],
    categories: Array.isArray(record.categories) ? (record.categories as string[]) : [],
    ...(normalizedGroups.length > 0 ? { categoryGroups: normalizedGroups } : {}),
    series: Array.isArray(record.series) ? (record.series as string[]) : [],
  };
}

function getHttpStatus(error: unknown): number {
  if (typeof error === 'object' && error !== null && 'status' in error) {
    return Number((error as { status?: unknown }).status) || 0;
  }
  return 0;
}

export function useSalesProducts() {
  const { requestSales } = useRequestAdapters();
  const { t } = useI18n();
  const { tryLocalSuggestions, tryLocalFilterPreview } = useSalesCatalogCache();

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
  const lastQuery = ref<SalesProductQuery>({ search: '', page: 1, limit: 12, append: false });

  let listRequestId = 0;
  let previewRequestId = 0;
  let suggestRequestId = 0;
  let visualRequestId = 0;
  let detailRequestId = 0;

  let listController: AbortController | null = null;
  let previewController: AbortController | null = null;
  let suggestController: AbortController | null = null;
  let visualController: AbortController | null = null;
  let detailController: AbortController | null = null;

  const replaceController = (
    current: AbortController | null,
    createNew = true
  ): AbortController | null => {
    if (current) {
      current.abort();
    }
    if (!createNew || typeof AbortController === 'undefined') {
      return null;
    }
    return new AbortController();
  };

  const abortAll = (): void => {
    listController = replaceController(listController, false);
    previewController = replaceController(previewController, false);
    suggestController = replaceController(suggestController, false);
    visualController = replaceController(visualController, false);
    detailController = replaceController(detailController, false);
  };

  if (getCurrentScope()) {
    onScopeDispose(abortAll);
  }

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
    const controller = replaceController(listController);
    listController = controller;

    if (append) {
      loadingMore.value = true;
    } else {
      loading.value = true;
    }
    error.value = null;
    errorCode.value = null;

    // 保留完整查询上下文（包括 append），确保翻页失败后点击重试不会误清空已加载列表
    lastQuery.value = {
      search,
      brands: [...brands],
      categories: [...categories],
      series: [...series],
      stockState,
      sortBy,
      sortOrder,
      minPrice,
      maxPrice,
      includeFilters,
      page,
      limit,
      append,
    };

    try {
      const query = new URLSearchParams({
        page: String(page || 1),
        limit: String(limit || 12),
      });
      const trimmedSearch = String(search || '').trim();
      if (trimmedSearch) {
        query.set('search', trimmedSearch);
        // 与检索请求并行按需预热拼音引擎（仅针对拉丁拼音候选词，首屏/中文/款号零加载）
        void ensurePinyinForQuery(trimmedSearch);
      }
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

      const response = await requestSales(
        `${API.SALES_PRODUCTS}?${query.toString()}`,
        controller ? { signal: controller.signal } : undefined
      );
      const res: SalesProductsApiResponse = await response.json();

      if (requestId !== listRequestId) {
        return { ok: false, items: products.value, meta: meta.value, error: null, stale: true };
      }

      if (res.success) {
        const incoming = Array.isArray(res.data) ? res.data : [];
        products.value = append ? mergeUniqueProducts(products.value, incoming) : incoming;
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

      error.value =
        res.error || res.message || t('sales.errors.loadProductsFailed', '商品加载失败，请重试');
      if (!append) products.value = [];
      return {
        ok: false,
        items: products.value,
        meta: append
          ? meta.value
          : { total: 0, page: 1, limit: Number(limit || 12), totalPages: 1 },
        error: error.value,
      };
    } catch (e: unknown) {
      if (requestId !== listRequestId || isAbortError(e)) {
        return { ok: false, items: products.value, meta: meta.value, error: null, stale: true };
      }
      errorCode.value = classifyError(e);
      error.value = extractErrorMessage(
        e,
        t('sales.errors.loadProductsFailed', '商品加载失败，请重试')
      );
      if (!append) products.value = [];
      return {
        ok: false,
        items: products.value,
        meta: append
          ? meta.value
          : { total: 0, page: 1, limit: Number(limit || 12), totalPages: 1 },
        error: error.value,
      };
    } finally {
      if (listController === controller) {
        listController = null;
      }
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
    const controller = replaceController(previewController);
    previewController = controller;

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
      const localPreview = await tryLocalFilterPreview(
        params,
        controller ? { signal: controller.signal } : undefined
      );
      if (requestId !== previewRequestId || controller?.signal.aborted) {
        return { ok: false, total: null, stale: true };
      }
      if (localPreview) {
        const parsedFilters = parseSalesFiltersMeta(localPreview.filters);
        return {
          ok: true,
          total: Number(localPreview.total ?? 0),
          ...(parsedFilters ? { filters: parsedFilters } : {}),
        };
      }

      const query = new URLSearchParams({
        facetsOnly: '1',
        includeFilters: '1',
      });
      const trimmedSearch = String(search || '').trim();
      if (trimmedSearch) {
        query.set('search', trimmedSearch);
        // 与检索请求并行按需预热拼音引擎（仅针对拉丁拼音候选词，首屏/中文/款号零加载）
        void ensurePinyinForQuery(trimmedSearch);
      }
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
        `${API.SALES_PRODUCTS}?${query.toString()}`,
        controller ? { signal: controller.signal } : undefined
      ).then((r) => r.json());

      if (requestId !== previewRequestId) {
        return { ok: false, total: null, stale: true };
      }

      if (res.success) {
        const parsedFilters = parseSalesFiltersMeta(res.filters);
        return {
          ok: true,
          total: Number(res.pagination?.total ?? 0),
          ...(parsedFilters ? { filters: parsedFilters } : {}),
        };
      }
      return { ok: false, total: null };
    } catch (e: unknown) {
      if (requestId !== previewRequestId || isAbortError(e)) {
        return { ok: false, total: null, stale: true };
      }
      return { ok: false, total: null };
    } finally {
      if (previewController === controller) {
        previewController = null;
      }
    }
  };

  /**
   * 销售端实时搜索联想（含全拼/首字母/IME 未上屏拼音）与发现态热词拉取，内置 Abort + 请求序号防竞态
   */
  const fetchSalesSearchSuggestions = async (
    q: string = '',
    { limit = 10 }: { limit?: number } = {}
  ): Promise<SalesSearchSuggestResult> => {
    const requestId = ++suggestRequestId;
    const controller = replaceController(suggestController);
    suggestController = controller;
    const trimmed = String(q || '').trim();
    try {
      const localSuggest = await tryLocalSuggestions(
        trimmed,
        limit,
        controller ? { signal: controller.signal } : undefined
      );
      if (requestId !== suggestRequestId || controller?.signal.aborted) {
        return {
          ok: false,
          mode: trimmed ? 'suggest' : 'discovery',
          query: trimmed,
          totalMatched: 0,
          suggestions: [],
          stale: true,
        };
      }
      if (localSuggest) {
        return {
          ok: true,
          mode: localSuggest.mode === 'suggest' ? 'suggest' : 'discovery',
          query: String(localSuggest.query || trimmed),
          totalMatched: Number(localSuggest.totalMatched || 0),
          suggestions: Array.isArray(localSuggest.suggestions) ? localSuggest.suggestions : [],
          ...(localSuggest.discovery ? { discovery: localSuggest.discovery } : {}),
        };
      }

      const query = new URLSearchParams({ limit: String(limit) });
      if (trimmed) query.set('q', trimmed);

      const res = await requestSales(
        `${API.SALES_PRODUCT_SUGGEST}?${query.toString()}`,
        controller ? { signal: controller.signal } : undefined
      ).then((r) => r.json());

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
    } catch (e: unknown) {
      if (requestId !== suggestRequestId || isAbortError(e)) {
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
    } finally {
      if (suggestController === controller) {
        suggestController = null;
      }
    }
  };

  /**
   * 获取商品详情（带 HTTP 状态码与 Abort 守卫，便于区分 404 下架与瞬态网络故障）
   */
  const loadSalesProductWithStatus = async (
    productId: string,
    {
      includeOutOfStock = false,
      storeId = null,
      signal,
      concurrent = false,
    }: {
      includeOutOfStock?: boolean;
      storeId?: string | null;
      signal?: AbortSignal;
      /** 批量并行刷新现货（如预购袋多商品刷新）设为 true，避免互相 cancel */
      concurrent?: boolean;
    } = {}
  ): Promise<SalesProductDetailResult> => {
    if (!productId) {
      return { ok: false, product: null, status: 400, error: null };
    }

    const requestId = concurrent ? detailRequestId : ++detailRequestId;
    const localController = !concurrent && !signal ? replaceController(detailController) : null;
    if (!concurrent && !signal) {
      detailController = localController;
    }
    const effectiveSignal = signal ?? localController?.signal;

    if (!concurrent) {
      error.value = null;
      errorCode.value = null;
    }

    try {
      const query = new URLSearchParams();
      if (includeOutOfStock) query.set('includeOutOfStock', '1');
      if (storeId) query.set('storeId', storeId);
      const qs = query.toString();
      const suffix = qs ? `?${qs}` : '';
      const response = await requestSales(
        `${API.SALES_PRODUCT_DETAIL(productId)}${suffix}`,
        effectiveSignal ? { signal: effectiveSignal } : undefined
      );
      const status = response?.status ?? 200;
      const res: SalesProductsApiResponse = await response.json();

      if (!concurrent && requestId !== detailRequestId) {
        return { ok: false, product: null, status, error: null, stale: true };
      }

      if (res.success && res.data && !Array.isArray(res.data)) {
        return {
          ok: true,
          product: res.data as SalesProduct,
          status,
          error: null,
        };
      }

      const errMsg =
        res.error || res.message || t('sales.errors.loadProductFailed', '商品详情加载失败');
      if (!concurrent) {
        error.value = errMsg;
      }
      return { ok: false, product: null, status, error: errMsg };
    } catch (e: unknown) {
      if (isAbortError(e)) {
        return { ok: false, product: null, status: 0, error: null, aborted: true, stale: true };
      }
      if (!concurrent && requestId !== detailRequestId) {
        return { ok: false, product: null, status: 0, error: null, stale: true };
      }
      const status = getHttpStatus(e);
      const errMsg = extractErrorMessage(
        e,
        t('sales.errors.loadProductFailed', '商品详情加载失败')
      );
      if (!concurrent) {
        errorCode.value = classifyError(e);
        error.value = errMsg;
      }
      return { ok: false, product: null, status, error: errMsg };
    } finally {
      if (localController && detailController === localController) {
        detailController = null;
      }
    }
  };

  const loadSalesProduct = async (
    productId: string,
    options: {
      includeOutOfStock?: boolean;
      storeId?: string | null;
      signal?: AbortSignal;
      concurrent?: boolean;
    } = {}
  ): Promise<SalesProduct | null> => {
    const result = await loadSalesProductWithStatus(productId, options);
    return result.ok ? result.product : null;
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
   * 销售端拍照 / 以图搜图（支持二次筛选联动与 AbortController，同图自动命中服务端 KV 向量缓存 0 AI 消耗）
   */
  const searchSalesProductsByImage = async (
    imageBlob: Blob,
    params: SalesProductQuery = {}
  ): Promise<SalesVisualSearchResult> => {
    const requestId = ++visualRequestId;
    const controller = replaceController(visualController);
    visualController = controller;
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
        ...(controller ? { signal: controller.signal } : {}),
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
        error: String(
          res?.error || res?.message || t('sales.errors.visualSearchFailed', '以图搜图失败，请重试')
        ),
        errorCode: typeof res?.code === 'string' ? res.code : null,
        ...(Number.isFinite(Number(res?.retryAfterSeconds))
          ? { retryAfterSeconds: Number(res.retryAfterSeconds) }
          : {}),
      };
    } catch (e: unknown) {
      if (requestId !== visualRequestId || isAbortError(e)) {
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
        error: extractErrorMessage(
          e,
          t('sales.errors.visualSearchFailed', '以图搜图失败，请重试')
        ),
        errorCode: code || classifyError(e),
        ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
      };
    } finally {
      if (visualController === controller) {
        visualController = null;
      }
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
    loadSalesProductWithStatus,
    abortAll,
  };
}
