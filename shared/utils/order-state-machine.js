/**
 * 跨前后端共享订单状态机与行/履约投影单一真源
 * 严格保持纯净，严禁导入 functions/ 或 src/。
 */

import { toNonNegativeInt } from './number.js';

export const ORDER_STATUS_ALIASES = Object.freeze({
  delivered: 'fulfilled',
});

export const ORDER_CANONICAL_STATUSES = Object.freeze([
  'pending',
  'confirmed',
  'rejected',
  'production',
  'shipping',
  'arrived',
  'fulfilled',
  'void',
]);

export const ORDER_ALL_STATUSES = Object.freeze([
  'pending',
  'confirmed',
  'rejected',
  'production',
  'shipping',
  'arrived',
  'fulfilled',
  'delivered',
  'void',
]);

export const ORDER_STATUS_TRANSITIONS = Object.freeze({
  pending: ['confirmed', 'rejected', 'void'],
  confirmed: ['production', 'fulfilled', 'rejected', 'void'],
  production: ['shipping', 'fulfilled', 'rejected', 'void'],
  shipping: ['arrived', 'fulfilled', 'void'],
  arrived: ['fulfilled', 'void'],
  fulfilled: ['void'],
  rejected: ['pending', 'void'],
  void: ['pending'],
});

export const ORDER_RESERVATION_ACTIVE_STATUS_LIST = Object.freeze([
  'confirmed',
  'production',
  'shipping',
  'arrived',
]);

export const ORDER_RESERVATION_ACTIVE_STATUSES = new Set(ORDER_RESERVATION_ACTIVE_STATUS_LIST);

export const ORDER_TERMINAL_STATUSES = Object.freeze(['fulfilled', 'void', 'rejected']);
export const ORDER_TERMINAL_STATUS_SET = new Set(ORDER_TERMINAL_STATUSES);

export const ORDER_HIGH_RISK_STATUSES = Object.freeze(['fulfilled', 'delivered', 'void']);
export const INVALID_ORDER_STATUS_TRANSITION_ERROR = 'invalid order status transition';

export function normalizeOrderStatus(status) {
  if (!status) return '';
  const normalized = String(status).trim().toLowerCase();
  return ORDER_STATUS_ALIASES[normalized] || normalized;
}

export function getAllowedOrderTransitions(fromStatus) {
  const normalizedStatus = normalizeOrderStatus(fromStatus);
  if (!normalizedStatus) return [];
  return ORDER_STATUS_TRANSITIONS[normalizedStatus] || [];
}

export function canTransitionOrderStatus(fromStatus, toStatus) {
  if (!fromStatus || !toStatus) return false;
  const normalizedFromStatus = normalizeOrderStatus(fromStatus);
  const normalizedToStatus = normalizeOrderStatus(toStatus);
  if (normalizedFromStatus === normalizedToStatus) return true;
  return getAllowedOrderTransitions(normalizedFromStatus).includes(normalizedToStatus);
}

export function assertOrderStatusTransition(fromStatus, toStatus, options = {}) {
  const { forceStatusTransition = false } = options;
  if (forceStatusTransition) return true;
  if (!canTransitionOrderStatus(fromStatus, toStatus)) {
    throw new Error(INVALID_ORDER_STATUS_TRANSITION_ERROR);
  }
  return true;
}

export function isHighRiskOrderStatus(status) {
  return ORDER_HIGH_RISK_STATUSES.includes(normalizeOrderStatus(status));
}

export function hasForceStatusPermission(permissions = []) {
  return Array.isArray(permissions) && permissions.includes('admin:full');
}

/**
 * 推导单条订单行的进度展示态（全仓单一真源，前后端与仓储共用）
 *
 * @param {object} [line]
 * @returns {'cancelled'|'completed'|'partially_shipped'|'ready'|'partially_received'|'fully_procured'|'partially_procured'|'unprocured'}
 */
export function projectOrderLineStatus(line = {}) {
  const ordered = toNonNegativeInt(
    line.orderedQuantity ?? line.ordered_quantity ?? line.ordered_qty ?? line.quantity
  );
  const procured = toNonNegativeInt(
    line.procuredQuantity ?? line.procured_quantity ?? line.procured_qty
  );
  const received = toNonNegativeInt(
    line.receivedQuantity ?? line.received_quantity ?? line.received_qty
  );
  const shipped = toNonNegativeInt(
    line.shippedQuantity ?? line.shipped_quantity ?? line.shipped_qty
  );
  const cancelled = toNonNegativeInt(
    line.cancelledQuantity ?? line.cancelled_quantity ?? line.cancelled_qty
  );
  const remaining = Math.max(ordered - cancelled, 0);

  if (ordered > 0 && cancelled >= ordered) return 'cancelled';
  if (remaining > 0 && shipped >= remaining) return 'completed';
  if (shipped > 0) return 'partially_shipped';
  if (remaining > 0 && received >= remaining) return 'ready';
  if (received > 0) return 'partially_received';
  if (remaining > 0 && procured >= remaining) return 'fully_procured';
  if (procured > 0) return 'partially_procured';
  return 'unprocured';
}

/**
 * 推导订单级履约状态（unfulfilled / partially_fulfilled / fulfilled）
 *
 * @param {{ orderedQty?: number, shippedQty?: number, cancelledQty?: number }} [summary]
 * @returns {'unfulfilled'|'partially_fulfilled'|'fulfilled'}
 */
export function deriveFulfillmentStatus({ orderedQty = 0, shippedQty = 0, cancelledQty = 0 } = {}) {
  const ordered = toNonNegativeInt(orderedQty);
  const shipped = toNonNegativeInt(shippedQty);
  const cancelled = toNonNegativeInt(cancelledQty);
  const remainingQty = Math.max(ordered - cancelled, 0);

  if (remainingQty > 0 && shipped >= remainingQty) return 'fulfilled';
  if (shipped > 0) return 'partially_fulfilled';
  return 'unfulfilled';
}
