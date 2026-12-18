import { STORAGE_KEYS } from '../config/api';
import { fetchSalesProductDetail } from '../services/sales/products';
import { resolveMediaUrl } from '../services/media/index';
import { formatCurrencyAmount, resolveStockBadge, type StatusMeta } from '../utils/editorial';

export const MAX_PREORDER_BAG_ITEMS = 50;
const STALE_REFRESH_MS = 30 * 1000;

export interface PreorderBagItem {
  key: string; // `${productId}:${variantId}`
  productId: string;
  variantId: string;
  name: string;
  brand: string;
  series: string;
  category: string;
  sku: string;
  specLabel: string;
  imageRaw: string;
  imageUrl: string;
  price: number | null;
  currency: string;
  quantity: number;
  remark: string;
  availableQuantity: number;
  replenishmentQuantity: number;
  stockBadge: StatusMeta;
  unavailable: boolean;
  addedAt: number;
}

export interface BagDraft {
  deadline: string;
  remark: string;
}

export interface BagCurrencySummary {
  currency: string;
  amount: number;
  formatted: string;
}

export interface PreorderBagState {
  scopeId: string | null;
  items: PreorderBagItem[];
  totalLines: number;
  activeLines: number;
  totalQuantity: number;
  currencySummaries: BagCurrencySummary[];
  refreshing: boolean;
  lastSyncedAt: number;
  undoItem: PreorderBagItem | null;
}

type BagListener = (state: PreorderBagState) => void;

const listeners = new Set<BagListener>();
let scopeId: string | null = null;
let items: PreorderBagItem[] = [];
let refreshing = false;
let lastSyncedAt = 0;
let undoItem: PreorderBagItem | null = null;
let undoTimer: ReturnType<typeof setTimeout> | null = null;
let bagEpoch = 0;

function computeState(): PreorderBagState {
  const activeItems = items.filter((i) => !i.unavailable);
  const totalQuantity = activeItems.reduce((sum, item) => sum + item.quantity, 0);
  const totalsByCurrency = new Map<string, number>();

  for (const item of activeItems) {
    if (typeof item.price === 'number' && Number.isFinite(item.price) && item.price > 0) {
      const code = (item.currency || 'CNY').toUpperCase();
      totalsByCurrency.set(code, (totalsByCurrency.get(code) || 0) + item.price * item.quantity);
    }
  }

  const currencySummaries: BagCurrencySummary[] = Array.from(totalsByCurrency.entries()).map(
    ([currency, amount]) => ({
      currency,
      amount,
      formatted: formatCurrencyAmount(amount, currency),
    })
  );

  return {
    scopeId,
    items: items.map((item) => ({
      ...item,
      imageUrl: resolveMediaUrl(item.imageRaw),
      stockBadge: resolveStockBadge(item.availableQuantity),
    })),
    totalLines: items.length,
    activeLines: activeItems.length,
    totalQuantity,
    currencySummaries,
    refreshing,
    lastSyncedAt,
    undoItem,
  };
}

function emit(): void {
  const snapshot = computeState();
  listeners.forEach((fn) => {
    try {
      fn(snapshot);
    } catch {
      // ignore
    }
  });
}

function persist(): void {
  if (!scopeId) return;
  try {
    wx.setStorageSync(`${STORAGE_KEYS.BAG_PREFIX}${scopeId}`, items);
  } catch {
    // ignore storage quota errors
  }
}

function clearUndoTimer(): void {
  if (undoTimer) {
    clearTimeout(undoTimer);
    undoTimer = null;
  }
}

export function getPreorderBagState(): PreorderBagState {
  return computeState();
}

export function subscribePreorderBag(listener: BagListener): () => void {
  listeners.add(listener);
  listener(computeState());
  return () => {
    listeners.delete(listener);
  };
}

export function setPreorderBagScope(salespersonId: string | null | undefined): void {
  const clean = String(salespersonId || '').trim() || null;
  if (clean === scopeId) return;

  bagEpoch += 1;
  clearUndoTimer();
  undoItem = null;
  refreshing = false;
  lastSyncedAt = 0;
  scopeId = clean;

  if (!clean) {
    items = [];
    emit();
    return;
  }

  try {
    const raw = wx.getStorageSync(`${STORAGE_KEYS.BAG_PREFIX}${clean}`);
    items = Array.isArray(raw) ? (raw as PreorderBagItem[]).slice(0, MAX_PREORDER_BAG_ITEMS) : [];
  } catch {
    items = [];
  }
  emit();
}

export function clearPreorderBagMemory(): void {
  bagEpoch += 1;
  clearUndoTimer();
  undoItem = null;
  refreshing = false;
  lastSyncedAt = 0;
  scopeId = null;
  items = [];
  emit();
}

export interface AddBagInput {
  productId: string;
  variantId: string;
  name: string;
  brand?: string;
  series?: string;
  category?: string;
  sku?: string;
  specLabel?: string;
  imageRaw?: string;
  price?: number | null;
  currency?: string;
  quantity?: number;
  remark?: string;
  availableQuantity?: number;
  replenishmentQuantity?: number;
}

export function addToPreorderBag(input: AddBagInput): { ok: boolean; error?: string; totalQuantity: number } {
  const key = `${input.productId}:${input.variantId}`;
  const addQty = Math.max(1, Math.min(99999, Math.floor(Number(input.quantity || 1))));
  const existingIdx = items.findIndex((i) => i.key === key);

  if (existingIdx >= 0) {
    const current = items[existingIdx];
    items[existingIdx] = {
      ...current,
      quantity: Math.min(99999, current.quantity + addQty),
      name: input.name || current.name,
      sku: input.sku || current.sku,
      specLabel: input.specLabel || current.specLabel,
      imageRaw: input.imageRaw || current.imageRaw,
      price: input.price !== undefined ? input.price : current.price,
      currency: input.currency || current.currency,
      availableQuantity:
        input.availableQuantity !== undefined ? input.availableQuantity : current.availableQuantity,
      replenishmentQuantity:
        input.replenishmentQuantity !== undefined
          ? input.replenishmentQuantity
          : current.replenishmentQuantity,
      unavailable: false,
    };
  } else {
    if (items.length >= MAX_PREORDER_BAG_ITEMS) {
      return {
        ok: false,
        error: `预订袋最多同时添加 ${MAX_PREORDER_BAG_ITEMS} 款商品`,
        totalQuantity: computeState().totalQuantity,
      };
    }
    const avail = Number(input.availableQuantity || 0);
    items = [
      {
        key,
        productId: input.productId,
        variantId: input.variantId,
        name: input.name,
        brand: input.brand || '',
        series: input.series || '',
        category: input.category || '',
        sku: input.sku || '',
        specLabel: input.specLabel || '',
        imageRaw: input.imageRaw || '',
        imageUrl: resolveMediaUrl(input.imageRaw || ''),
        price: input.price ?? null,
        currency: input.currency || 'CNY',
        quantity: addQty,
        remark: input.remark || '',
        availableQuantity: avail,
        replenishmentQuantity: Number(input.replenishmentQuantity || 0),
        stockBadge: resolveStockBadge(avail),
        unavailable: false,
        addedAt: Date.now(),
      },
      ...items,
    ];
  }

  persist();
  emit();
  return { ok: true, totalQuantity: computeState().totalQuantity };
}

export function batchApplyToPreorderBag(
  entries: AddBagInput[],
  mode: 'append' | 'replace' = 'append'
): { addedCount: number; skippedCount: number } {
  if (mode === 'replace') {
    items = [];
  }
  let addedCount = 0;
  let skippedCount = 0;
  for (const entry of entries) {
    const res = addToPreorderBag(entry);
    if (res.ok) addedCount += 1;
    else skippedCount += 1;
  }
  return { addedCount, skippedCount };
}

export function updateBagItemQuantity(key: string, quantity: number): void {
  const safeQty = Math.max(1, Math.min(99999, Math.floor(Number(quantity || 1))));
  items = items.map((i) => (i.key === key ? { ...i, quantity: safeQty } : i));
  persist();
  emit();
}

export function updateBagItemRemark(key: string, remark: string): void {
  items = items.map((i) => (i.key === key ? { ...i, remark: remark.slice(0, 500) } : i));
  persist();
  emit();
}

export function removeBagItemWithUndo(key: string): void {
  const target = items.find((i) => i.key === key);
  if (!target) return;
  items = items.filter((i) => i.key !== key);
  undoItem = target;
  clearUndoTimer();
  undoTimer = setTimeout(() => {
    undoItem = null;
    undoTimer = null;
    emit();
  }, 5000);
  persist();
  emit();
}

export function undoRemoveBagItem(): void {
  if (!undoItem) return;
  clearUndoTimer();
  const restored = undoItem;
  undoItem = null;
  if (!items.some((i) => i.key === restored.key) && items.length < MAX_PREORDER_BAG_ITEMS) {
    items = [restored, ...items];
    persist();
  }
  emit();
}

export function clearPreorderBag(): void {
  clearUndoTimer();
  undoItem = null;
  items = [];
  persist();
  emit();
}

export function isVariantInBag(productId: string, variantId: string): PreorderBagItem | null {
  const key = `${productId}:${variantId}`;
  return items.find((i) => i.key === key) || null;
}

export async function refreshBagStock(options: { force?: boolean; storeId?: string | null } = {}): Promise<void> {
  if (items.length === 0 || refreshing) return;
  if (!options.force && lastSyncedAt > 0 && Date.now() - lastSyncedAt < STALE_REFRESH_MS) {
    return;
  }

  const startEpoch = bagEpoch;
  refreshing = true;
  emit();

  try {
    const productIds = Array.from(new Set(items.map((i) => i.productId)));
    const detailMap = new Map<string, { missing: boolean; detail: Awaited<ReturnType<typeof fetchSalesProductDetail>>['data'] }>();

    // 每批 4 款并发刷新，控制小程序并发连接占用
    for (let i = 0; i < productIds.length; i += 4) {
      const chunk = productIds.slice(i, i + 4);
      const results = await Promise.all(
        chunk.map((pid) =>
          fetchSalesProductDetail(pid, { includeOutOfStock: true, storeId: options.storeId })
        )
      );
      if (startEpoch !== bagEpoch) return;
      chunk.forEach((pid, idx) => {
        const res = results[idx];
        detailMap.set(pid, {
          missing: res.status === 404,
          detail: res.ok ? res.data : null,
        });
      });
    }

    if (startEpoch !== bagEpoch) return;

    items = items.map((item) => {
      const fetched = detailMap.get(item.productId);
      if (!fetched) return item;
      if (fetched.missing) {
        return { ...item, unavailable: true };
      }
      if (!fetched.detail) return item;
      const variant = fetched.detail.variants.find((v) => v.id === item.variantId);
      if (!variant || variant.status !== 'active') {
        return { ...item, unavailable: true };
      }
      return {
        ...item,
        name: fetched.detail.name || item.name,
        brand: fetched.detail.brand || item.brand,
        sku: variant.sku || item.sku,
        specLabel: variant.specLabel || item.specLabel,
        imageRaw: variant.primaryImage || item.imageRaw,
        price: variant.price ?? fetched.detail.price ?? item.price,
        currency: fetched.detail.currency || item.currency,
        availableQuantity: variant.availableQuantity,
        replenishmentQuantity: variant.replenishmentQuantity,
        unavailable: false,
      };
    });

    lastSyncedAt = Date.now();
    persist();
  } finally {
    if (startEpoch === bagEpoch) {
      refreshing = false;
      emit();
    }
  }
}

export function loadBagDraft(): BagDraft {
  if (!scopeId) return { deadline: '', remark: '' };
  try {
    const raw = wx.getStorageSync(`${STORAGE_KEYS.BAG_DRAFT_PREFIX}${scopeId}`);
    if (raw && typeof raw === 'object') {
      const r = raw as Partial<BagDraft>;
      return { deadline: String(r.deadline || ''), remark: String(r.remark || '') };
    }
  } catch {
    // ignore
  }
  return { deadline: '', remark: '' };
}

export function saveBagDraft(draft: BagDraft): void {
  if (!scopeId) return;
  try {
    wx.setStorageSync(`${STORAGE_KEYS.BAG_DRAFT_PREFIX}${scopeId}`, draft);
  } catch {
    // ignore
  }
}

export function clearBagDraft(): void {
  if (!scopeId) return;
  try {
    wx.removeStorageSync(`${STORAGE_KEYS.BAG_DRAFT_PREFIX}${scopeId}`);
  } catch {
    // ignore
  }
}
