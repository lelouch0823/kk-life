import { API_ENDPOINTS } from '../../config/api';
import {
  httpRequest,
  httpUpload,
  type HttpResult,
  type PaginationMeta,
  type RequestCancelController,
} from '../http/client';
import { resolveMediaUrl } from '../media/index';
import {
  formatEditorialPrice,
  resolveStockBadge,
  resolveSwatchMeta,
  resolveVisualMatchBadge,
  type FormattedPrice,
  type StatusMeta,
  type SwatchMeta,
} from '../../utils/editorial';

export type StockStateFilter = 'all' | 'in_stock' | 'low_stock' | 'out_of_stock';
export type ProductSortKey =
  | 'recommended'
  | 'price_asc'
  | 'price_desc'
  | 'stock'
  | 'updatedAt'
  | 'name';

export interface UpstreamCodeItem {
  id: string;
  systemCode: string;
  supplierCode: string;
  year: string;
  standardPrice: number | null;
  isPrimary: boolean;
}

export interface MatchedUpstreamCode {
  id: string;
  code: string;
  field: string;
  index: number;
  isFolded: boolean;
}

export interface SingleVariantSummary {
  id: string;
  sku: string;
  availableQuantity: number;
  replenishmentQuantity: number;
  specLabel: string;
}

export interface SalesProductCard {
  id: string;
  name: string;
  brand: string;
  series: string;
  category: string;
  spu: string;
  sku: string;
  price: number | null;
  currency: string;
  priceFormatted: FormattedPrice | null;
  images: string[];
  primaryImage: string;
  primaryImageUrl: string;
  availableQuantity: number;
  replenishmentQuantity: number;
  variantCount: number;
  inStockVariantCount: number;
  stockBadge: StatusMeta;
  colorSwatches: Array<{ label: string; meta: SwatchMeta }>;
  singleVariant: SingleVariantSummary | null;
  upstreamCodeCount: number;
  primaryUpstreamCode: UpstreamCodeItem | null;
  matchedUpstreamCode: MatchedUpstreamCode | null;
  displayCodeLabel: string;
  displayCodeValue: string;
  extraCodeCount: number;
  visualMatch?: {
    similarity: number;
    tier: string;
    badge: StatusMeta;
    matchedFileId: string;
  };
}

export interface CategoryFacetGroup {
  name: string;
  count: number;
  children: Array<{ name: string; fullName: string; count: number }>;
}

export interface ProductFilterFacets {
  brands: Array<{ name: string; count: number }>;
  categories: Array<{ name: string; count: number }>;
  series: Array<{ name: string; count: number }>;
  categoryGroups: CategoryFacetGroup[];
}

export interface ProductQueryParams {
  page?: number;
  limit?: number;
  search?: string;
  stockState?: StockStateFilter;
  brands?: string[];
  categories?: string[];
  series?: string[];
  minPrice?: string;
  maxPrice?: string;
  sortKey?: ProductSortKey;
  includeFilters?: boolean;
  facetsOnly?: boolean;
  storeId?: string | null;
  cancelController?: RequestCancelController;
}

export interface StoreStockRow {
  storeId: string;
  storeName: string;
  availableQuantity: number | null;
  inStock: boolean;
  isOwnStore: boolean;
}

export interface SalesVariantDetail {
  id: string;
  productId: string;
  sku: string;
  price: number | null;
  priceFormatted: FormattedPrice | null;
  status: string;
  optionsValues: Record<string, string>;
  specLabel: string;
  imageId: string;
  images: string[];
  imageUrls: string[];
  primaryImage: string;
  primaryImageUrl: string;
  stockQuantity: number;
  availableQuantity: number;
  replenishmentQuantity: number;
  replenishmentPoCount: number;
  inStock: boolean;
  stockBadge: StatusMeta;
  upstreamCodes: UpstreamCodeItem[];
  storeInventory: {
    visibilityMode: 'off' | 'availability_only' | 'exact_quantity';
    ownStores: StoreStockRow[];
    peerStores: StoreStockRow[];
  };
}

export interface ProductDimension {
  id: string;
  name: string;
  isColor: boolean;
  values: string[];
}

export interface SalesProductDetail {
  id: string;
  name: string;
  sku: string;
  spu: string;
  brand: string;
  series: string;
  category: string;
  price: number | null;
  currency: string;
  priceFormatted: FormattedPrice | null;
  description: string;
  images: string[];
  imageUrls: string[];
  status: string;
  specifications: Array<{ label: string; value: string }>;
  dimensions: ProductDimension[];
  dimensionMap: Record<string, string>;
  upstreamCodes: UpstreamCodeItem[];
  variants: SalesVariantDetail[];
}

export interface SuggestItem {
  type: 'category' | 'brand' | 'product';
  label: string;
  value: string;
  sublabel: string;
  productId?: string;
  brand?: string;
  category?: string;
  sku?: string;
  matchedCode?: string;
  primaryImageUrl?: string;
  priceText?: string;
}

export interface ProductSuggestResult {
  mode: 'discovery' | 'suggest';
  query: string;
  totalMatched: number;
  suggestions: SuggestItem[];
  discovery: {
    hotKeywords: string[];
    categories: Array<{ name: string; count: number }>;
    featuredProducts: SalesProductCard[];
  };
}

export interface VisualSearchStatus {
  enabled: boolean;
  available: boolean;
  reason: string | null;
  indexedImageCount: number;
  quotaRemainingRatio: number;
  retryAfterSeconds?: number;
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function parseJsonObject(v: unknown): Record<string, unknown> {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
  if (typeof v === 'string' && v.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(v);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // ignore
    }
  }
  return {};
}

function parseStringArray(v: unknown): string[] {
  if (Array.isArray(v)) {
    return v.map((x) => String(x || '').trim()).filter(Boolean);
  }
  if (typeof v === 'string' && v.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(v);
      if (Array.isArray(parsed)) {
        return parsed.map((x) => String(x || '').trim()).filter(Boolean);
      }
    } catch {
      // ignore
    }
  }
  return [];
}

function normalizeUpstreamCode(raw: unknown): UpstreamCodeItem | null {
  const r = asRecord(raw);
  const systemCode = String(r.system_code ?? r.systemCode ?? '').trim();
  const supplierCode = String(r.supplier_code ?? r.supplierCode ?? '').trim();
  if (!systemCode && !supplierCode) return null;
  const stdPrice = r.standard_price ?? r.standardPrice;
  return {
    id: String(r.id || `${systemCode}-${supplierCode}`),
    systemCode,
    supplierCode,
    year: String(r.year ?? '').trim(),
    standardPrice: stdPrice !== null && stdPrice !== undefined && stdPrice !== '' ? Number(stdPrice) : null,
    isPrimary: Boolean(r.is_primary ?? r.isPrimary),
  };
}

export function normalizeProductCard(raw: unknown): SalesProductCard {
  const r = asRecord(raw);
  const images = parseStringArray(r.images);
  const primaryImage = String(r.primaryImage || r.primary_image || images[0] || '').trim();
  const currency = String(r.currency || 'CNY').trim() || 'CNY';
  const rawPrice = r.price !== null && r.price !== undefined && r.price !== '' ? Number(r.price) : null;
  const availableQuantity = Number(r.availableQuantity ?? r.available_quantity ?? 0) || 0;
  const replenishmentQuantity =
    Number(r.replenishmentQuantity ?? r.replenishment_quantity ?? 0) || 0;

  const rawSwatches = Array.isArray(r.colorSwatches)
    ? r.colorSwatches
    : Array.isArray(r.color_swatches)
      ? r.color_swatches
      : [];
  const colorSwatches = rawSwatches
    .map((item) => {
      const label =
        typeof item === 'string'
          ? item.trim()
          : String(asRecord(item).label || asRecord(item).name || '').trim();
      return label ? { label, meta: resolveSwatchMeta(label) } : null;
    })
    .filter((x): x is { label: string; meta: SwatchMeta } => Boolean(x))
    .slice(0, 4);

  const rawSingle = asRecord(r.singleVariant);
  const singleVariant: SingleVariantSummary | null = rawSingle.id
    ? {
        id: String(rawSingle.id),
        sku: String(rawSingle.sku || ''),
        availableQuantity: Number(rawSingle.availableQuantity ?? 0) || 0,
        replenishmentQuantity: Number(rawSingle.replenishmentQuantity ?? 0) || 0,
        specLabel: String(rawSingle.specLabel || rawSingle.spec_label || ''),
      }
    : null;

  const primaryUpstreamCode = normalizeUpstreamCode(r.primaryUpstreamCode);
  const rawMatched = asRecord(r.matchedUpstreamCode);
  const matchedUpstreamCode: MatchedUpstreamCode | null = rawMatched.code
    ? {
        id: String(rawMatched.id || ''),
        code: String(rawMatched.code || ''),
        field: String(rawMatched.field || ''),
        index: Number(rawMatched.index || 0),
        isFolded: Boolean(rawMatched.isFolded),
      }
    : null;

  const upstreamCodeCount = Number(r.upstreamCodeCount ?? 0) || (primaryUpstreamCode ? 1 : 0);
  const spu = String(r.spu || '').trim();
  const sku = String(r.sku || '').trim();

  let displayCodeLabel = '款号';
  let displayCodeValue = '';
  if (matchedUpstreamCode?.code) {
    displayCodeLabel = matchedUpstreamCode.field === 'supplier_code' ? '供码' : '款号';
    displayCodeValue = matchedUpstreamCode.code;
  } else if (primaryUpstreamCode?.systemCode) {
    displayCodeLabel = '款号';
    displayCodeValue = primaryUpstreamCode.systemCode;
  } else if (primaryUpstreamCode?.supplierCode) {
    displayCodeLabel = '供码';
    displayCodeValue = primaryUpstreamCode.supplierCode;
  } else if (sku) {
    displayCodeLabel = 'SKU';
    displayCodeValue = sku;
  } else if (spu) {
    displayCodeLabel = 'SPU';
    displayCodeValue = spu;
  }

  const rawVisual = asRecord(r.visualMatch);
  const visualMatch = rawVisual.tier || typeof rawVisual.similarity === 'number'
    ? {
        similarity: Number(rawVisual.similarity || 0),
        tier: String(rawVisual.tier || 'related'),
        badge: resolveVisualMatchBadge(
          String(rawVisual.tier || ''),
          typeof rawVisual.similarity === 'number' ? rawVisual.similarity : null
        ),
        matchedFileId: String(rawVisual.matchedFileId || ''),
      }
    : undefined;

  return {
    id: String(r.id || ''),
    name: String(r.name || '未命名商品'),
    brand: String(r.brand || ''),
    series: String(r.series || ''),
    category: String(r.category || ''),
    spu,
    sku,
    price: Number.isFinite(rawPrice as number) ? rawPrice : null,
    currency,
    priceFormatted: formatEditorialPrice(rawPrice, currency),
    images,
    primaryImage,
    primaryImageUrl: resolveMediaUrl(primaryImage),
    availableQuantity,
    replenishmentQuantity,
    variantCount: Number(r.variantCount ?? r.variant_count ?? 0) || 0,
    inStockVariantCount: Number(r.inStockVariantCount ?? r.in_stock_variant_count ?? 0) || 0,
    stockBadge: resolveStockBadge(availableQuantity),
    colorSwatches,
    singleVariant,
    upstreamCodeCount,
    primaryUpstreamCode,
    matchedUpstreamCode,
    displayCodeLabel,
    displayCodeValue,
    extraCodeCount: Math.max(0, upstreamCodeCount - 1),
    visualMatch,
  };
}

function normalizeFacetEntries(raw: unknown): Array<{ name: string; count: number }> {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => {
      if (typeof item === 'string') return { name: item, count: 0 };
      const r = asRecord(item);
      const name = String(r.name ?? r.value ?? r.label ?? '').trim();
      return name ? { name, count: Number(r.count ?? 0) || 0 } : null;
    })
    .filter((x): x is { name: string; count: number } => Boolean(x));
}

function normalizeFacets(raw?: Record<string, unknown>): ProductFilterFacets | undefined {
  if (!raw) return undefined;
  const brands = normalizeFacetEntries(raw.brands);
  const categories = normalizeFacetEntries(raw.categories);
  const series = normalizeFacetEntries(raw.series);
  const rawGroups = Array.isArray(raw.categoryGroups) ? raw.categoryGroups : [];
  const categoryGroups: CategoryFacetGroup[] = rawGroups
    .map((g) => {
      const r = asRecord(g);
      const name = String(r.name || r.parent || '').trim();
      if (!name) return null;
      const childrenRaw = Array.isArray(r.children) ? r.children : [];
      const children = childrenRaw
        .map((c) => {
          const cr = asRecord(c);
          const cname = String(cr.name || cr.label || '').trim();
          // 对齐后端 categoryGroups[].children[].name 精确筛选契约，禁止拼接 "父大类/子细类"
          const fullName = String(cr.value || cr.fullName || cname).trim();
          return cname ? { name: cname, fullName, count: Number(cr.count || 0) } : null;
        })
        .filter((x): x is { name: string; fullName: string; count: number } => Boolean(x));
      return { name, count: Number(r.count || 0), children };
    })
    .filter((x): x is CategoryFacetGroup => Boolean(x));

  return { brands, categories, series, categoryGroups };
}

function mapSortParams(sortKey?: ProductSortKey): { sortBy: string; sortOrder: string } {
  switch (sortKey) {
    case 'price_asc':
      return { sortBy: 'price', sortOrder: 'asc' };
    case 'price_desc':
      return { sortBy: 'price', sortOrder: 'desc' };
    case 'stock':
      return { sortBy: 'stock', sortOrder: 'desc' };
    case 'updatedAt':
      return { sortBy: 'updatedAt', sortOrder: 'desc' };
    case 'name':
      return { sortBy: 'name', sortOrder: 'asc' };
    default:
      return { sortBy: 'recommended', sortOrder: 'desc' };
  }
}

export function buildProductQueryObject(params: ProductQueryParams) {
  const { sortBy, sortOrder } = mapSortParams(params.sortKey);
  return {
    page: params.page ?? 1,
    limit: params.limit ?? 12,
    search: params.search?.trim() || undefined,
    stockState: params.stockState || 'all',
    brands: params.brands && params.brands.length > 0 ? params.brands.join(',') : undefined,
    categories:
      params.categories && params.categories.length > 0 ? params.categories.join(',') : undefined,
    series: params.series && params.series.length > 0 ? params.series.join(',') : undefined,
    minPrice: params.minPrice?.trim() || undefined,
    maxPrice: params.maxPrice?.trim() || undefined,
    sortBy,
    sortOrder,
    includeFilters: params.includeFilters ? '1' : undefined,
    facetsOnly: params.facetsOnly ? '1' : undefined,
    storeId: params.storeId || undefined,
  };
}

export async function fetchSalesProducts(params: ProductQueryParams): Promise<{
  ok: boolean;
  aborted?: boolean;
  items: SalesProductCard[];
  pagination: PaginationMeta;
  filters?: ProductFilterFacets;
  error: string | null;
}> {
  const res = await httpRequest<unknown[]>({
    path: API_ENDPOINTS.salesProducts,
    method: 'GET',
    query: buildProductQueryObject(params),
    cancelController: params.cancelController,
  });

  if (!res.ok) {
    return {
      ok: false,
      aborted: res.aborted,
      items: [],
      pagination: { page: params.page ?? 1, limit: params.limit ?? 12, total: 0, totalPages: 1 },
      error: res.aborted ? null : res.error || '商品列表加载失败',
    };
  }

  const rawItems = Array.isArray(res.data) ? res.data : [];
  return {
    ok: true,
    items: rawItems.map(normalizeProductCard),
    pagination: res.pagination || {
      page: params.page ?? 1,
      limit: params.limit ?? 12,
      total: rawItems.length,
      totalPages: 1,
    },
    filters: normalizeFacets(res.filters),
    error: null,
  };
}

export async function fetchProductSuggest(
  q = '',
  limit = 10,
  cancelController?: RequestCancelController
): Promise<{
  ok: boolean;
  aborted?: boolean;
  data: ProductSuggestResult | null;
  error: string | null;
}> {
  const res = await httpRequest<Record<string, unknown>>({
    path: API_ENDPOINTS.salesProductSuggest,
    method: 'GET',
    query: { q: q.trim(), limit },
    cancelController,
  });
  if (!res.ok || !res.data) {
    return {
      ok: false,
      aborted: res.aborted,
      data: null,
      error: res.aborted ? null : res.error || '搜索联想失败',
    };
  }

  const d = res.data;
  const rawSuggestions = Array.isArray(d.suggestions) ? d.suggestions : [];
  const suggestions: SuggestItem[] = rawSuggestions
    .map((item) => {
      const r = asRecord(item);
      const typeRaw = String(r.type || 'product');
      const type: SuggestItem['type'] =
        typeRaw === 'category' || typeRaw === 'brand' ? typeRaw : 'product';
      const label = String(r.text || r.label || r.name || r.value || '').trim();
      const value = String(r.value || label).trim();
      const count = typeof r.count === 'number' && r.count > 0 ? r.count : 0;

      let sublabel = String(r.sublabel || '').trim();
      if (!sublabel) {
        if (type === 'category') {
          sublabel = [r.parentName ? String(r.parentName) : '', count > 0 ? `${count} 款在售` : '']
            .filter(Boolean)
            .join(' · ');
        } else if (type === 'brand') {
          sublabel = count > 0 ? `${count} 款在售` : '';
        } else {
          sublabel = [r.brand ? String(r.brand) : '', r.series ? String(r.series) : r.category ? String(r.category) : '']
            .filter(Boolean)
            .join(' · ');
        }
      }

      const priceVal = r.price !== undefined && r.price !== null ? Number(r.price) : null;
      const priceFmt = formatEditorialPrice(priceVal, r.currency || 'CNY');
      const rawId = r.productId ? String(r.productId) : r.id ? String(r.id) : '';
      const productId = type === 'product' && rawId ? rawId : undefined;

      return {
        type,
        label,
        value,
        sublabel,
        productId,
        brand: r.brand ? String(r.brand) : undefined,
        category: r.category ? String(r.category) : undefined,
        sku: r.sku ? String(r.sku) : undefined,
        matchedCode: r.matchedCode ? String(r.matchedCode) : undefined,
        primaryImageUrl: r.primaryImage ? resolveMediaUrl(r.primaryImage) : undefined,
        priceText: priceFmt?.fullText,
      };
    })
    .filter((item) => Boolean(item.label));

  const disc = asRecord(d.discovery);
  const hotKeywords = Array.isArray(disc.hotKeywords)
    ? disc.hotKeywords
        .map((k) => {
          if (typeof k === 'string') return k.trim();
          const kr = asRecord(k);
          return String(kr.text || kr.keyword || kr.label || kr.name || '').trim();
        })
        .filter(Boolean)
    : [];
  const categories = normalizeFacetEntries(disc.categories);
  const featuredRaw = Array.isArray(disc.featuredProducts) ? disc.featuredProducts : [];

  return {
    ok: true,
    data: {
      mode: d.mode === 'suggest' ? 'suggest' : 'discovery',
      query: String(d.query || ''),
      totalMatched: Number(d.totalMatched || 0),
      suggestions,
      discovery: {
        hotKeywords,
        categories,
        featuredProducts: featuredRaw.map(normalizeProductCard),
      },
    },
    error: null,
  };
}

export async function fetchVisualSearchStatus(): Promise<VisualSearchStatus> {
  const res = await httpRequest<Record<string, unknown>>({
    path: API_ENDPOINTS.salesVisualSearchStatus,
    method: 'GET',
  });
  if (!res.ok || !res.data) {
    return {
      enabled: false,
      available: false,
      reason: 'VISUAL_SEARCH_DISABLED',
      indexedImageCount: 0,
      quotaRemainingRatio: 0,
    };
  }
  return {
    enabled: Boolean(res.data.enabled),
    available: Boolean(res.data.available),
    reason: res.data.reason ? String(res.data.reason) : null,
    indexedImageCount: Number(res.data.indexedImageCount || 0),
    quotaRemainingRatio: Number(res.data.quotaRemainingRatio || 0),
    retryAfterSeconds:
      typeof res.data.retryAfterSeconds === 'number' ? res.data.retryAfterSeconds : undefined,
  };
}

export async function searchProductsByImage(
  filePath: string,
  params: Omit<ProductQueryParams, 'page' | 'search' | 'sortKey' | 'includeFilters' | 'facetsOnly'> = {}
): Promise<{
  ok: boolean;
  aborted?: boolean;
  items: SalesProductCard[];
  cacheHit: boolean;
  latencyMs: number;
  rateLimited: boolean;
  retryAfter?: number;
  error: string | null;
  code: string | null;
}> {
  const res: HttpResult<unknown[]> = await httpUpload<unknown[]>({
    path: API_ENDPOINTS.salesVisualSearch,
    filePath,
    name: 'image',
    cancelController: params.cancelController,
    formData: {
      stockState: params.stockState || 'all',
      brands: params.brands && params.brands.length > 0 ? params.brands.join(',') : undefined,
      categories:
        params.categories && params.categories.length > 0 ? params.categories.join(',') : undefined,
      series: params.series && params.series.length > 0 ? params.series.join(',') : undefined,
      minPrice: params.minPrice?.trim() || undefined,
      maxPrice: params.maxPrice?.trim() || undefined,
      limit: params.limit ?? 24,
    },
  });

  if (!res.ok) {
    return {
      ok: false,
      aborted: res.aborted,
      items: [],
      cacheHit: false,
      latencyMs: 0,
      rateLimited: res.status === 429 || res.code === 'VISUAL_SEARCH_RATE_LIMITED' || res.code === 'VISUAL_SEARCH_QUOTA_EXCEEDED',
      retryAfter: res.retryAfter,
      error: res.aborted ? null : res.error || '以图搜图暂时不可用',
      code: res.code,
    };
  }

  const rawItems = Array.isArray(res.data) ? res.data : [];
  return {
    ok: true,
    items: rawItems.map(normalizeProductCard),
    cacheHit: Boolean(res.meta?.cacheHit || res.meta?.edgeCacheHit),
    latencyMs: Number(res.meta?.latencyMs || 0),
    rateLimited: false,
    error: null,
    code: null,
  };
}

function isColorDimensionName(name: string): boolean {
  return /颜色|色系|色彩|color|colour/i.test(name);
}

function formatVariantSpecLabel(
  optionsValues: Record<string, string>,
  dimensionMap: Record<string, string>
): string {
  const entries = Object.entries(optionsValues).filter(([, val]) => String(val || '').trim());
  if (entries.length === 0) return '';
  return entries
    .map(([key, val]) => {
      const label = dimensionMap[key];
      return label ? `${label}: ${val}` : String(val);
    })
    .join(' / ');
}

function normalizeStoreRows(raw: unknown, isOwnStore: boolean): StoreStockRow[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => {
      const r = asRecord(item);
      const storeId = String(r.storeId || r.store_id || r.id || '').trim();
      const storeName = String(r.storeName || r.store_name || r.name || storeId).trim();
      if (!storeId && !storeName) return null;
      const qtyRaw = r.availableQuantity ?? r.available_quantity ?? r.quantity;
      const qty =
        qtyRaw !== null && qtyRaw !== undefined && qtyRaw !== '' ? Number(qtyRaw) : null;
      const inStock =
        typeof r.inStock === 'boolean'
          ? r.inStock
          : typeof r.in_stock === 'boolean'
            ? r.in_stock
            : (qty ?? 0) > 0;
      return {
        storeId,
        storeName,
        availableQuantity: Number.isFinite(qty as number) ? qty : null,
        inStock,
        isOwnStore,
      };
    })
    .filter((x): x is StoreStockRow => Boolean(x));
}

export function normalizeProductDetail(raw: unknown): SalesProductDetail {
  const r = asRecord(raw);
  const currency = String(r.currency || 'CNY').trim() || 'CNY';
  const rawPrice = r.price !== null && r.price !== undefined && r.price !== '' ? Number(r.price) : null;
  const images = parseStringArray(r.images);

  const rawDimMap = parseJsonObject(r.dimension_map ?? r.dimensionMap);
  const dimensionMap: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawDimMap)) {
    dimensionMap[k] = String(v || k);
  }

  const rawDimensions = Array.isArray(r.dimensions) ? r.dimensions : [];
  const dimensions: ProductDimension[] = rawDimensions
    .map((d) => {
      const dr = asRecord(d);
      const id = String(dr.id || dr.key || dr.name || '').trim();
      const name = String(dr.name || dr.label || dimensionMap[id] || id).trim();
      if (!id || !name) return null;
      if (!dimensionMap[id]) dimensionMap[id] = name;
      const values = Array.isArray(dr.values)
        ? dr.values
            .map((v) => (typeof v === 'string' ? v.trim() : String(asRecord(v).value || asRecord(v).label || '').trim()))
            .filter(Boolean)
        : [];
      return {
        id,
        name,
        isColor: isColorDimensionName(name),
        values,
      };
    })
    .filter((x): x is ProductDimension => Boolean(x));

  const rawVariants = Array.isArray(r.variants) ? r.variants : [];
  const variants: SalesVariantDetail[] = rawVariants.map((v) => {
    const vr = asRecord(v);
    const rawOpts = parseJsonObject(vr.options_values ?? vr.optionsValues);
    const optionsValues: Record<string, string> = {};
    for (const [k, val] of Object.entries(rawOpts)) {
      if (val !== null && val !== undefined && String(val).trim()) {
        optionsValues[k] = String(val).trim();
      }
    }

    const vImages = parseStringArray(vr.images);
    const imageId = String(vr.image_id || vr.imageId || '').trim();
    const primaryImage = String(
      vr.primaryImage || vr.primary_image || vImages[0] || imageId || images[0] || ''
    ).trim();
    const mergedImages = vImages.length > 0 ? vImages : imageId ? [imageId] : images;
    const vPrice =
      vr.price !== null && vr.price !== undefined && vr.price !== ''
        ? Number(vr.price)
        : rawPrice;
    const availableQuantity = Number(vr.available_quantity ?? vr.availableQuantity ?? vr.stock_quantity ?? 0) || 0;
    const replenishmentQuantity =
      Number(vr.replenishment_quantity ?? vr.replenishmentQuantity ?? 0) || 0;

    const rawStoreInv = asRecord(vr.store_inventory ?? vr.storeInventory);
    const visRaw = String(rawStoreInv.visibilityMode || rawStoreInv.visibility_mode || 'off');
    const visibilityMode: 'off' | 'availability_only' | 'exact_quantity' =
      visRaw === 'exact_quantity' || visRaw === 'availability_only' ? visRaw : 'off';

    const vUpstreamRaw = Array.isArray(vr.upstream_codes)
      ? vr.upstream_codes
      : Array.isArray(vr.upstreamCodes)
        ? vr.upstreamCodes
        : [];
    const upstreamCodes = vUpstreamRaw
      .map(normalizeUpstreamCode)
      .filter((x): x is UpstreamCodeItem => Boolean(x));

    return {
      id: String(vr.id || ''),
      productId: String(vr.product_id || vr.productId || r.id || ''),
      sku: String(vr.sku || ''),
      price: Number.isFinite(vPrice as number) ? vPrice : null,
      priceFormatted: formatEditorialPrice(vPrice, currency),
      status: String(vr.status || 'active'),
      optionsValues,
      specLabel: formatVariantSpecLabel(optionsValues, dimensionMap) || String(vr.sku || '默认规格'),
      imageId,
      images: mergedImages,
      imageUrls: mergedImages.map((img) => resolveMediaUrl(img)).filter(Boolean),
      primaryImage,
      primaryImageUrl: resolveMediaUrl(primaryImage),
      stockQuantity: Number(vr.stock_quantity ?? vr.stockQuantity ?? availableQuantity) || 0,
      availableQuantity,
      replenishmentQuantity,
      replenishmentPoCount: Number(vr.replenishment_po_count ?? vr.replenishmentPoCount ?? 0) || 0,
      inStock: Boolean(vr.in_stock ?? vr.inStock ?? availableQuantity > 0),
      stockBadge: resolveStockBadge(availableQuantity),
      upstreamCodes,
      storeInventory: {
        visibilityMode,
        ownStores: normalizeStoreRows(rawStoreInv.ownStores ?? rawStoreInv.own_stores, true),
        peerStores: normalizeStoreRows(rawStoreInv.peerStores ?? rawStoreInv.peer_stores, false),
      },
    };
  });

  // 若后端未下发 dimensions 但变体有 optionsValues，自动补齐维度列表
  if (dimensions.length === 0 && variants.length > 0) {
    const dimBucket = new Map<string, Set<string>>();
    for (const v of variants) {
      for (const [k, val] of Object.entries(v.optionsValues)) {
        if (!dimBucket.has(k)) dimBucket.set(k, new Set());
        dimBucket.get(k)!.add(val);
      }
    }
    for (const [id, set] of dimBucket.entries()) {
      const name = dimensionMap[id] || id;
      dimensions.push({
        id,
        name,
        isColor: isColorDimensionName(name),
        values: Array.from(set),
      });
    }
  }

  const rawSpecs = parseJsonObject(r.specifications);
  const specifications = Object.entries(rawSpecs)
    .filter(([, val]) => val !== null && val !== undefined && String(val).trim() !== '')
    .map(([k, val]) => ({ label: k, value: String(val) }));

  const prodUpstreamRaw = Array.isArray(r.upstream_codes)
    ? r.upstream_codes
    : Array.isArray(r.upstreamCodes)
      ? r.upstreamCodes
      : [];
  const upstreamCodes = prodUpstreamRaw
    .map(normalizeUpstreamCode)
    .filter((x): x is UpstreamCodeItem => Boolean(x));

  return {
    id: String(r.id || ''),
    name: String(r.name || '未命名商品'),
    sku: String(r.sku || ''),
    spu: String(r.spu || ''),
    brand: String(r.brand || ''),
    series: String(r.series || ''),
    category: String(r.category || ''),
    price: Number.isFinite(rawPrice as number) ? rawPrice : null,
    currency,
    priceFormatted: formatEditorialPrice(rawPrice, currency),
    description: String(r.description || ''),
    images,
    imageUrls: images.map((img) => resolveMediaUrl(img)).filter(Boolean),
    status: String(r.status || 'active'),
    specifications,
    dimensions,
    dimensionMap,
    upstreamCodes,
    variants,
  };
}

export async function fetchSalesProductDetail(
  id: string,
  options: {
    includeOutOfStock?: boolean;
    storeId?: string | null;
    cancelController?: RequestCancelController;
  } = {}
): Promise<{
  ok: boolean;
  aborted?: boolean;
  status: number;
  data: SalesProductDetail | null;
  error: string | null;
}> {
  const res = await httpRequest<Record<string, unknown>>({
    path: API_ENDPOINTS.salesProductById(id),
    method: 'GET',
    cancelController: options.cancelController,
    query: {
      includeOutOfStock: options.includeOutOfStock !== false ? '1' : undefined,
      storeId: options.storeId || undefined,
    },
  });
  if (!res.ok || !res.data) {
    return {
      ok: false,
      aborted: res.aborted,
      status: res.status,
      data: null,
      error: res.aborted ? null : res.error || '商品详情加载失败',
    };
  }
  return {
    ok: true,
    status: res.status,
    data: normalizeProductDetail(res.data),
    error: null,
  };
}
