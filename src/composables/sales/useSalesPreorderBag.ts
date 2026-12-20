import { computed, ref } from 'vue';
import { parseJsonObject } from '@/utils/json';
import { resolveSalesImageUrl } from '@/utils/sales-editorial';
import { isAbortError } from '@/utils/app-error';
import { registerSessionStore } from '@/utils/session-cleanup';

const STORAGE_PREFIX = 'kk_sales_preorder_bag_v1:';
const MAX_BAG_ITEMS = 50;
const MAX_LINE_QTY = 99999;

export interface PreorderBagItem {
  key: string;
  productId: string;
  variantId: string;
  productName: string;
  brand: string;
  series: string;
  category: string;
  sku: string;
  specLabel: string;
  color: string;
  size: string;
  material: string;
  imageUrl: string | null;
  /** 可选公开零售参考单价（无价或非公开时为 null） */
  unitPrice?: number | null;
  /** 可选零售参考币种 */
  currency?: string;
  /** 当前现货可售数（只读参考） */
  availableStock: number;
  /** 采购在途补货数（只读参考） */
  replenishmentQuantity: number;
  /** 本次需要额外预订的数量（>= 1） */
  preorderQty: number;
  /** 可选单行备注 */
  remark: string;
  /** 最近一次同步实时现货的时间戳 */
  stockSyncedAt: number;
  /** 若刷新时发现该规格或商品已下架/归档，标记提示用户移除 */
  unavailable?: boolean;
}

export interface AddPreorderBagInput {
  productId: string;
  variantId: string;
  productName: string;
  brand?: string;
  series?: string;
  category?: string;
  sku?: string;
  specLabel?: string;
  color?: string;
  size?: string;
  material?: string;
  imageUrl?: string | null;
  unitPrice?: number | null;
  currency?: string;
  availableStock?: number;
  replenishmentQuantity?: number;
  preorderQty?: number;
  remark?: string;
  unavailable?: boolean;
}

export interface SalesOrderLinePayload {
  name: string;
  brand: string;
  category: string;
  series: string;
  sku: string;
  size: string;
  color: string;
  material: string;
  remark: string;
  deadline: string;
  quantity: number;
  productId: string;
  variantId: string;
  stockSnapshot: number;
}

export interface RemovedBagItemSnapshot {
  item: PreorderBagItem;
  index: number;
}

export interface CurrencySubtotalEntry {
  currency: string;
  amount: number;
  itemCount: number;
}

/** 兼容直接返回 product 对象或带状态封装的 { ok, product, status } */
export type BagProductDetailResponse =
  | Record<string, unknown>
  | {
      ok?: boolean;
      product?: Record<string, unknown> | null;
      status?: number;
      aborted?: boolean;
    }
  | null;

export interface RefreshLiveStocksOptions {
  storeId?: string | null;
  signal?: AbortSignal;
}

// 模块级单例状态（与 useAuth / useNotifications 一致）
const items = ref<PreorderBagItem[]>([]);
const drawerOpen = ref(false);
const refreshingStock = ref(false);
const lastRefreshFailedCount = ref(0);
const lastAddedPulse = ref(0);
let currentScopeId: string | null = null;
let refreshRequestId = 0;
let activeRefreshController: AbortController | null = null;
let crossTabSyncAttached = false;

export function clearSalesPreorderBagSessionState(): void {
  currentScopeId = null;
  refreshRequestId += 1;
  if (activeRefreshController) {
    activeRefreshController.abort();
    activeRefreshController = null;
  }
  items.value = [];
  drawerOpen.value = false;
  refreshingStock.value = false;
  lastRefreshFailedCount.value = 0;
}

// 退出登录 / 401 / 切号时严格按两阶段同步清空内存与在途刷新，并清理本地所有分桶预购袋草稿防跨账号残留
registerSessionStore({
  clearMemoryAndTimers: clearSalesPreorderBagSessionState,
  storageKeys: [{ prefix: STORAGE_PREFIX }],
});

export function makePreorderBagKey(productId: string, variantId: string): string {
  return `${String(productId || '').trim()}:${String(variantId || '').trim()}`;
}

function clampQty(value: unknown, fallback = 1): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 1) return fallback;
  return Math.min(MAX_LINE_QTY, Math.max(1, Math.trunc(num)));
}

function clampNonNegativeInt(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return 0;
  return Math.trunc(num);
}

function normalizeOptionalPrice(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return null;
  return Math.round(num * 100) / 100;
}

function getStorageKey(scopeId: string | null): string | null {
  const clean = String(scopeId || '').trim();
  return clean ? `${STORAGE_PREFIX}${clean}` : null;
}

function normalizeStoredItem(raw: unknown): PreorderBagItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const productId = String(obj.productId || '').trim();
  const variantId = String(obj.variantId || '').trim();
  const productName = String(obj.productName || '').trim();
  if (!productId || !variantId || !productName) return null;

  const syncedAt = Number(obj.stockSyncedAt);
  return {
    key: makePreorderBagKey(productId, variantId),
    productId,
    variantId,
    productName,
    brand: String(obj.brand || '').trim(),
    series: String(obj.series || '').trim(),
    category: String(obj.category || '').trim(),
    sku: String(obj.sku || '').trim(),
    specLabel: String(obj.specLabel || '').trim(),
    color: String(obj.color || '').trim(),
    size: String(obj.size || '').trim(),
    material: String(obj.material || '').trim(),
    imageUrl: obj.imageUrl ? String(obj.imageUrl) : null,
    unitPrice: normalizeOptionalPrice(obj.unitPrice),
    currency: String(obj.currency || 'CNY').trim().toUpperCase() || 'CNY',
    availableStock: clampNonNegativeInt(obj.availableStock),
    replenishmentQuantity: clampNonNegativeInt(obj.replenishmentQuantity),
    preorderQty: clampQty(obj.preorderQty, 1),
    remark: String(obj.remark || '').trim(),
    stockSyncedAt: Number.isFinite(syncedAt) && syncedAt > 0 ? syncedAt : 0,
    unavailable: Boolean(obj.unavailable),
  };
}

function parseBagJson(raw: string | null): PreorderBagItem[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const normalized: PreorderBagItem[] = [];
    for (const entry of parsed) {
      const item = normalizeStoredItem(entry);
      if (!item || seen.has(item.key)) continue;
      seen.add(item.key);
      normalized.push(item);
      if (normalized.length >= MAX_BAG_ITEMS) break;
    }
    return normalized;
  } catch {
    return [];
  }
}

function persistBag() {
  const storageKey = getStorageKey(currentScopeId);
  if (!storageKey || typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(items.value));
  } catch {
    // 忽略隐私模式或配额异常
  }
}

function loadBagFromStorage(scopeId: string | null): PreorderBagItem[] {
  const storageKey = getStorageKey(scopeId);
  if (!storageKey || typeof window === 'undefined' || !window.localStorage) return [];
  try {
    return parseBagJson(window.localStorage.getItem(storageKey));
  } catch {
    return [];
  }
}

function ensureCrossTabBagSync(): void {
  if (crossTabSyncAttached || typeof window === 'undefined') return;
  crossTabSyncAttached = true;
  window.addEventListener('storage', (event: StorageEvent) => {
    const expectedKey = getStorageKey(currentScopeId);
    if (!expectedKey) return;
    if (event.key === null) {
      items.value = [];
      return;
    }
    if (event.key !== expectedKey) return;
    items.value = parseBagJson(event.newValue);
  });
}

function extractHttpStatus(err: unknown): number {
  if (typeof err === 'object' && err !== null && 'status' in err) {
    return Number((err as { status?: unknown }).status) || 0;
  }
  return 0;
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal
): Promise<{ aborted: boolean; value?: T }> {
  if (!signal) {
    return promise.then((value) => ({ aborted: false, value }));
  }
  if (signal.aborted) {
    return Promise.resolve({ aborted: true });
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      resolve({ aborted: true });
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve({ aborted: false, value });
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        if (signal.aborted || isAbortError(err)) {
          resolve({ aborted: true });
          return;
        }
        reject(err);
      }
    );
  });
}

function unwrapDetailResult(raw: BagProductDetailResponse): {
  product: Record<string, unknown> | null;
  status: number;
  aborted: boolean;
} {
  if (!raw || typeof raw !== 'object') {
    return { product: null, status: 0, aborted: false };
  }
  // 识别带状态的封装返回：{ ok, product, status, aborted }
  if ('product' in raw && ('ok' in raw || 'status' in raw)) {
    const wrapped = raw as {
      ok?: boolean;
      product?: Record<string, unknown> | null;
      status?: number;
      aborted?: boolean;
    };
    return {
      product: wrapped.ok && wrapped.product ? wrapped.product : null,
      status: Number(wrapped.status || 0),
      aborted: Boolean(wrapped.aborted),
    };
  }
  return {
    product: raw as Record<string, unknown>,
    status: 200,
    aborted: false,
  };
}

const COLOR_KEYS = ['color', 'colour', '颜色', '顏色', '色号'];
const SIZE_KEYS = ['size', '尺码', '尺寸', '码数', '规格'];
const MATERIAL_KEYS = ['material', '材质', '面料', '质地'];

export function extractVariantSpecFields(
  optionsInput: unknown,
  dimensionMap: Record<string, string> = {}
): { color: string; size: string; material: string; specLabel: string } {
  const options =
    typeof optionsInput === 'string'
      ? parseJsonObject(optionsInput, {})
      : optionsInput && typeof optionsInput === 'object'
        ? (optionsInput as Record<string, unknown>)
        : {};

  let color = '';
  let size = '';
  let material = '';
  const allValues: string[] = [];

  for (const [rawKey, rawVal] of Object.entries(options || {})) {
    const val = String(rawVal || '').trim();
    if (!val) continue;
    allValues.push(val);
    const dimName = String(dimensionMap[rawKey] || rawKey).toLowerCase();
    if (!color && COLOR_KEYS.some((kw) => dimName.includes(kw))) {
      color = val;
    } else if (!size && SIZE_KEYS.some((kw) => dimName.includes(kw))) {
      size = val;
    } else if (!material && MATERIAL_KEYS.some((kw) => dimName.includes(kw))) {
      material = val;
    }
  }

  return {
    color,
    size,
    material,
    specLabel: allValues.join(' / '),
  };
}

export function useSalesPreorderBag() {
  ensureCrossTabBagSync();

  const itemCount = computed(() => items.value.length);
  const totalPreorderQty = computed(() =>
    items.value.reduce((sum, item) => sum + clampQty(item.preorderQty, 1), 0)
  );
  const inStockLineCount = computed(
    () => items.value.filter((item) => !item.unavailable && item.availableStock > 0).length
  );
  const outOfStockLineCount = computed(
    () => items.value.filter((item) => !item.unavailable && item.availableStock <= 0).length
  );
  const unavailableCount = computed(() => items.value.filter((item) => item.unavailable).length);
  const hasUnavailableItems = computed(() => unavailableCount.value > 0);

  const pricedSubmittableItems = computed(() =>
    items.value.filter(
      (item) => !item.unavailable && typeof item.unitPrice === 'number' && item.unitPrice > 0
    )
  );
  const pricedItemCount = computed(() => pricedSubmittableItems.value.length);

  /** 按币种精确分桶合计（杜绝不同币种直接混加） */
  const subtotalsByCurrency = computed<CurrencySubtotalEntry[]>(() => {
    const bucket = new Map<string, { amount: number; itemCount: number }>();
    for (const item of pricedSubmittableItems.value) {
      const currency = String(item.currency || 'CNY').trim().toUpperCase() || 'CNY';
      const prev = bucket.get(currency) || { amount: 0, itemCount: 0 };
      prev.amount += Number(item.unitPrice || 0) * clampQty(item.preorderQty, 1);
      prev.itemCount += 1;
      bucket.set(currency, prev);
    }
    return [...bucket.entries()].map(([currency, stats]) => ({
      currency,
      amount: Math.round(stats.amount * 100) / 100,
      itemCount: stats.itemCount,
    }));
  });

  const hasMultipleCurrencies = computed(() => subtotalsByCurrency.value.length > 1);
  const subtotalCurrency = computed(
    () => subtotalsByCurrency.value[0]?.currency || 'CNY'
  );
  /** 主币种参考合计（向后兼容旧消费方；多币种场景请遍历 subtotalsByCurrency） */
  const estimatedSubtotal = computed(() => subtotalsByCurrency.value[0]?.amount ?? 0);

  const setSalespersonScope = (salespersonId: string | null) => {
    const normalized = salespersonId ? String(salespersonId).trim() : null;
    if (!normalized) {
      clearSalesPreorderBagSessionState();
      return;
    }
    if (currentScopeId === normalized) return;
    currentScopeId = normalized;
    refreshRequestId += 1;
    if (activeRefreshController) {
      activeRefreshController.abort();
      activeRefreshController = null;
    }
    items.value = loadBagFromStorage(normalized);
  };

  const addItem = (
    input: AddPreorderBagInput,
    mode: 'increment' | 'replace' = 'increment'
  ): { ok: boolean; reason?: string; item?: PreorderBagItem; isNew?: boolean } => {
    const productId = String(input.productId || '').trim();
    const variantId = String(input.variantId || '').trim();
    const productName = String(input.productName || '').trim();
    if (!productId || !variantId || !productName) {
      return { ok: false, reason: 'invalid_item' };
    }

    const key = makePreorderBagKey(productId, variantId);
    const deltaQty = clampQty(input.preorderQty, 1);
    const existingIndex = items.value.findIndex((entry) => entry.key === key);

    if (existingIndex >= 0) {
      const existing = items.value[existingIndex];
      const nextQty =
        mode === 'replace' ? deltaQty : clampQty(existing.preorderQty + deltaQty, 1);
      const updated: PreorderBagItem = {
        ...existing,
        productName,
        brand: input.brand !== undefined ? String(input.brand || '').trim() : existing.brand,
        series: input.series !== undefined ? String(input.series || '').trim() : existing.series,
        category:
          input.category !== undefined ? String(input.category || '').trim() : existing.category,
        sku: input.sku !== undefined ? String(input.sku || '').trim() : existing.sku,
        specLabel:
          input.specLabel !== undefined ? String(input.specLabel || '').trim() : existing.specLabel,
        color: input.color !== undefined ? String(input.color || '').trim() : existing.color,
        size: input.size !== undefined ? String(input.size || '').trim() : existing.size,
        material:
          input.material !== undefined ? String(input.material || '').trim() : existing.material,
        imageUrl: input.imageUrl !== undefined ? input.imageUrl : existing.imageUrl,
        unitPrice:
          input.unitPrice !== undefined
            ? normalizeOptionalPrice(input.unitPrice)
            : (existing.unitPrice ?? null),
        currency:
          input.currency !== undefined
            ? String(input.currency || 'CNY').trim().toUpperCase() || 'CNY'
            : existing.currency || 'CNY',
        availableStock:
          input.availableStock !== undefined
            ? clampNonNegativeInt(input.availableStock)
            : existing.availableStock,
        replenishmentQuantity:
          input.replenishmentQuantity !== undefined
            ? clampNonNegativeInt(input.replenishmentQuantity)
            : existing.replenishmentQuantity,
        preorderQty: nextQty,
        remark: input.remark !== undefined ? String(input.remark || '').trim() : existing.remark,
        stockSyncedAt: Date.now(),
        unavailable: Boolean(input.unavailable),
      };
      items.value.splice(existingIndex, 1, updated);
      lastAddedPulse.value += 1;
      persistBag();
      return { ok: true, item: updated, isNew: false };
    }

    if (items.value.length >= MAX_BAG_ITEMS) {
      return { ok: false, reason: 'bag_full' };
    }

    const created: PreorderBagItem = {
      key,
      productId,
      variantId,
      productName,
      brand: String(input.brand || '').trim(),
      series: String(input.series || '').trim(),
      category: String(input.category || '').trim(),
      sku: String(input.sku || '').trim(),
      specLabel: String(input.specLabel || '').trim(),
      color: String(input.color || '').trim(),
      size: String(input.size || '').trim(),
      material: String(input.material || '').trim(),
      imageUrl: input.imageUrl || null,
      unitPrice: normalizeOptionalPrice(input.unitPrice),
      currency: String(input.currency || 'CNY').trim().toUpperCase() || 'CNY',
      availableStock: clampNonNegativeInt(input.availableStock),
      replenishmentQuantity: clampNonNegativeInt(input.replenishmentQuantity),
      preorderQty: deltaQty,
      remark: String(input.remark || '').trim(),
      stockSyncedAt: Date.now(),
      unavailable: Boolean(input.unavailable),
    };

    items.value = [created, ...items.value];
    lastAddedPulse.value += 1;
    persistBag();
    return { ok: true, item: created, isNew: true };
  };

  const updateQty = (key: string, qty: number) => {
    const idx = items.value.findIndex((entry) => entry.key === key);
    if (idx < 0) return;
    items.value[idx] = {
      ...items.value[idx],
      preorderQty: clampQty(qty, 1),
    };
    persistBag();
  };

  const updateRemark = (key: string, remark: string) => {
    const idx = items.value.findIndex((entry) => entry.key === key);
    if (idx < 0) return;
    items.value[idx] = {
      ...items.value[idx],
      remark: String(remark || '').slice(0, 500),
    };
    persistBag();
  };

  const removeItem = (key: string): RemovedBagItemSnapshot | null => {
    const index = items.value.findIndex((entry) => entry.key === key);
    if (index < 0) return null;
    const removed = items.value[index];
    items.value = items.value.filter((entry) => entry.key !== key);
    persistBag();
    return { item: { ...removed }, index };
  };

  const restoreItem = (item: PreorderBagItem | null | undefined, index = 0): boolean => {
    if (!item?.key || items.value.length >= MAX_BAG_ITEMS) return false;
    if (items.value.some((entry) => entry.key === item.key)) return false;
    const clampedIndex = Math.max(0, Math.min(index, items.value.length));
    const next = [...items.value];
    next.splice(clampedIndex, 0, { ...item });
    items.value = next;
    lastAddedPulse.value += 1;
    persistBag();
    return true;
  };

  const removeUnavailableItems = (): number => {
    const before = items.value.length;
    if (before === 0) return 0;
    const filtered = items.value.filter((entry) => !entry.unavailable);
    const removedCount = before - filtered.length;
    if (removedCount > 0) {
      items.value = filtered;
      persistBag();
    }
    return removedCount;
  };

  const clearBag = () => {
    refreshRequestId += 1;
    if (activeRefreshController) {
      activeRefreshController.abort();
      activeRefreshController = null;
    }
    refreshingStock.value = false;
    items.value = [];
    persistBag();
  };

  const getItemQty = (productId: string, variantId: string): number => {
    if (!productId || !variantId) return 0;
    const key = makePreorderBagKey(productId, variantId);
    return items.value.find((entry) => entry.key === key)?.preorderQty || 0;
  };

  const openDrawer = () => {
    drawerOpen.value = true;
  };

  const closeDrawer = () => {
    drawerOpen.value = false;
  };

  const toggleDrawer = () => {
    drawerOpen.value = !drawerOpen.value;
  };

  const refreshLiveStocks = async (
    fetchProductDetail: (
      productId: string,
      options?: {
        includeOutOfStock?: boolean;
        storeId?: string | null;
        signal?: AbortSignal;
        concurrent?: boolean;
      }
    ) => Promise<BagProductDetailResponse>,
    options: RefreshLiveStocksOptions = {}
  ): Promise<boolean> => {
    if (items.value.length === 0 || typeof fetchProductDetail !== 'function') return false;

    if (activeRefreshController) {
      activeRefreshController.abort();
    }
    const localController = typeof AbortController !== 'undefined' ? new AbortController() : null;
    activeRefreshController = localController;

    const reqId = ++refreshRequestId;
    refreshingStock.value = true;
    lastRefreshFailedCount.value = 0;

    const signal = options.signal ?? localController?.signal;
    const storeId = options.storeId ?? null;

    try {
      const uniqueProductIds = [...new Set(items.value.map((item) => item.productId))];
      const detailMap = new Map<string, Record<string, unknown> | null>();
      const notFoundProductIds = new Set<string>();
      let failedCount = 0;

      // 分批并发 4 个请求同步实时现货，避免瞬时洪峰
      for (let i = 0; i < uniqueProductIds.length; i += 4) {
        if (signal?.aborted || reqId !== refreshRequestId) return false;
        const batch = uniqueProductIds.slice(i, i + 4);
        const results = await Promise.all(
          batch.map(async (pid) => {
            try {
              const raced = await raceWithAbort(
                fetchProductDetail(pid, {
                  includeOutOfStock: true,
                  ...(storeId ? { storeId } : {}),
                  ...(signal ? { signal } : {}),
                  concurrent: true,
                }),
                signal
              );
              if (raced.aborted) {
                return [pid, null, 0, true] as const;
              }
              const unwrapped = unwrapDetailResult(raced.value ?? null);
              return [pid, unwrapped.product, unwrapped.status, unwrapped.aborted] as const;
            } catch (err: unknown) {
              if (isAbortError(err)) {
                return [pid, null, 0, true] as const;
              }
              return [pid, null, extractHttpStatus(err), false] as const;
            }
          })
        );
        if (signal?.aborted || reqId !== refreshRequestId) return false;
        for (const [pid, data, status, aborted] of results) {
          if (aborted) continue;
          if (status === 404) {
            notFoundProductIds.add(pid);
            detailMap.set(pid, null);
          } else if (!data) {
            failedCount += 1;
            detailMap.set(pid, null);
          } else {
            detailMap.set(pid, data);
          }
        }
      }

      if (signal?.aborted || reqId !== refreshRequestId) return false;
      lastRefreshFailedCount.value = failedCount;

      const now = Date.now();
      items.value = items.value.map((item) => {
        if (notFoundProductIds.has(item.productId)) {
          return {
            ...item,
            unavailable: true,
            stockSyncedAt: now,
          };
        }

        const product = detailMap.get(item.productId);
        if (!product) return item;
        const variants = Array.isArray(product.variants)
          ? (product.variants as Array<Record<string, unknown>>)
          : [];
        const matched = variants.find((v) => String(v?.id || '') === item.variantId);
        if (!matched) {
          return {
            ...item,
            unavailable: true,
            stockSyncedAt: now,
          };
        }

        const dimMap = (product.dimension_map || {}) as Record<string, string>;
        const spec = extractVariantSpecFields(matched.options_values, dimMap);
        const rawImage =
          matched.primaryImage ||
          matched.image_id ||
          (Array.isArray(product.images) ? product.images[0] : null);
        const resolvedImg = rawImage ? resolveSalesImageUrl(String(rawImage)) : item.imageUrl;

        // 当服务端显式下发价格字段（包括 null）时以最新权威值为准，避免后台隐藏标价后仍残留旧价格
        const hasAuthoritativePrice =
          'price' in matched || 'price' in product;
        const syncedPrice = hasAuthoritativePrice
          ? normalizeOptionalPrice(matched.price ?? product.price ?? null)
          : (item.unitPrice ?? null);
        const syncedCurrency =
          String(matched.currency || product.currency || item.currency || 'CNY')
            .trim()
            .toUpperCase() || 'CNY';

        return {
          ...item,
          productName: String(product.name || item.productName),
          brand: String(product.brand || item.brand),
          series: String(product.series || item.series),
          category: String(product.category || item.category),
          sku: String(matched.sku || item.sku),
          color: spec.color || item.color,
          size: spec.size || item.size,
          material: spec.material || item.material,
          specLabel: spec.specLabel || item.specLabel,
          imageUrl: resolvedImg || item.imageUrl,
          unitPrice: syncedPrice,
          currency: syncedCurrency,
          availableStock: clampNonNegativeInt(
            matched.available_quantity ?? matched.stock_quantity ?? 0
          ),
          replenishmentQuantity: clampNonNegativeInt(matched.replenishment_quantity ?? 0),
          stockSyncedAt: now,
          unavailable: false,
        };
      });
      persistBag();
      return true;
    } finally {
      if (activeRefreshController === localController) {
        activeRefreshController = null;
      }
      if (reqId === refreshRequestId) {
        refreshingStock.value = false;
      }
    }
  };

  const toOrderLinesPayload = (orderDeadline = ''): SalesOrderLinePayload[] =>
    items.value
      .filter((item) => !item.unavailable)
      .map((item) => ({
        name: item.productName,
        brand: item.brand,
        category: item.category,
        series: item.series,
        sku: item.sku,
        size: item.size,
        color: item.color,
        material: item.material,
        remark: item.remark,
        deadline: String(orderDeadline || '').trim(),
        quantity: clampQty(item.preorderQty, 1),
        productId: item.productId,
        variantId: item.variantId,
        stockSnapshot: clampNonNegativeInt(item.availableStock),
      }));

  return {
    items,
    drawerOpen,
    refreshingStock,
    lastRefreshFailedCount,
    lastAddedPulse,
    itemCount,
    totalPreorderQty,
    inStockLineCount,
    outOfStockLineCount,
    unavailableCount,
    hasUnavailableItems,
    pricedItemCount,
    estimatedSubtotal,
    subtotalCurrency,
    subtotalsByCurrency,
    hasMultipleCurrencies,
    setSalespersonScope,
    addItem,
    updateQty,
    updateRemark,
    removeItem,
    removeUnavailableItems,
    restoreItem,
    clearBag,
    getItemQty,
    openDrawer,
    closeDrawer,
    toggleDrawer,
    refreshLiveStocks,
    toOrderLinesPayload,
  };
}

/** 仅供单元测试重置模块单例状态 */
export function _resetSalesPreorderBagForTest() {
  if (activeRefreshController) {
    activeRefreshController.abort();
    activeRefreshController = null;
  }
  items.value = [];
  drawerOpen.value = false;
  refreshingStock.value = false;
  lastRefreshFailedCount.value = 0;
  lastAddedPulse.value = 0;
  currentScopeId = null;
  refreshRequestId = 0;
}
