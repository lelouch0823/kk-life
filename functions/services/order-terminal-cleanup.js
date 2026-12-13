/**
 * 订单终态清算（ORD-01）
 * ============================================
 *
 * 订单进入终态（fulfilled / void / rejected，含历史别名 delivered）时，
 * 必须释放该订单残留的全部活跃行级预留（order_line_allocations 与 order_lines.reserved_qty），
 * 否则进入终态后活跃 allocation 永久滞留，持续阻塞同变体其他活跃订单的预留额度。
 *
 * 推荐主路径：在 `OrderStateTransitionService` 单 batch 内调用
 * `buildTerminalOrderAllocationReleaseStatements(db, orderId, timestamp)` 随状态变迁同批原子提交；
 * 本模块同时保留 `maybeReleaseLineReservations` 用于兜底补偿与幂等重试清算。
 */
import {
  ORDER_TERMINAL_STATUS_SET,
  normalizeOrderStatus,
} from '../../shared/utils/order-state-machine.js';
import { OrderLineFulfillmentService } from './OrderLineFulfillmentService/index.js';

/** 触发行级预留清算的终态集合（单一真源：fulfilled / void / rejected） */
export const TERMINAL_RELEASE_STATUSES = ORDER_TERMINAL_STATUS_SET;

/**
 * 构建订单进入终态时的全量行级 allocation 原子释放语句（单语句覆盖全行，不受 100 语句限制）。
 * 适用于在订单状态转换同一 `db.batch()` 内原子释放残留预留。
 *
 * @param {D1Database} db
 * @param {string} orderId
 * @param {number} [timestamp]
 * @returns {D1PreparedStatement[]}
 */
export function buildTerminalOrderAllocationReleaseStatements(db, orderId, timestamp = Date.now()) {
  if (!db || !orderId) return [];
  return [
    db
      .prepare(
        `UPDATE order_line_allocations
         SET released_qty = COALESCE(allocated_qty, 0),
             released_at = ?,
             status = 'released',
             updated_at = ?
         WHERE status = 'active'
           AND EXISTS (
             SELECT 1 FROM order_lines ol
             WHERE ol.id = order_line_allocations.order_line_id
               AND ol.order_id = ?
           )`
      )
      .bind(timestamp, timestamp, orderId),
    db
      .prepare(
        `UPDATE order_lines
         SET reserved_qty = 0,
             updated_at = ?
         WHERE order_id = ?
           AND COALESCE(reserved_qty, 0) > 0`
      )
      .bind(timestamp, orderId),
  ];
}

/**
 * 若 toStatus 为终态（fulfilled / void / rejected），释放该订单全部行级预留。
 *
 * 不以 fromStatus === toStatus 短路：若终态转换后清算曾因瞬时错中断，
 * 等值重试仍能幂等地完成残留 allocation 释放。
 *
 * @returns {Promise<Array<{order_line_id: string, released: boolean}>>} 清算明细（非终态时为空数组）
 */
export async function maybeReleaseLineReservations(db, orderId, fromStatus, toStatus, options = {}) {
  const nextStatus = normalizeOrderStatus(toStatus);
  if (!TERMINAL_RELEASE_STATUSES.has(nextStatus)) {
    return [];
  }
  const service = new OrderLineFulfillmentService(db);
  return service.releaseAllLineReservations(orderId, options);
}
