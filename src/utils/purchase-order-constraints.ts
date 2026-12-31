/**
 * 前端采购单数量约束与数值归一化入口 —— 复用 `shared/utils/purchase-order-constraints.js` 单一真源，
 * 并在前端入口补充严格正整数与上限预检（拦截小数/负数/0/超 99999，防止透传撞后端 Zod 400）。
 */
import {
  getSuggestedOrderQuantity as sharedGetSuggestedOrderQuantity,
  validateOrderQuantity as sharedValidateOrderQuantity,
  normalizeDecimal as sharedNormalizeDecimal,
  normalizeNullableDecimal as sharedNormalizeNullableDecimal,
  normalizeReceiptQty as sharedNormalizeReceiptQty,
} from '../../shared/utils/purchase-order-constraints.js';

export interface OrderConstraints {
  moq?: unknown;
  orderStep?: unknown;
  packSize?: unknown;
}

export interface OrderQuantityValidationResult {
  valid: boolean;
  reason: string;
  suggestedQuantity: number | null;
}

export const MAX_PURCHASE_ORDER_QUANTITY = 99999;

export function getSuggestedOrderQuantity(
  requestedQty: unknown,
  constraints: OrderConstraints = {}
): number | null {
  const value = sharedGetSuggestedOrderQuantity(requestedQty, constraints);
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function validateOrderQuantity(
  quantity: unknown,
  constraints: OrderConstraints = {}
): OrderQuantityValidationResult {
  const numeric = typeof quantity === 'string' && quantity.trim() === '' ? Number.NaN : Number(quantity);
  if (
    !Number.isFinite(numeric) ||
    !Number.isInteger(numeric) ||
    numeric < 1 ||
    numeric > MAX_PURCHASE_ORDER_QUANTITY
  ) {
    const clamped = Number.isFinite(numeric)
      ? Math.min(MAX_PURCHASE_ORDER_QUANTITY, Math.max(1, Math.ceil(numeric)))
      : 1;
    return {
      valid: false,
      reason: `数量必须为 1–${MAX_PURCHASE_ORDER_QUANTITY} 的正整数`,
      suggestedQuantity: getSuggestedOrderQuantity(clamped, constraints),
    };
  }

  const sharedResult = sharedValidateOrderQuantity(numeric, constraints);
  return {
    valid: Boolean(sharedResult.valid),
    reason: String(sharedResult.reason || ''),
    suggestedQuantity:
      typeof sharedResult.suggestedQuantity === 'number' ? sharedResult.suggestedQuantity : null,
  };
}

/** 将值转为有限数字，非有限时返回 fallback */
export function normalizeDecimal(value: unknown, fallback: number = 0): number {
  return sharedNormalizeDecimal(value, fallback);
}

/** 将值转为有限数字或 null（空值返回 null） */
export function normalizeNullableDecimal(value: unknown): number | null {
  return sharedNormalizeNullableDecimal(value);
}

/** 将值转为非负整数（收货数量专用） */
export function normalizeReceiptQty(value: unknown): number {
  return sharedNormalizeReceiptQty(value);
}
