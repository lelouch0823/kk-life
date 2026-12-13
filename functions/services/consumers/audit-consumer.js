/**
 * DomainOutboxConsumers — 审计事件 consumer
 *
 * SOTA 加固（OUT-11）：
 * 1. 统一以主事件 ID `event.event_id || event.id` 记录审计元数据并构造确定性幂等主键，
 *    Outbox 重试/重放触发主键冲突时安全幂等跳过，杜绝重复审计行；
 * 2. 区分订单域（`domain: 'orders', targetType: 'order'`）、库存域（`domain: 'inventory'`）
 *    与采购域（`domain: 'purchase-orders'`），修复历史订单事件误归类为采购单的问题。
 */
import { recordAuditEvent } from '../../lib/hono/_shared/audit-helpers.js';
import { safeJsonParse } from '../../api/utils/json.js';
import { isUniqueConstraintError } from '../../lib/db/errors.js';
import {
  isOrderMutationEvent,
  isProcurementProgressOnlyEvent,
  isShortageClosureDomainEvent,
  resolveCanonicalEventId,
  resolveOrderId,
  resolvePurchaseOrderId,
} from './_event-predicates.js';

const INVENTORY_AUDIT_EVENTS = new Set(['inventory_received', 'inventory_receipt_reversed']);

function resolveAuditEventConfig(event, payload) {
  if (isOrderMutationEvent(event?.event_type)) {
    const isComment = String(event?.event_type || '').includes('comment');
    const isStatus = String(event?.event_type || '').includes('status');
    const isCreate = String(event?.event_type || '').includes('created');
    return {
      domain: 'orders',
      targetType: 'order',
      action: isComment
        ? 'order.comment.create'
        : isStatus
          ? 'order.status.change'
          : isCreate
            ? 'order.create'
            : 'order.update',
      severity: isComment ? 'normal' : 'high',
      targetId: resolveOrderId(event, payload),
    };
  }

  if (INVENTORY_AUDIT_EVENTS.has(event?.event_type)) {
    const isReversal = event?.event_type === 'inventory_receipt_reversed';
    return {
      isInventory: true,
      domain: 'inventory',
      targetType: 'inventory_event',
      action: isReversal ? 'inventory.receipt.reverse' : 'inventory.receipt.record',
      severity: isReversal ? 'critical' : 'normal',
      targetId: payload.purchase_receipt_id || event.aggregate_id || null,
    };
  }

  if (isProcurementProgressOnlyEvent(event?.event_type)) {
    return { skip: true };
  }

  const purchaseOrderId =
    resolvePurchaseOrderId(event, payload) ||
    payload.order_id ||
    payload.orderId ||
    event.aggregate_id ||
    null;
  if (isShortageClosureDomainEvent(event?.event_type)) {
    return {
      domain: 'purchase-orders',
      targetType: 'purchase_order',
      action: 'purchase_order.shortage.close',
      severity: 'high',
      targetId: purchaseOrderId,
      purchaseOrderId,
    };
  }
  const isReversal = String(event?.event_type || '').includes('reversed');

  return {
    domain: 'purchase-orders',
    targetType: 'purchase_order',
    action: isReversal ? 'purchase_order.receipt.reverse' : 'purchase_order.receipt.create',
    severity: isReversal ? 'critical' : 'high',
    targetId: purchaseOrderId,
    purchaseOrderId,
  };
}

export async function auditOutboxEvent({ db, event }) {
  const payload = safeJsonParse(
    typeof event?.payload_json === 'string' ? event.payload_json || null : null,
    {}
  );
  const auditConfig = resolveAuditEventConfig(event, payload);
  if (auditConfig.skip) {
    return { skipped: true };
  }

  const canonicalEventId = resolveCanonicalEventId(event);
  const deterministicAuditId = canonicalEventId
    ? `outbox_audit:${canonicalEventId}:${auditConfig.action}`
    : undefined;

  const auditPayload = auditConfig.isInventory
    ? {
        ...(deterministicAuditId ? { id: deterministicAuditId } : {}),
        domain: 'inventory',
        action: auditConfig.action,
        result: 'success',
        severity: auditConfig.severity,
        targetType: 'inventory_event',
        targetId: auditConfig.targetId,
        target_label: auditConfig.targetId,
        summary: `${event.event_type} for receipt ${auditConfig.targetId}`,
        metadata: {
          eventId: canonicalEventId || event.id,
          eventType: event.event_type,
          aggregateType: event.aggregate_type,
          aggregateId: event.aggregate_id,
          variantId: payload.variant_id || null,
          receiptId: payload.purchase_receipt_id || payload.receipt_id || null,
          quantityDelta: payload.quantity_delta ?? null,
          correlationId: event.correlation_id || null,
        },
      }
    : auditConfig.domain === 'orders'
      ? {
          ...(deterministicAuditId ? { id: deterministicAuditId } : {}),
          domain: 'orders',
          action: auditConfig.action,
          result: 'success',
          severity: auditConfig.severity,
          targetType: 'order',
          targetId: auditConfig.targetId,
          target_label: payload.order_no || auditConfig.targetId,
          summary: `Processed ${event.event_type} for order ${auditConfig.targetId}`,
          metadata: {
            eventId: canonicalEventId || event.id,
            eventType: event.event_type,
            aggregateType: event.aggregate_type,
            aggregateId: event.aggregate_id,
            orderId: auditConfig.targetId,
            orderNo: payload.order_no || null,
            correlationId: event.correlation_id || null,
          },
        }
      : {
          ...(deterministicAuditId ? { id: deterministicAuditId } : {}),
          domain: 'purchase-orders',
          action: auditConfig.action,
          result: 'success',
          severity: auditConfig.severity,
          targetType: 'purchase_order',
          targetId: auditConfig.purchaseOrderId,
          target_label: auditConfig.purchaseOrderId,
          summary: `Processed ${event.event_type} for purchase order ${auditConfig.purchaseOrderId}`,
          metadata: {
            eventId: canonicalEventId || event.id,
            eventType: event.event_type,
            aggregateType: event.aggregate_type,
            aggregateId: event.aggregate_id,
            purchaseOrderItemId: payload.purchase_order_item_id || null,
            orderId: payload.order_id || null,
            orderLineId: payload.order_line_id || null,
            receiptId: payload.receipt_id || payload.purchase_receipt_id || null,
            originalReceiptId: payload.original_receipt_id || null,
            reversalId: payload.reversal_id || null,
            receivedQty: payload.received_qty ?? payload.received_qty_delta ?? null,
            reversalQty: payload.reversal_qty ?? null,
            correlationId: event.correlation_id || null,
          },
        };

  try {
    return await recordAuditEvent(db, auditPayload);
  } catch (error) {
    // 确定性审计 ID 撞主键说明同一事件已落审计，按幂等成功收敛
    if (deterministicAuditId && isUniqueConstraintError(error)) {
      return { id: deterministicAuditId, duplicate: true };
    }
    throw error;
  }
}
