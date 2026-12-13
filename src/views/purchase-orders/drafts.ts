// 从 utils 重新导出，保持向后兼容
export {
  normalizeReceiptQty,
  normalizeDecimal,
  normalizeNullableDecimal,
} from '@/utils/purchase-order-constraints';
export { getSuggestionOrderIds } from '@/utils/purchase-order-request';

import {
  MAX_PURCHASE_ORDER_QUANTITY,
  normalizeReceiptQty,
} from '@/utils/purchase-order-constraints';

function isInvalidNonNegativeInt(raw: unknown): boolean {
  if (raw === '' || raw === null || raw === undefined) return false;
  const numeric = typeof raw === 'number' ? raw : Number(raw);
  return (
    !Number.isFinite(numeric) ||
    !Number.isInteger(numeric) ||
    numeric < 0 ||
    numeric > MAX_PURCHASE_ORDER_QUANTITY
  );
}

export function isReceiptDraftInvalid(entry: Record<string, unknown> = {}): boolean {
  if (isInvalidNonNegativeInt(entry.received_qty)) return true;
  return normalizeReceiptQty(entry.received_qty) > Number(entry.max_receivable || 0);
}

export function isShortageDraftInvalid(entry: Record<string, unknown> = {}): boolean {
  if (isInvalidNonNegativeInt(entry.close_qty)) return true;
  return normalizeReceiptQty(entry.close_qty) > Number(entry.max_closable || 0);
}

export const buildSuggestionVariantLabel = (variantOptions: Record<string, unknown> = {}): string =>
  Object.values(variantOptions || {})
    .map((value) => String(value || '').trim())
    .filter(Boolean)
    .join(' / ');

export const buildSuggestionMeta = (suggestion: Record<string, unknown>): string => {
  const sku = String(suggestion?.sku || '').trim();
  const brand = String(suggestion?.brand || '').trim();
  return [sku || '-', brand || '-'].join(' · ');
};
