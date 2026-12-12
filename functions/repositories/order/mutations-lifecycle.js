/**
 * 订单生命周期操作 (Order Lifecycle Mutations)
 * ============================================
 *
 * 归档、恢复、级联删除、已读标记等生命周期操作
 *
 * @module repositories/order/mutations-lifecycle
 */

import { now } from '../../api/utils/id.js';
import { ORDER_RESERVATION_ACTIVE_STATUSES } from '../../api/utils/constants.js';
import { BadRequestError, ConflictError, NotFoundError } from '../../lib/hono/errors.js';
import {
  buildPreviousWriteAssertionStatement,
  getUnreadSelfField,
  getUnreadOtherField,
  isPreviousWriteAssertionError,
} from './mutation-helpers.js';

const RESERVATION_ACTIVE_STATUS_LIST = [...ORDER_RESERVATION_ACTIVE_STATUSES];
const RESERVATION_ACTIVE_PLACEHOLDERS = RESERVATION_ACTIVE_STATUS_LIST.map(() => '?').join(', ');

/**
 * 标记订单为已读
 * @param {D1Database} db
 * @param {string} id
 * @param {'admin'|'sales'} actorType
 */
export async function markAsRead(db, id, actorType) {
  const field = getUnreadSelfField(actorType);
  await db.prepare(`UPDATE orders SET ${field} = 0 WHERE id = ?`).bind(id).run();
}

/**
 * 设置对方未读标记
 * @param {D1Database} db
 * @param {string} id
 * @param {'admin'|'sales'} actorType
 */
export async function setUnread(db, id, actorType) {
  const targetField = getUnreadOtherField(actorType);
  const timestamp = now();
  await db
    .prepare(`UPDATE orders SET ${targetField} = 1, updated_at = ? WHERE id = ?`)
    .bind(timestamp, id)
    .run();
}

/**
 * 归档订单（软删除）
 * SQL 层原子复核无活跃预留状态、无行级预留且无活跃 allocation，消除路由层 check-then-act TOCTOU
 * @param {D1Database} db
 * @param {string} id - 订单 ID
 * @param {string} [archivedBy] - 操作人 ID
 */
export async function archive(db, id, archivedBy = null) {
  const timestamp = Date.now();
  const result = await db
    .prepare(
      `UPDATE orders
       SET archived_at = ?, archived_by = ?, updated_at = ?
       WHERE id = ?
         AND archived_at IS NULL
         AND status NOT IN (${RESERVATION_ACTIVE_PLACEHOLDERS})
         AND NOT EXISTS (
           SELECT 1 FROM order_lines ol
           WHERE ol.order_id = orders.id AND COALESCE(ol.reserved_qty, 0) > 0
         )
         AND NOT EXISTS (
           SELECT 1 FROM order_line_allocations a
           JOIN order_lines ol ON ol.id = a.order_line_id
           WHERE ol.order_id = orders.id
             AND a.status = 'active'
             AND (a.allocated_qty - a.released_qty) > 0
         )`
    )
    .bind(timestamp, archivedBy, timestamp, id, ...RESERVATION_ACTIVE_STATUS_LIST)
    .run();

  if (result.meta?.changes === 0) {
    const existing = await db
      .prepare('SELECT id, status, archived_at FROM orders WHERE id = ?')
      .bind(id)
      .first();
    if (!existing) {
      throw new BadRequestError(`订单不存在: ${id}`);
    }
    if (existing.archived_at) {
      throw new BadRequestError(`订单已归档: ${id}`);
    }
    if (ORDER_RESERVATION_ACTIVE_STATUSES.has(existing.status)) {
      throw new ConflictError(
        `订单处于 ${existing.status} 状态，仍持有库存需求预留，无法归档；请先流转至终态释放预留`
      );
    }
    throw new ConflictError('订单存在活跃预留库存，无法归档，请先释放预留后重试');
  }

  return { id, archived_at: timestamp, archived_by: archivedBy };
}

/**
 * 恢复已归档订单
 * @param {D1Database} db
 * @param {string} id - 订单 ID
 */
export async function restore(db, id) {
  const result = await db
    .prepare(
      'UPDATE orders SET archived_at = NULL, archived_by = NULL, updated_at = ? WHERE id = ? AND archived_at IS NOT NULL'
    )
    .bind(Date.now(), id)
    .run();

  if (result.meta?.changes === 0) {
    const existing = await db
      .prepare('SELECT id, archived_at FROM orders WHERE id = ?')
      .bind(id)
      .first();
    if (!existing) {
      throw new BadRequestError(`订单不存在: ${id}`);
    }
    throw new BadRequestError(`订单未归档，无需恢复: ${id}`);
  }

  return { id, archived_at: null };
}

/**
 * 彻底删除订单及其关联数据 (Cascading Delete)
 * 在同一 D1 batch 首位原子复核：无活跃订单预留状态、无行级预留/发货、无活跃 allocation、
 * 无 payments 流水、无活跃采购明细、无发/退货凭证；目标不存在时准确返回 404 NotFoundError。
 * @param {D1Database} db
 * @param {string} id
 */
export async function deleteWithRelations(db, id) {
  const timestamp = now();
  const statements = [
    db
      .prepare(
        `UPDATE orders
         SET updated_at = ?
         WHERE id = ?
           AND status NOT IN (${RESERVATION_ACTIVE_PLACEHOLDERS})
           AND NOT EXISTS (
             SELECT 1 FROM order_lines ol
             WHERE ol.order_id = orders.id
               AND (COALESCE(ol.reserved_qty, 0) > 0 OR COALESCE(ol.shipped_qty, 0) > 0)
           )
           AND NOT EXISTS (
             SELECT 1 FROM order_line_allocations a
             JOIN order_lines ol ON ol.id = a.order_line_id
             WHERE ol.order_id = orders.id
               AND a.status = 'active'
               AND (a.allocated_qty - a.released_qty) > 0
           )
           AND NOT EXISTS (
             SELECT 1 FROM payments p
             WHERE p.order_id = orders.id
           )
           AND NOT EXISTS (
             SELECT 1 FROM purchase_order_items poi
             JOIN purchase_orders po ON po.id = poi.po_id
             WHERE (
               poi.pre_order_id = orders.id
               OR poi.order_line_id IN (SELECT id FROM order_lines ol2 WHERE ol2.order_id = orders.id)
             )
               AND (
                 (po.status != 'cancelled' AND COALESCE(poi.display_status, 'open') != 'cancelled')
                 OR COALESCE(poi.received_qty, 0) > 0
               )
           )
           AND NOT EXISTS (
             SELECT 1 FROM order_shipments os
             WHERE os.order_id = orders.id
           )
           AND NOT EXISTS (
             SELECT 1 FROM order_returns r
             WHERE r.order_id = orders.id
           )`
      )
      .bind(timestamp, id, ...RESERVATION_ACTIVE_STATUS_LIST),
    buildPreviousWriteAssertionStatement(db),
    db.prepare('DELETE FROM order_timeline WHERE order_id = ?').bind(id),
    db.prepare('DELETE FROM order_files WHERE order_id = ?').bind(id),
    db
      .prepare(
        'DELETE FROM order_line_allocations WHERE order_line_id IN (SELECT id FROM order_lines WHERE order_id = ?)'
      )
      .bind(id),
    db.prepare('DELETE FROM order_lines WHERE order_id = ?').bind(id),
    db.prepare('DELETE FROM order_payloads WHERE order_id = ?').bind(id),
    db.prepare('DELETE FROM order_shipments WHERE order_id = ?').bind(id),
    db.prepare('DELETE FROM order_returns WHERE order_id = ?').bind(id),
    db.prepare('DELETE FROM orders WHERE id = ?').bind(id),
  ];

  try {
    await db.batch(statements);
  } catch (error) {
    if (isPreviousWriteAssertionError(error)) {
      const existing = await db
        .prepare('SELECT id FROM orders WHERE id = ?')
        .bind(id)
        .first()
        .catch(() => null);
      if (!existing) {
        throw new NotFoundError(`订单不存在: ${id}`);
      }
      throw new ConflictError(
        '订单存在收款/退款流水、活跃采购明细、活跃预留或发退货凭证，无法彻底删除，请刷新后重试'
      );
    }
    throw error;
  }
}
