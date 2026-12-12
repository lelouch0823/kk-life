import { toNonNegativeInt } from '../../api/utils/number.js';
import { getDomainEventDefinition } from '../DomainEventCatalog.js';
import { projectOrderLineStatus } from '../OrderStatusProjectionService.js';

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
 * 在 order_returns 变更后单条 SQL 实时重算并回写 orders.delivery_status 与 updated_at，
 * 消除并发退货/退货冲正在 partially_returned 态下的 ABA 写丢，且避免冗余 touch 语句。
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
             ELSE 'delivered'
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

// 历史上的 buildReservationMovementStatements（行级预留直接写
// inventory_balances.reserved）已随"单一写入者模型"审查修复删除：
// 该池现由 DemandService 独占写入，行级 ship/reserve 不再触碰，
// 否则 pending 订单释放未持有过的份额会把池打成负数（0099 CHECK）。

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
