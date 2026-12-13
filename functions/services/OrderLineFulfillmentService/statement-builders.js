import { toNonNegativeInt } from '../../api/utils/number.js';
import { getDomainEventDefinition } from '../DomainEventCatalog.js';
import { projectOrderLineStatus } from '../../../shared/utils/order-state-machine.js';

export function buildNextLineState(line, overrides = {}) {
  const next = {
    ordered_qty: toNonNegativeInt(line.ordered_qty),
    procured_qty: toNonNegativeInt(line.procured_qty),
    received_qty: toNonNegativeInt(line.received_qty),
    reserved_qty: toNonNegativeInt(line.reserved_qty),
    shipped_qty: toNonNegativeInt(line.shipped_qty),
    cancelled_qty: toNonNegativeInt(line.cancelled_qty),
    ...overrides,
  };

  next.display_status = projectOrderLineStatus(next);
  return next;
}

export function buildOrderTouchStatement(db, orderId, timestamp) {
  return db
    .prepare('UPDATE orders SET updated_at = ? WHERE id = ?')
    .bind(timestamp, orderId);
}

/**
 * 在 order_returns 变更后单条 SQL 实时重算并回写 orders.delivery_status 与 updated_at：
 * - 消除并发退货/退货冲正在 partially_returned 态下的 ABA 写丢；
 * - ORD-06：退货全部冲正归零时，仅当 delivered_at > 0 才恢复 'delivered'，
 *   未签收的订单回退为 'in_transit'（有发货）或 'not_shipped'，严禁伪造已签收。
 */
export function buildOrderDeliveryStatusRecomputeStatement(db, orderId, timestamp) {
  return db
    .prepare(
      `UPDATE orders
       SET delivery_status = CASE
             WHEN COALESCE((SELECT SUM(ol.shipped_qty) FROM order_lines ol WHERE ol.order_id = orders.id), 0) > 0
              AND COALESCE((SELECT SUM(r.quantity) FROM order_returns r WHERE r.order_id = orders.id AND r.status != 'cancelled'), 0)
                  >= COALESCE((SELECT SUM(ol.shipped_qty) FROM order_lines ol WHERE ol.order_id = orders.id), 0)
               THEN 'returned'
             WHEN COALESCE((SELECT SUM(r.quantity) FROM order_returns r WHERE r.order_id = orders.id AND r.status != 'cancelled'), 0) > 0
               THEN 'partially_returned'
             WHEN COALESCE(delivered_at, 0) > 0
               THEN 'delivered'
             WHEN COALESCE((SELECT SUM(ol.shipped_qty) FROM order_lines ol WHERE ol.order_id = orders.id), 0) > 0
               THEN 'in_transit'
             ELSE 'not_shipped'
           END,
           updated_at = ?
       WHERE id = ?
         AND archived_at IS NULL`
    )
    .bind(timestamp, orderId);
}

export function buildShipmentLedgerStatement(db, uuidFn, {
  orderId,
  lineId,
  variantId,
  actionType,
  quantity,
  actorName,
  note = '',
  timestamp,
}) {
  return db
    .prepare(
      `INSERT INTO order_shipments (
         id, order_id, order_line_id, variant_id, action_type, quantity, note, created_by, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      uuidFn(),
      orderId,
      lineId,
      variantId || null,
      actionType,
      quantity,
      note,
      actorName || null,
      timestamp
    );
}

/**
 * 构建库存台账与事件记录语句（用于履约发货/撤销发货与原子库存余额扣减同 batch 写入）。
 */
export function buildInventoryAuditStatements(db, uuidFn, {
  variantId,
  orderId,
  orderLineId,
  eventType,
  quantityDelta,
  referenceType = 'order',
  referenceId = orderId,
  metadata = {},
  timestamp,
}) {
  const serializedMetadata = JSON.stringify(metadata || {});
  return [
    db
      .prepare(
        `INSERT INTO inventory_ledger (
           id, variant_id, event_type, quantity_delta, reference_type, reference_id, occurred_at, metadata, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        uuidFn(),
        variantId,
        eventType,
        quantityDelta,
        referenceType,
        referenceId || variantId,
        timestamp,
        serializedMetadata,
        timestamp
      ),
    db
      .prepare(
        `INSERT INTO inventory_events (
           id, variant_id, order_line_id, purchase_receipt_id, event_type, quantity_delta,
           source_type, source_id, metadata, occurred_at, created_at
         ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        uuidFn(),
        variantId,
        orderLineId || null,
        eventType,
        quantityDelta,
        referenceType,
        referenceId || variantId,
        serializedMetadata,
        timestamp,
        timestamp
      ),
  ];
}

export function buildOutboxStatements(domainOutboxRepo, uuidFn, {
  order,
  orderId,
  lineId,
  action,
  quantity,
  nextLineState,
  returnedQtyAfter = null,
  timestamp,
  actorName = null,
}) {
  const commandId = uuidFn();
  const outboxEvents = [];

  outboxEvents.push({
    id: uuidFn(),
    command_id: commandId,
    sequence_in_command: 1,
    event_type: 'order_line_fulfillment_updated',
    event_version: 1,
    aggregate_type: 'order',
    aggregate_id: orderId,
    correlation_id: commandId,
    causation_id: commandId,
    idempotency_key: `${commandId}:${lineId}:${action}`,
    payload_json: JSON.stringify({
      order_id: orderId,
      order_no: order.order_no || null,
      salesperson_id: order.salesperson_id || null,
      order_line_id: lineId,
      variant_id: order.variant_id || null,
      action,
      quantity,
      actor_name: actorName,
      reserved_qty_after: nextLineState.reserved_qty,
      shipped_qty_after: nextLineState.shipped_qty,
      returned_qty_after: returnedQtyAfter,
      display_status_after: nextLineState.display_status,
    }),
    occurred_at: timestamp,
  });

  return domainOutboxRepo.buildInsertStatements(
    outboxEvents,
    (event) => getDomainEventDefinition(event.event_type).consumers
  );
}

export function buildCommandResult({
  orderId,
  lineId,
  action,
  quantity,
  nextLineState,
  returnedQtyAfter = null,
  inventory,
}) {
  return {
    order_id: orderId,
    order_line_id: lineId,
    action,
    quantity,
    order_line: {
      reserved_qty: nextLineState.reserved_qty,
      shipped_qty: nextLineState.shipped_qty,
      returned_qty: returnedQtyAfter,
      display_status: nextLineState.display_status,
    },
    inventory,
  };
}
