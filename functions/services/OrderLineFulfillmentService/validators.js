import { BadRequestError, NotFoundError } from '../../lib/hono/errors.js';
import { toNonNegativeInt } from '../../api/utils/number.js';
import {
  ORDER_RESERVATION_ACTIVE_STATUSES,
  ORDER_TERMINAL_STATUS_SET,
  normalizeOrderStatus,
} from '../../../shared/utils/order-state-machine.js';

export async function queryOrderLine(db, orderId, lineId) {
  const row = await db
    .prepare(
      `SELECT
          o.id AS order_id,
          o.order_no,
          o.salesperson_id,
          o.status AS order_status,
          o.delivery_status,
          ol.id AS line_id,
          ol.product_id,
          ol.variant_id,
          ol.ordered_qty,
          ol.procured_qty,
          ol.received_qty,
          ol.reserved_qty,
          ol.shipped_qty,
          ol.cancelled_qty,
          ol.display_status
       FROM orders o
       JOIN order_lines ol ON ol.order_id = o.id
       WHERE o.id = ?
         AND o.archived_at IS NULL
         AND ol.id = ?
       LIMIT 1`
    )
    .bind(orderId, lineId)
    .first();

  if (!row) {
    throw new NotFoundError('order line not found');
  }

  return row;
}

export function assertVariantBacked(line) {
  if (!line?.variant_id) {
    throw new BadRequestError('order line is not bound to a variant');
  }
}

/**
 * ORD-01：仅允许处于预留活跃态（confirmed/production/shipping/arrived）的订单执行行预留与发货，
 * 禁止 pending 订单绕过状态机锁货/发货，也禁止终态订单继续预留/发货。
 */
export function assertReservationActiveOrder(line, actionLabel = 'fulfill') {
  const orderStatus = normalizeOrderStatus(line?.order_status);
  if (ORDER_RESERVATION_ACTIVE_STATUSES.has(orderStatus)) {
    return;
  }
  if (orderStatus === 'pending') {
    throw new BadRequestError(`pending orders cannot ${actionLabel} before confirmation`);
  }
  if (ORDER_TERMINAL_STATUS_SET.has(orderStatus)) {
    throw new BadRequestError(`cannot ${actionLabel} line for a terminal order`);
  }
  throw new BadRequestError(`order status "${orderStatus || 'unknown'}" cannot ${actionLabel}`);
}

export function assertUnshipAllowed(line) {
  const orderStatus = normalizeOrderStatus(line?.order_status);
  const deliveryStatus = String(line?.delivery_status || '')
    .trim()
    .toLowerCase();
  // ORD-06：fulfilled 为终态（且已消费/释放预留），与 delivered/退货态一并禁止撤销发货
  if (['delivered', 'partially_returned', 'returned'].includes(deliveryStatus)) {
    throw new BadRequestError('cannot unship line from a delivered order');
  }
  if (orderStatus === 'fulfilled') {
    throw new BadRequestError('cannot unship line from a fulfilled or delivered order');
  }
  if (orderStatus === 'void' || orderStatus === 'rejected') {
    throw new BadRequestError('cannot unship line from a terminal order');
  }
}

export function assertReturnAllowed(line) {
  const orderStatus = normalizeOrderStatus(line?.order_status);
  const deliveryStatus = String(line?.delivery_status || '')
    .trim()
    .toLowerCase();
  // fulfilled 状态等同于已交付，允许退货
  if (orderStatus === 'fulfilled') {
    return;
  }
  if (!['delivered', 'partially_returned', 'returned'].includes(deliveryStatus)) {
    throw new BadRequestError('returns require a delivery-confirmed order');
  }
}

export function assertCancelReturnAllowed(line) {
  const orderStatus = normalizeOrderStatus(line?.order_status);
  if (orderStatus === 'void' || orderStatus === 'rejected') {
    throw new BadRequestError('cannot cancel return on a void or rejected order');
  }
}

export async function queryReturnedQuantity(db, lineId) {
  const row = await db
    .prepare(
      `SELECT COALESCE(SUM(quantity), 0) AS returned_qty
       FROM order_returns
       WHERE order_line_id = ?
         AND status != 'cancelled'`
    )
    .bind(lineId)
    .first();

  return toNonNegativeInt(row?.returned_qty);
}

export async function queryOtherActiveAllocationsQuantity(db, variantId, excludeLineId) {
  if (!variantId) return 0;
  const row = await db
    .prepare(
      `SELECT COALESCE(SUM(allocated_qty - released_qty), 0) AS allocated_qty
       FROM order_line_allocations
       WHERE variant_id = ?
         AND order_line_id != ?
         AND status = 'active'`
    )
    .bind(variantId, excludeLineId)
    .first();

  return toNonNegativeInt(row?.allocated_qty);
}

export async function queryDerivedDeliveryStatus(db, orderId, addedReturnedQty) {
  const row = await db
    .prepare(
      `SELECT
          COALESCE(SUM(ol.shipped_qty), 0) AS shipped_qty,
          COALESCE(SUM(orq.returned_qty), 0) AS returned_qty
       FROM order_lines ol
       LEFT JOIN (
           SELECT
               order_line_id,
               COALESCE(SUM(quantity), 0) AS returned_qty
           FROM order_returns
           WHERE order_id = ?
             AND status != 'cancelled'
           GROUP BY order_line_id
       ) orq ON orq.order_line_id = ol.id
       WHERE ol.order_id = ?`
    )
    .bind(orderId, orderId)
    .first();

  const shippedQty = toNonNegativeInt(row?.shipped_qty);
  const returnedQty = Math.max(
    toNonNegativeInt(row?.returned_qty) + Math.trunc(Number(addedReturnedQty) || 0),
    0
  );
  if (shippedQty > 0 && returnedQty >= shippedQty) return 'returned';
  if (returnedQty > 0) return 'partially_returned';
  return 'delivered';
}

/**
 * 查询退货记录（退货冲正用）
 */
export async function queryOrderReturn(db, orderId, lineId, returnId) {
  if (!orderId || !lineId || !returnId) return null;
  const row = await db
    .prepare(
      `SELECT id, order_id, order_line_id, variant_id, quantity, status, reason, note
       FROM order_returns
       WHERE id = ? AND order_id = ? AND order_line_id = ?`
    )
    .bind(returnId, orderId, lineId)
    .first();
  return row || null;
}
