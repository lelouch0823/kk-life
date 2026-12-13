/**
 * 前端订单状态机入口 —— 直接重导出 `shared/utils/order-state-machine.js` 单一真源，
 * 严禁在前端手写维护第二份状态流转表或别名表。
 */
import {
  ORDER_STATUS_ALIASES as SHARED_ORDER_STATUS_ALIASES,
  ORDER_CANONICAL_STATUSES as SHARED_ORDER_CANONICAL_STATUSES,
  ORDER_ALL_STATUSES as SHARED_ORDER_ALL_STATUSES,
  ORDER_STATUS_TRANSITIONS as SHARED_ORDER_STATUS_TRANSITIONS,
  ORDER_RESERVATION_ACTIVE_STATUS_LIST as SHARED_ORDER_RESERVATION_ACTIVE_STATUS_LIST,
  ORDER_RESERVATION_ACTIVE_STATUSES as SHARED_ORDER_RESERVATION_ACTIVE_STATUSES,
  ORDER_TERMINAL_STATUSES as SHARED_ORDER_TERMINAL_STATUSES,
  ORDER_TERMINAL_STATUS_SET as SHARED_ORDER_TERMINAL_STATUS_SET,
  ORDER_HIGH_RISK_STATUSES as SHARED_ORDER_HIGH_RISK_STATUSES,
  INVALID_ORDER_STATUS_TRANSITION_ERROR as SHARED_INVALID_ORDER_STATUS_TRANSITION_ERROR,
  normalizeOrderStatus as sharedNormalizeOrderStatus,
  getAllowedOrderTransitions as sharedGetAllowedOrderTransitions,
  canTransitionOrderStatus as sharedCanTransitionOrderStatus,
  assertOrderStatusTransition as sharedAssertOrderStatusTransition,
  isHighRiskOrderStatus as sharedIsHighRiskOrderStatus,
  hasForceStatusPermission as sharedHasForceStatusPermission,
  projectOrderLineStatus as sharedProjectOrderLineStatus,
  deriveFulfillmentStatus as sharedDeriveFulfillmentStatus,
} from '../../shared/utils/order-state-machine.js';

export type OrderLineProgressStatus =
  | 'cancelled'
  | 'completed'
  | 'partially_shipped'
  | 'ready'
  | 'partially_received'
  | 'fully_procured'
  | 'partially_procured'
  | 'unprocured';

export type OrderFulfillmentStatus = 'unfulfilled' | 'partially_fulfilled' | 'fulfilled';

export const ORDER_STATUS_ALIASES: Readonly<Record<string, string>> = SHARED_ORDER_STATUS_ALIASES;
export const ORDER_CANONICAL_STATUSES: readonly string[] = SHARED_ORDER_CANONICAL_STATUSES;
export const ORDER_ALL_STATUSES: readonly string[] = SHARED_ORDER_ALL_STATUSES;
export const ORDER_STATUS_TRANSITIONS: Readonly<Record<string, readonly string[]>> =
  SHARED_ORDER_STATUS_TRANSITIONS;
export const ORDER_RESERVATION_ACTIVE_STATUS_LIST: readonly string[] =
  SHARED_ORDER_RESERVATION_ACTIVE_STATUS_LIST;
export const ORDER_RESERVATION_ACTIVE_STATUSES: ReadonlySet<string> =
  SHARED_ORDER_RESERVATION_ACTIVE_STATUSES;
export const ORDER_TERMINAL_STATUSES: readonly string[] = SHARED_ORDER_TERMINAL_STATUSES;
export const ORDER_TERMINAL_STATUS_SET: ReadonlySet<string> = SHARED_ORDER_TERMINAL_STATUS_SET;
export const ORDER_HIGH_RISK_STATUSES: readonly string[] = SHARED_ORDER_HIGH_RISK_STATUSES;
export const INVALID_ORDER_STATUS_TRANSITION_ERROR: string =
  SHARED_INVALID_ORDER_STATUS_TRANSITION_ERROR;

export function normalizeOrderStatus(status: unknown): string {
  return sharedNormalizeOrderStatus(status);
}

export function getAllowedOrderTransitions(status: unknown): string[] {
  return [...sharedGetAllowedOrderTransitions(status)];
}

export function canTransitionOrderStatus(fromStatus: unknown, toStatus: unknown): boolean {
  return sharedCanTransitionOrderStatus(fromStatus, toStatus);
}

export function assertOrderStatusTransition(
  fromStatus: unknown,
  toStatus: unknown,
  options: { forceStatusTransition?: boolean } = {}
): boolean {
  return sharedAssertOrderStatusTransition(fromStatus, toStatus, options);
}

export function isHighRiskOrderStatus(status: unknown): boolean {
  return sharedIsHighRiskOrderStatus(status);
}

export function hasForceStatusPermission(permissions: string[] = []): boolean {
  return sharedHasForceStatusPermission(permissions);
}

export function projectOrderLineStatus(line: Record<string, unknown> = {}): OrderLineProgressStatus {
  return sharedProjectOrderLineStatus(line) as OrderLineProgressStatus;
}

export function deriveFulfillmentStatus(
  summary: { orderedQty?: number; shippedQty?: number; cancelledQty?: number } = {}
): OrderFulfillmentStatus {
  return sharedDeriveFulfillmentStatus(summary) as OrderFulfillmentStatus;
}
