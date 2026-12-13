/**
 * DomainOutboxConsumers — 纯事件分类与字段提取谓词（零副作用、无循环依赖底层模块）
 *
 * 从 `_shared.js` 独立拆分，彻底打破 `_shared.js <-> read-model-refresher.js` 循环依赖。
 */
import { getEventProjectionScopes } from '../DomainEventCatalog.js';

export function asArray(value) {
  if (Array.isArray(value)) return value.filter(Boolean);
  return value ? [value] : [];
}

export function resolveCanonicalEventId(event) {
  return String(event?.event_id || event?.id || '').trim();
}

export function resolvePurchaseOrderId(event, payload = {}) {
  return (
    payload.purchase_order_id ||
    payload.purchaseOrderId ||
    payload.po_id ||
    (event?.aggregate_type === 'purchase_order' ? event.aggregate_id : null) ||
    null
  );
}

export function resolveOrderId(event, payload = {}) {
  return (
    payload.order_id ||
    payload.orderId ||
    (event?.aggregate_type === 'order' ? event.aggregate_id : null) ||
    null
  );
}

export function resolveSalespersonId(payload = {}) {
  return payload.salesperson_id || payload.salespersonId || null;
}

export function isOrderDomainEvent(eventType) {
  return String(eventType || '').startsWith('order_');
}

export function isOrderMutationEvent(eventType) {
  const normalized = String(eventType || '');
  return (
    normalized.startsWith('order_') &&
    !normalized.startsWith('order_procurement_') &&
    normalized !== 'order_read_by_admin' &&
    normalized !== 'order_read_by_sales'
  );
}

export function isProcurementProgressOnlyEvent(eventType) {
  return String(eventType || '').trim() === 'order_procurement_progressed';
}

export function isShortageClosureDomainEvent(eventType) {
  return String(eventType || '').trim() === 'order_procurement_shortage_closed';
}

export function isReminderDomainEvent(eventType) {
  return eventType === 'order_pending_reminder_due' || eventType === 'order_deadline_reminder_due';
}

export function shouldRefreshManageStatsProjection(eventType) {
  return getEventProjectionScopes(eventType).includes('manage.stats');
}

export function shouldRefreshDashboardProjection(eventType) {
  return getEventProjectionScopes(eventType).includes('manage.dashboard.overview');
}
