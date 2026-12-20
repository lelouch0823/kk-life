import { STORAGE_KEYS } from '../config/api';
import { fetchSalesProductDetail } from '../services/sales/products';
import { resolveMediaUrl, stripMediaAccessToken } from '../services/media/index';
import {
  formatCurrencyAmount,
  formatEditorialPrice,
  resolveStockBadge,
  type StatusMeta,
} from '../utils/editorial';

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
  priceText: string;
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

function sanitizeStoredBagItem(raw: unknown): PreorderBagItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const productId = String(r.productId || '').trim();
  const variantId = String(r.variantId || '').trim();
  if (!productId || !variantId) return null;

  const qtyNum = Number(r.quantity);
  const quantity = Number.isFinite(qtyNum) ? Math.max(1, Math.min(99999, Math.floor(qtyNum))) : 1;
  const rawPrice = r.price !== null && r.price !== undefined && r.price !== '' ? Number(r.price) : null;
  const price = rawPrice !== null && Number.isFinite(rawPrice) && rawPrice > 0 ? rawPrice : null;
  const currency = String(r.currency || 'CNY').trim().toUpperCase() || 'CNY';
  const availNum = Number(r.availableQuantity);
  const availableQuantity = Number.isFinite(availNum) ? Math.max(0, Math.floor(availNum)) : 0;
  const repNum = Number(r.replenishmentQuantity);
  const replenishmentQuantity = Number.isFinite(repNum) ? Math.max(0, Math.floor(repNum)) : 0;
  const imageRaw = stripMediaAccessToken(String(r.imageRaw || ''));

  return {
    key: `${productId}:${variantId}`,
    productId,
    variantId,
    name: String(r.name || '未命名商品'),
    brand: String(r.brand || ''),
    series: String(r.series || ''),
    category: String(r.category || ''),
    sku: String(r.sku || ''),
    specLabel: String(r.specLabel || ''),
    imageRaw,
    imageUrl: resolveMediaUrl(imageRaw),
    price,
    currency,
    priceText: formatEditorialPrice(price, currency)?.fullText || '',
    quantity,
    remark: String(r.remark || '').slice(0, 500),
    availableQuantity,
    replenishmentQuantity,
    stockBadge: resolveStockBadge(availableQuantity),
    unavailable: Boolean(r.unavailable),
    addedAt: Number.isFinite(Number(r.addedAt)) ? Number(r.addedAt) : Date.now(),
  };
}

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
      priceText: formatEditorialPrice(item.price, item.currency)?.fullText || '',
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
    if (Array.isArray(raw)) {
      const dedup = new Set<string>();
      const cleanedItems: PreorderBagItem[] = [];
      for (const entry of raw) {
        const safe = sanitizeStoredBagItem(entry);
        if (safe && !dedup.has(safe.key)) {
          dedup.add(safe.key);
          cleanedItems.push(safe);
          if (cleanedItems.length >= MAX_PREORDER_BAG_ITEMS) break;
        }
      }
      items = cleanedItems;
    } else {
      items = [];
    }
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
  unavailable?: boolean;
}

export function addToPreorderBag(input: AddBagInput): { ok: boolean; error?: string; totalQuantity: number } {
  const productId = String(input.productId || '').trim();
  const variantId = String(input.variantId || '').trim();
  if (!productId || !variantId) {
    return { ok: false, error: '商品规格信息无效', totalQuantity: computeState().totalQuantity };
  }

  const key = `${productId}:${variantId}`;
  const addQty = Math.max(1, Math.min(99999, Math.floor(Number(input.quantity || 1))));
  const cleanImageRaw = input.imageRaw ? stripMediaAccessToken(input.imageRaw) : '';
  const existingIdx = items.findIndex((i) => i.key === key);

  if (existingIdx >= 0) {
    const current = items[existingIdx];
    const nextPrice = input.price !== undefined ? input.price : current.price;
    const nextCurrency = input.currency || current.currency;
    items[existingIdx] = {
      ...current,
      quantity: Math.min(99999, current.quantity + addQty),
      name: input.name || current.name,
      sku: input.sku || current.sku,
      specLabel: input.specLabel || current.specLabel,
      imageRaw: cleanImageRaw || current.imageRaw,
      price: nextPrice,
      currency: nextCurrency,
      priceText: formatEditorialPrice(nextPrice, nextCurrency)?.fullText || '',
      availableQuantity:
        input.availableQuantity !== undefined ? input.availableQuantity : current.availableQuantity,
      replenishmentQuantity:
        input.replenishmentQuantity !== undefined
          ? input.replenishmentQuantity
          : current.replenishmentQuantity,
      unavailable: Boolean(input.unavailable),
    };
  } else {
    if (items.length >= MAX_PREORDER_BAG_ITEMS) {
      return {
        ok: false,
        error: `预订袋最多同时添加 ${MAX_PREORDER_BAG_ITEMS} 款商品`,
        totalQuantity: computeState().totalQuantity,
      };
    }
    const avail = Math.max(0, Number(input.availableQuantity || 0));
    const price = input.price ?? null;
    const currency = input.currency || 'CNY';
    items = [
      {
        key,
        productId,
        variantId,
        name: input.name,
        brand: input.brand || '',
        series: input.series || '',
        category: input.category || '',
        sku: input.sku || '',
        specLabel: input.specLabel || '',
        imageRaw: cleanImageRaw,
        imageUrl: resolveMediaUrl(cleanImageRaw),
        price,
        currency,
        priceText: formatEditorialPrice(price, currency)?.fullText || '',
        quantity: addQty,
        remark: (input.remark || '').slice(0, 500),
        availableQuantity: avail,
        replenishmentQuantity: Math.max(0, Number(input.replenishmentQuantity || 0)),
        stockBadge: resolveStockBadge(avail),
        unavailable: Boolean(input.unavailable),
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
