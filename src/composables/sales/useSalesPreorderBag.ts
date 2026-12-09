import { computed, ref } from 'vue';
import { parseJsonObject } from '@/utils/json';
import { resolveSalesImageUrl } from '@/utils/sales-editorial';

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
  /** 若刷新时发现该规格已下架/归档，标记提示用户移除 */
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
  availableStock?: number;
  replenishmentQuantity?: number;
  preorderQty?: number;
  remark?: string;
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

// 模块级单例状态（与 useAuth / useNotifications 一致）
const items = ref<PreorderBagItem[]>([]);
const drawerOpen = ref(false);
const refreshingStock = ref(false);
const lastAddedPulse = ref(0);
let currentScopeId: string | null = null;
let refreshRequestId = 0;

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
    availableStock: clampNonNegativeInt(obj.availableStock),
    replenishmentQuantity: clampNonNegativeInt(obj.replenishmentQuantity),
    preorderQty: clampQty(obj.preorderQty, 1),
    remark: String(obj.remark || '').trim(),
    stockSyncedAt: Number(obj.stockSyncedAt || Date.now()),
    unavailable: Boolean(obj.unavailable),
  };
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
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return [];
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
  const itemCount = computed(() => items.value.length);
  const totalPreorderQty = computed(() =>
    items.value.reduce((sum, item) => sum + clampQty(item.preorderQty, 1), 0)
  );
  const inStockLineCount = computed(
    () => items.value.filter((item) => item.availableStock > 0).length
  );
  const outOfStockLineCount = computed(
    () => items.value.filter((item) => item.availableStock <= 0).length
  );
  const hasUnavailableItems = computed(() => items.value.some((item) => item.unavailable));

  const setSalespersonScope = (salespersonId: string | null) => {
    const normalized = salespersonId ? String(salespersonId).trim() : null;
    if (!normalized) {
      currentScopeId = null;
      items.value = [];
      drawerOpen.value = false;
      refreshingStock.value = false;
      return;
    }
    if (currentScopeId === normalized) return;
    currentScopeId = normalized;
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
        unavailable: false,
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
      availableStock: clampNonNegativeInt(input.availableStock),
      replenishmentQuantity: clampNonNegativeInt(input.replenishmentQuantity),
      preorderQty: deltaQty,
      remark: String(input.remark || '').trim(),
      stockSyncedAt: Date.now(),
      unavailable: false,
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

  const removeItem = (key: string) => {
    items.value = items.value.filter((entry) => entry.key !== key);
    persistBag();
  };

  const clearBag = () => {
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
      options?: { includeOutOfStock?: boolean }
    ) => Promise<Record<string, unknown> | null>
  ): Promise<boolean> => {
    if (items.value.length === 0 || typeof fetchProductDetail !== 'function') return false;
    const reqId = ++refreshRequestId;
    refreshingStock.value = true;

    try {
      const uniqueProductIds = [...new Set(items.value.map((item) => item.productId))];
      const detailMap = new Map<string, Record<string, unknown> | null>();

      // 分批并发 4 个请求同步实时现货，避免瞬时洪峰
      for (let i = 0; i < uniqueProductIds.length; i += 4) {
        const batch = uniqueProductIds.slice(i, i + 4);
        const results = await Promise.all(
          batch.map(async (pid) => {
            try {
              const data = await fetchProductDetail(pid, { includeOutOfStock: true });
              return [pid, data] as const;
            } catch {
              return [pid, null] as const;
            }
          })
        );
        if (reqId !== refreshRequestId) return false;
        for (const [pid, data] of results) {
          detailMap.set(pid, data);
        }
      }

      if (reqId !== refreshRequestId) return false;
      const now = Date.now();
      items.value = items.value.map((item) => {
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
    lastAddedPulse,
    itemCount,
    totalPreorderQty,
    inStockLineCount,
    outOfStockLineCount,
    hasUnavailableItems,
    setSalespersonScope,
    addItem,
    updateQty,
    updateRemark,
    removeItem,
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
  items.value = [];
  drawerOpen.value = false;
  refreshingStock.value = false;
  lastAddedPulse.value = 0;
  currentScopeId = null;
  refreshRequestId = 0;
}
