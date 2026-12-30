import { inferAdminFeatureKeyFromPath } from '@/config/admin-features';

export function normalizeString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim();
  return normalized || null;
}

export function inferCurrentView(routePath: string = ''): string {
  return inferAdminFeatureKeyFromPath(routePath);
}

export function inferAIEntityContext({
  view,
  params = {},
  query = {},
}: { view?: string; params?: Record<string, unknown>; query?: Record<string, unknown> } = {}): {
  selectedId: string | null;
  selectedType: string | null;
} {
  const variantId = normalizeString(query.variantId);
  if (variantId) return { selectedId: variantId, selectedType: 'variant' };

  const productId = normalizeString(query.productId);
  if (productId) return { selectedId: productId, selectedType: 'product' };

  const orderId = normalizeString(query.orderId);
  if (orderId) return { selectedId: orderId, selectedType: 'order' };

  const customerId = normalizeString(query.customerId);
  if (customerId) return { selectedId: customerId, selectedType: 'customer' };

  const stocktakeId = normalizeString(query.stocktakeId);
  if (stocktakeId) return { selectedId: stocktakeId, selectedType: 'stocktake' };

  const transferId = normalizeString(query.transferId);
  if (transferId) return { selectedId: transferId, selectedType: 'store_transfer' };

  const storeId = normalizeString(query.storeId);
  if (storeId) return { selectedId: storeId, selectedType: 'store' };

  const purchaseOrderId = normalizeString(query.purchaseOrderId);
  if (purchaseOrderId) return { selectedId: purchaseOrderId, selectedType: 'purchase_order' };

  const id = normalizeString(params.id) || normalizeString(query.id);
  if (!id) return { selectedId: null, selectedType: null };

  if (view === 'orders') return { selectedId: id, selectedType: 'order' };
  if (view === 'products') return { selectedId: id, selectedType: 'product' };
  if (view === 'customers') return { selectedId: id, selectedType: 'customer' };
  if (view === 'goods-overview') return { selectedId: id, selectedType: 'variant' };
  if (view === 'stocktakes') return { selectedId: id, selectedType: 'stocktake' };
  if (view === 'stores') return { selectedId: id, selectedType: 'store' };
  return { selectedId: id, selectedType: null };
}
