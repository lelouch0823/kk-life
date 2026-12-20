/**
 * 付款记录仓库 (Payment Repository)
 * ====================================
 *
 * 处理订单付款记录的 CRUD 操作与应收账款汇总：
 * - ORD-05：扣减非取消退货净额、整数分舍入（shared/utils/money.js）、
 *   `json_each(?)` 无 50 店截断、补全 `getAgingAnalysis` 多门店隔离、
 *   按单计算 `MAX(order_net - order_paid, 0)` 杜绝超付客户冲抵欠款客户；
 * - ORD-07：暴露 `buildCreateIfWithinRemainingStatement` / `buildCreateRefundIfWithinPaidStatement`
 *   供路由层并入 `runIdempotentCommand` 单 batch 原子提交。
 *
 * @module repositories/PaymentRepository
 */

import { generateId, now } from '../api/utils/id.js';
import {
  buildOrderLineReturnsCte,
  ORDER_LINE_JOINED_NET_AMOUNT_SQL,
  ORDER_LINE_NET_AMOUNT_SQL,
} from '../api/utils/order-amount-sql.js';
import { MS_PER_DAY } from '../api/utils/constants.js';
import { BadRequestError, ConflictError } from '../lib/hono/errors.js';
import { roundMoney } from '../../shared/utils/money.js';

const DEFAULT_FIND_BY_ORDER_LIMIT = 500;
const MAX_FIND_BY_ORDER_LIMIT = 2000;
const MAX_TOP_DEBTORS_LIMIT = 200;

/**
 * (order_id, reference_no) 部分唯一索引（0101）冲突 → 409。
 */
export function isPaymentReferenceConflictError(error) {
  const message = String(error?.message || error).toLowerCase();
  return message.includes('unique constraint failed') && message.includes('reference_no');
}

function runGuardedPaymentInsert(run) {
  return async (...args) => {
    try {
      return await run(...args);
    } catch (error) {
      if (isPaymentReferenceConflictError(error)) {
        throw new ConflictError('参考号已存在于该订单的其他收款/退款记录，请更换参考号');
      }
      throw error;
    }
  };
}

function buildOrderNetAmountSubquerySql(orderIdExpr) {
  return `COALESCE((
    SELECT SUM(${ORDER_LINE_NET_AMOUNT_SQL})
    FROM order_lines ol
    LEFT JOIN product_variants pv ON ol.variant_id = pv.id
    WHERE ol.order_id = ${orderIdExpr}
  ), 0)`;
}

function normalizeStoreIdsFilter(storeIds) {
  if (storeIds === undefined || storeIds === null) return null;
  if (!Array.isArray(storeIds)) return [];
  return [...new Set(storeIds.filter(Boolean))];
}

export class PaymentRepository {
  /**
   * 构造函数
   * @param {D1Database} db - Cloudflare D1 数据库实例
   * @param {object} [deps={}] - 依赖注入
   */
  constructor(db, _deps = {}) {
    this.db = db;
  }

  /**
   * 查询订单的付款记录列表（有界 LIMIT，防止超大订单 OOM）
   * @param {string} orderId - 订单 ID
   * @param {{ limit?: number }} [options]
   * @returns {Promise<Array<Object>>}
   */
  async findByOrder(orderId, { limit = DEFAULT_FIND_BY_ORDER_LIMIT } = {}) {
    const safeLimit = Math.min(
      Math.max(1, Math.trunc(Number(limit) || DEFAULT_FIND_BY_ORDER_LIMIT)),
      MAX_FIND_BY_ORDER_LIMIT
    );
    const { results = [] } = await this.db
      .prepare(
        `SELECT id, order_id, amount, type, method, reference_no, notes, received_at, created_by
         FROM payments
         WHERE order_id = ?
         ORDER BY received_at DESC
         LIMIT ?`
      )
      .bind(orderId, safeLimit)
      .all();

    return results.map((row) => ({
      id: row.id,
      orderId: row.order_id,
      amount: roundMoney(row.amount),
      type: row.type || 'payment',
      method: row.method,
      referenceNo: row.reference_no,
      notes: row.notes,
      receivedAt: row.received_at,
      createdBy: row.created_by,
    }));
  }

  /**
   * 添加付款记录（基础写入）
   */
  async create({
    orderId,
    amount,
    method = 'cash',
    referenceNo = null,
    notes = null,
    createdBy = null,
  }) {
    const numericAmount = roundMoney(amount);
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
      throw new BadRequestError('付款金额必须大于 0');
    }
    const id = generateId();
    const timestamp = now();

    await this.db
      .prepare(
        `INSERT INTO payments (id, order_id, amount, type, method, reference_no, notes, received_at, created_by)
         VALUES (?, ?, ?, 'payment', ?, ?, ?, ?, ?)`
      )
      .bind(id, orderId, numericAmount, method, referenceNo, notes, timestamp, createdBy)
      .run();

    return {
      id,
      orderId,
      amount: numericAmount,
      type: 'payment',
      method,
      referenceNo,
      notes,
      receivedAt: timestamp,
      createdBy,
    };
  }

  /**
   * 构建原子防超付收款写入语句（供 createIfWithinRemaining 与路由单 batch 事务幂等复用）。
   */
  buildCreateIfWithinRemainingStatement({
    orderId,
    amount,
    method = 'cash',
    referenceNo = null,
    notes = null,
    createdBy = null,
    timestamp = now(),
  }) {
    const numericAmount = roundMoney(amount);
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
      throw new BadRequestError('付款金额必须大于 0');
    }
    const id = generateId();
    const statement = this.db
      .prepare(
        `INSERT INTO payments (id, order_id, amount, type, method, reference_no, notes, received_at, created_by)
         SELECT ?, ?, ?, 'payment', ?, ?, ?, ?, ?
         WHERE EXISTS (
           SELECT 1
           FROM (
             SELECT
               o.id AS order_id,
               COALESCE(SUM(${ORDER_LINE_NET_AMOUNT_SQL}), 0) AS total_amount
             FROM orders o
             LEFT JOIN order_lines ol ON ol.order_id = o.id
             LEFT JOIN product_variants pv ON ol.variant_id = pv.id
             WHERE o.id = ?
               AND o.archived_at IS NULL
               AND o.status NOT IN ('void', 'rejected')
             GROUP BY o.id
           ) order_amounts
           LEFT JOIN payments p ON p.order_id = order_amounts.order_id
           GROUP BY order_amounts.order_id, order_amounts.total_amount
           HAVING ROUND(COALESCE(SUM(p.amount), 0) + ?, 2) <= ROUND(order_amounts.total_amount, 2)
              AND ROUND(COALESCE(SUM(p.amount), 0), 2) >= 0
         )`
      )
      .bind(
        id,
        orderId,
        numericAmount,
        method,
        referenceNo,
        notes,
        timestamp,
        createdBy,
        orderId,
        numericAmount
      );

    return {
      statement,
      payment: {
        id,
        orderId,
        amount: numericAmount,
        type: 'payment',
        method,
        referenceNo,
        notes,
        receivedAt: timestamp,
        createdBy,
      },
    };
  }

  /**
   * 添加付款记录，并在同一条写入 SQL 中断言订单仍可付款且不会超付。
   */
  async createIfWithinRemaining(params) {
    const { statement, payment } = this.buildCreateIfWithinRemainingStatement(params);
    const run = runGuardedPaymentInsert(async () => statement.run());
    const result = await run();

    if ((result?.meta?.changes || 0) !== 1) {
      return null;
    }

    return payment;
  }

  /**
   * 删除付款/退款记录（冲正手段，P1-7 统一强制 0 <= net_paid <= order_net_amount 双边不变量，
   * 彻底杜绝删正额收款致净已付为负或删退款致净已付超付）。
   */
  async delete(id, orderId = null) {
    const statement = orderId
      ? this.db
          .prepare(
            `DELETE FROM payments WHERE id = ? AND order_id = ?
             AND EXISTS (
               SELECT 1 FROM orders o WHERE o.id = ? AND o.archived_at IS NULL
             )
             AND ROUND((
               SELECT COALESCE(SUM(p2.amount), 0) FROM payments p2
               WHERE p2.order_id = ? AND p2.id != ?
             ), 2) >= 0
             AND ROUND((
               SELECT COALESCE(SUM(p2.amount), 0) FROM payments p2
               WHERE p2.order_id = ? AND p2.id != ?
             ), 2) <= ROUND(${buildOrderNetAmountSubquerySql('?')}, 2)`
          )
          .bind(id, orderId, orderId, orderId, id, orderId, id, orderId)
      : this.db
          .prepare(
            `DELETE FROM payments WHERE id = ?
             AND EXISTS (
               SELECT 1 FROM orders o WHERE o.id = payments.order_id AND o.archived_at IS NULL
             )
             AND ROUND((
               SELECT COALESCE(SUM(p2.amount), 0) FROM payments p2
               WHERE p2.order_id = payments.order_id AND p2.id != payments.id
             ), 2) >= 0
             AND ROUND((
               SELECT COALESCE(SUM(p2.amount), 0) FROM payments p2
               WHERE p2.order_id = payments.order_id AND p2.id != payments.id
             ), 2) <= ROUND(${buildOrderNetAmountSubquerySql('payments.order_id')}, 2)`
          )
          .bind(id);
    const result = await statement.run();

    if (result.meta?.changes > 0) {
      return true;
    }

    const existing = orderId
      ? await this.db
          .prepare('SELECT id, order_id, amount FROM payments WHERE id = ? AND order_id = ?')
          .bind(id, orderId)
          .first()
      : await this.db
          .prepare('SELECT id, order_id, amount FROM payments WHERE id = ?')
          .bind(id)
          .first();
    if (!existing) {
      return false;
    }
    const targetOrderId = orderId || existing.order_id;
    const order = await this.db
      .prepare('SELECT archived_at FROM orders WHERE id = ?')
      .bind(targetOrderId)
      .first();
    if (order?.archived_at) {
      throw new BadRequestError('订单已归档，请先恢复后再操作');
    }
    if (Number(existing.amount || 0) < 0) {
      throw new ConflictError('删除该退款将使订单净已付超过订单净应收金额，无法执行');
    }
    throw new ConflictError('删除该收款将使订单净已付为负或超出订单净应收范围，无法执行；请先删除关联退款记录');
  }

  /**
   * 构建原子防超退退款写入语句（供 createRefundIfWithinPaid 与路由单 batch 事务幂等复用）。
   */
  buildCreateRefundIfWithinPaidStatement({
    orderId,
    amount,
    method = 'cash',
    referenceNo = null,
    notes = null,
    createdBy = null,
    timestamp = now(),
  }) {
    const numericAmount = Number(amount);
    const refundAmount = Number.isFinite(numericAmount) ? -roundMoney(Math.abs(numericAmount)) : 0;
    if (!Number.isFinite(refundAmount) || refundAmount >= 0) {
      throw new BadRequestError('退款金额必须大于 0');
    }
    const id = generateId();
    const statement = this.db
      .prepare(
        `INSERT INTO payments (id, order_id, amount, type, method, reference_no, notes, received_at, created_by)
         SELECT ?, ?, ?, 'refund', ?, ?, ?, ?, ?
         WHERE EXISTS (
           SELECT 1 FROM orders o WHERE o.id = ? AND o.archived_at IS NULL
         ) AND EXISTS (
           SELECT 1
           FROM (
             SELECT COALESCE(SUM(p.amount), 0) AS net_paid
             FROM payments p
             WHERE p.order_id = ?
           ) net
           WHERE ROUND(net.net_paid + ?, 2) >= 0
         )`
      )
      .bind(
        id,
        orderId,
        refundAmount,
        method,
        referenceNo,
        notes,
        timestamp,
        createdBy,
        orderId,
        orderId,
        refundAmount
      );

    return {
      statement,
      refund: {
        id,
        orderId,
        amount: refundAmount,
        type: 'refund',
        method,
        referenceNo,
        notes,
        receivedAt: timestamp,
        createdBy,
      },
    };
  }

  /**
   * 添加退款记录（负额），并在同一条写入 SQL 中断言退款不超过可退净额。
   */
  async createRefundIfWithinPaid(params) {
    const { statement, refund } = this.buildCreateRefundIfWithinPaidStatement(params);
    const result = await runGuardedPaymentInsert(async () => statement.run())();

    if ((result?.meta?.changes || 0) !== 1) {
      return null;
    }

    return refund;
  }

  /**
   * 订单收款汇总：正额收款、退款（绝对值）、净已付。
   */
  async getPaymentSummary(orderId) {
    const row = await this.db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN amount > 0 THEN amount ELSE 0 END), 0) AS paid,
           COALESCE(SUM(CASE WHEN amount < 0 THEN -amount ELSE 0 END), 0) AS refunded,
           COALESCE(SUM(amount), 0) AS net_paid
         FROM payments
         WHERE order_id = ?`
      )
      .bind(orderId)
      .first();

    return {
      paid: roundMoney(row?.paid),
      refunded: roundMoney(row?.refunded),
      netPaid: roundMoney(row?.net_paid),
    };
  }

  /**
   * 获取订单的已付总额
   */
  async getTotalPaid(orderId) {
    const row = await this.db
      .prepare('SELECT COALESCE(SUM(amount), 0) AS total FROM payments WHERE order_id = ?')
      .bind(orderId)
      .first();

    return roundMoney(row?.total);
  }

  /**
   * 获取订单净应收金额（已扣减取消行与非取消退货）。
   */
  async getOrderAmount(orderId) {
    const row = await this.db
      .prepare(
        `SELECT COALESCE(SUM(${ORDER_LINE_NET_AMOUNT_SQL}), 0) AS total
         FROM order_lines ol
         LEFT JOIN product_variants pv ON ol.variant_id = pv.id
         WHERE ol.order_id = ?`
      )
      .bind(orderId)
      .first();

    return roundMoney(row?.total);
  }

  /**
   * 获取应收账款汇总（ORD-05：按单钳位未收防超付互抵、扣减非取消退货、json_each 支持无限门店）
   */
  async getReceivablesSummary(options = {}) {
    const { customerId, salespersonId, storeIds } = options;
    const nowTimestamp = now();
    const dayMs = MS_PER_DAY;
    const t30 = nowTimestamp - 30 * dayMs;
    const t60 = nowTimestamp - 60 * dayMs;
    const t90 = nowTimestamp - 90 * dayMs;

    let whereClause = "WHERE o.archived_at IS NULL AND o.status NOT IN ('void', 'rejected')";
    const filterParams = [];

    const scopedStores = normalizeStoreIdsFilter(storeIds);
    if (scopedStores !== null) {
      if (scopedStores.length === 0) {
        return {
          orderCount: 0,
          totalAmount: 0,
          totalPaid: 0,
          totalOutstanding: 0,
          overpaidAmount: 0,
          aging: this._mapAgingBuckets(null),
        };
      }
      whereClause += ' AND o.store_id IN (SELECT value FROM json_each(?))';
      filterParams.push(JSON.stringify(scopedStores));
    }
    if (customerId) {
      whereClause += ' AND o.customer_id = ?';
      filterParams.push(customerId);
    }
    if (salespersonId) {
      whereClause += ' AND o.salesperson_id = ?';
      filterParams.push(salespersonId);
    }

    const row = await this.db
      .prepare(
        `WITH filtered_orders AS MATERIALIZED (
           SELECT o.id, o.created_at
           FROM orders o
           ${whereClause}
         ),
         filtered_lines AS MATERIALIZED (
           SELECT ol.id, ol.order_id, ol.ordered_qty, ol.cancelled_qty, ol.variant_id, ol.unit_price
           FROM order_lines ol
           WHERE ol.order_id IN (SELECT id FROM filtered_orders)
         ),
         ${buildOrderLineReturnsCte('filtered_lines', 'id')},
         line_totals AS (
           SELECT
             ol.order_id,
             ROUND(COALESCE(SUM(${ORDER_LINE_JOINED_NET_AMOUNT_SQL}), 0), 2) AS total_amount
           FROM filtered_lines ol
           LEFT JOIN line_returns lr ON lr.order_line_id = ol.id
           LEFT JOIN product_variants pv ON ol.variant_id = pv.id
           GROUP BY ol.order_id
         ),
         order_amounts AS (
           SELECT
             fo.id AS order_id,
             fo.created_at,
             COALESCE(lt.total_amount, 0) AS total_amount
           FROM filtered_orders fo
           LEFT JOIN line_totals lt ON lt.order_id = fo.id
         ),
         order_payments AS (
           SELECT p.order_id, ROUND(COALESCE(SUM(p.amount), 0), 2) AS total_paid
           FROM payments p
           WHERE p.order_id IN (SELECT id FROM filtered_orders)
           GROUP BY p.order_id
         ),
         order_ledger AS (
           SELECT
             oa.order_id,
             oa.created_at,
             oa.total_amount,
             COALESCE(op.total_paid, 0) AS total_paid,
             MAX(ROUND(oa.total_amount - COALESCE(op.total_paid, 0), 2), 0) AS outstanding,
             MAX(ROUND(COALESCE(op.total_paid, 0) - oa.total_amount, 2), 0) AS overpaid
           FROM order_amounts oa
           LEFT JOIN order_payments op ON op.order_id = oa.order_id
         )
         SELECT
           COUNT(*) AS order_count,
           COALESCE(SUM(ol.total_amount), 0) AS total_amount,
           COALESCE(SUM(ol.total_paid), 0) AS total_paid,
           COALESCE(SUM(ol.outstanding), 0) AS total_outstanding,
           COALESCE(SUM(ol.overpaid), 0) AS overpaid_amount,
           SUM(CASE WHEN ol.created_at >= ? THEN 1 ELSE 0 END) AS count_0_30,
           SUM(CASE WHEN ol.created_at >= ? AND ol.created_at < ? THEN 1 ELSE 0 END) AS count_31_60,
           SUM(CASE WHEN ol.created_at >= ? AND ol.created_at < ? THEN 1 ELSE 0 END) AS count_61_90,
           SUM(CASE WHEN ol.created_at < ? THEN 1 ELSE 0 END) AS count_90_plus,
           COALESCE(SUM(CASE WHEN ol.created_at >= ? THEN ol.total_paid ELSE 0 END), 0) AS paid_0_30,
           COALESCE(SUM(CASE WHEN ol.created_at >= ? AND ol.created_at < ? THEN ol.total_paid ELSE 0 END), 0) AS paid_31_60,
           COALESCE(SUM(CASE WHEN ol.created_at >= ? AND ol.created_at < ? THEN ol.total_paid ELSE 0 END), 0) AS paid_61_90,
           COALESCE(SUM(CASE WHEN ol.created_at < ? THEN ol.total_paid ELSE 0 END), 0) AS paid_90_plus,
           COALESCE(SUM(CASE WHEN ol.created_at >= ? THEN ol.total_amount ELSE 0 END), 0) AS amount_0_30,
           COALESCE(SUM(CASE WHEN ol.created_at >= ? AND ol.created_at < ? THEN ol.total_amount ELSE 0 END), 0) AS amount_31_60,
           COALESCE(SUM(CASE WHEN ol.created_at >= ? AND ol.created_at < ? THEN ol.total_amount ELSE 0 END), 0) AS amount_61_90,
           COALESCE(SUM(CASE WHEN ol.created_at < ? THEN ol.total_amount ELSE 0 END), 0) AS amount_90_plus,
           COALESCE(SUM(CASE WHEN ol.created_at >= ? THEN ol.outstanding ELSE 0 END), 0) AS outstanding_0_30,
           COALESCE(SUM(CASE WHEN ol.created_at >= ? AND ol.created_at < ? THEN ol.outstanding ELSE 0 END), 0) AS outstanding_31_60,
           COALESCE(SUM(CASE WHEN ol.created_at >= ? AND ol.created_at < ? THEN ol.outstanding ELSE 0 END), 0) AS outstanding_61_90,
           COALESCE(SUM(CASE WHEN ol.created_at < ? THEN ol.outstanding ELSE 0 END), 0) AS outstanding_90_plus
         FROM order_ledger ol`
      )
      .bind(
        ...filterParams,
        t30,
        t60,
        t30,
        t90,
        t60,
        t90,
        t30,
        t60,
        t30,
        t90,
        t60,
        t90,
        t30,
        t60,
        t30,
        t90,
        t60,
        t90,
        t30,
        t60,
        t30,
        t90,
        t60,
        t90
      )
      .first();

    const totalAmount = roundMoney(row?.total_amount);
    const totalPaid = roundMoney(row?.total_paid);
    const totalOutstanding =
      row?.total_outstanding !== undefined && row?.total_outstanding !== null
        ? roundMoney(row.total_outstanding)
        : Math.max(0, roundMoney(totalAmount - totalPaid));
    const overpaidAmount = roundMoney(row?.overpaid_amount);

    return {
      orderCount: Number(row?.order_count) || 0,
      totalAmount,
      totalPaid,
      totalOutstanding,
      overpaidAmount,
      aging: this._mapAgingBuckets(row),
    };
  }

  /**
   * 将账龄查询单行结果映射为 4 个分桶数组
   * @private
   */
  _mapAgingBuckets(row) {
    const mapBucket = (label, countKey, paidKey, amountKey, outstandingKey) => {
      const totalAmount = roundMoney(row?.[amountKey]);
      const totalPaid = roundMoney(row?.[paidKey]);
      const outstanding =
        row?.[outstandingKey] !== undefined && row?.[outstandingKey] !== null
          ? roundMoney(row[outstandingKey])
          : Math.max(0, roundMoney(totalAmount - totalPaid));
      return {
        label,
        orderCount: Number(row?.[countKey]) || 0,
        totalPaid,
        totalAmount,
        outstanding,
      };
    };

    return [
      mapBucket('0-30', 'count_0_30', 'paid_0_30', 'amount_0_30', 'outstanding_0_30'),
      mapBucket('31-60', 'count_31_60', 'paid_31_60', 'amount_31_60', 'outstanding_31_60'),
      mapBucket('61-90', 'count_61_90', 'paid_61_90', 'amount_61_90', 'outstanding_61_90'),
      mapBucket('90+', 'count_90_plus', 'paid_90_plus', 'amount_90_plus', 'outstanding_90_plus'),
    ];
  }

  /**
   * 获取应收账款账龄分析（ORD-05：补全 storeIds 门店隔离 + 按单钳位未收）
   */
  async getAgingAnalysis(options = {}) {
    const summary = await this.getReceivablesSummary(options);
    return summary.aging;
  }

  /**
   * 获取欠款最多的客户列表（ORD-05：按单未收汇总防跨单正负互抵 + json_each 支持无限门店 + 整数分舍入）
   */
  async getTopDebtors(limit = 10, options = {}) {
    const safeLimit = Math.min(
      Math.max(1, Math.trunc(Number(limit) || 10)),
      MAX_TOP_DEBTORS_LIMIT
    );
    const scopedStores = normalizeStoreIdsFilter(options?.storeIds);
    let storeWhere = '';
    const storeParams = [];
    if (scopedStores !== null) {
      if (scopedStores.length === 0) return [];
      storeWhere = ' AND o.store_id IN (SELECT value FROM json_each(?))';
      storeParams.push(JSON.stringify(scopedStores));
    }

    const { results = [] } = await this.db
      .prepare(
        `WITH filtered_orders AS MATERIALIZED (
           SELECT o.id, o.customer_id
           FROM orders o
           WHERE o.archived_at IS NULL AND o.status NOT IN ('void', 'rejected')${storeWhere}
         ),
         filtered_lines AS MATERIALIZED (
           SELECT ol.id, ol.order_id, ol.ordered_qty, ol.cancelled_qty, ol.variant_id, ol.unit_price
           FROM order_lines ol
           WHERE ol.order_id IN (SELECT id FROM filtered_orders)
         ),
         ${buildOrderLineReturnsCte('filtered_lines', 'id')},
         line_totals AS (
           SELECT
             ol.order_id,
             ROUND(COALESCE(SUM(${ORDER_LINE_JOINED_NET_AMOUNT_SQL}), 0), 2) AS order_total
           FROM filtered_lines ol
           LEFT JOIN line_returns lr ON lr.order_line_id = ol.id
           LEFT JOIN product_variants pv ON ol.variant_id = pv.id
           GROUP BY ol.order_id
         ),
         order_amounts AS (
           SELECT
             fo.id AS order_id,
             fo.customer_id,
             COALESCE(lt.order_total, 0) AS order_total
           FROM filtered_orders fo
           LEFT JOIN line_totals lt ON lt.order_id = fo.id
         ),
         paid AS (
           SELECT order_id, ROUND(COALESCE(SUM(amount), 0), 2) AS order_paid
           FROM payments
           WHERE order_id IN (SELECT id FROM filtered_orders)
           GROUP BY order_id
         ),
         order_ledger AS (
           SELECT
             oa.order_id,
             oa.customer_id,
             oa.order_total,
             COALESCE(p.order_paid, 0) AS order_paid,
             MAX(ROUND(oa.order_total - COALESCE(p.order_paid, 0), 2), 0) AS order_outstanding
           FROM order_amounts oa
           LEFT JOIN paid p ON p.order_id = oa.order_id
         )
         SELECT
           c.id AS customer_id,
           c.name AS customer_name,
           c.company AS customer_company,
           COUNT(ol.order_id) AS order_count,
           COALESCE(SUM(ol.order_total), 0) AS sum_total_amount,
           COALESCE(SUM(ol.order_paid), 0) AS sum_total_paid,
           COALESCE(SUM(ol.order_outstanding), 0) AS sum_outstanding,
           COALESCE(SUM(ol.order_total), 0) AS total_amount,
           COALESCE(SUM(ol.order_paid), 0) AS total_paid
         FROM order_ledger ol
         JOIN customers c ON ol.customer_id = c.id
         GROUP BY c.id, c.name, c.company
         HAVING ROUND(COALESCE(SUM(ol.order_outstanding), 0), 2) > 0
         ORDER BY COALESCE(SUM(ol.order_outstanding), 0) DESC
         LIMIT ?`
      )
      .bind(...storeParams, safeLimit)
      .all();

    return results.map((row) => {
      const totalAmount = roundMoney(row.sum_total_amount ?? row.total_amount);
      const totalPaid = roundMoney(row.sum_total_paid ?? row.total_paid);
      const outstanding =
        row.sum_outstanding !== undefined && row.sum_outstanding !== null
          ? roundMoney(row.sum_outstanding)
          : Math.max(0, roundMoney(totalAmount - totalPaid));
      return {
        customerId: row.customer_id,
        customerName: row.customer_name,
        customerCompany: row.customer_company,
        orderCount: Number(row.order_count) || 0,
        totalAmount,
        totalPaid,
        outstanding,
      };
    });
  }

  /**
   * 应收概览 + 欠款客户排行单 SQL 合并查询（共享单次物化 order_ledger CTE，消除 orders/order_lines/payments 双扫）。
   */
  async getReceivablesOverview({ topDebtorsLimit = 5, customerId, salespersonId, storeIds } = {}) {
    const safeLimit = Math.min(
      Math.max(1, Math.trunc(Number(topDebtorsLimit) || 5)),
      MAX_TOP_DEBTORS_LIMIT
    );
    const nowTimestamp = now();
    const dayMs = MS_PER_DAY;
    const t30 = nowTimestamp - 30 * dayMs;
    const t60 = nowTimestamp - 60 * dayMs;
    const t90 = nowTimestamp - 90 * dayMs;

    let whereClause = "WHERE o.archived_at IS NULL AND o.status NOT IN ('void', 'rejected')";
    const filterParams = [];

    const scopedStores = normalizeStoreIdsFilter(storeIds);
    if (scopedStores !== null) {
      if (scopedStores.length === 0) {
        return {
          orderCount: 0,
          totalAmount: 0,
          totalPaid: 0,
          totalOutstanding: 0,
          overpaidAmount: 0,
          aging: this._mapAgingBuckets(null),
          topDebtors: [],
        };
      }
      whereClause += ' AND o.store_id IN (SELECT value FROM json_each(?))';
      filterParams.push(JSON.stringify(scopedStores));
    }
    if (customerId) {
      whereClause += ' AND o.customer_id = ?';
      filterParams.push(customerId);
    }
    if (salespersonId) {
      whereClause += ' AND o.salesperson_id = ?';
      filterParams.push(salespersonId);
    }

    const { results = [] } = await this.db
      .prepare(
        `WITH filtered_orders AS MATERIALIZED (
           SELECT o.id, o.customer_id, o.created_at
           FROM orders o
           ${whereClause}
         ),
         filtered_lines AS MATERIALIZED (
           SELECT ol.id, ol.order_id, ol.ordered_qty, ol.cancelled_qty, ol.variant_id, ol.unit_price
           FROM order_lines ol
           WHERE ol.order_id IN (SELECT id FROM filtered_orders)
         ),
         ${buildOrderLineReturnsCte('filtered_lines', 'id')},
         line_totals AS (
           SELECT
             ol.order_id,
             ROUND(COALESCE(SUM(${ORDER_LINE_JOINED_NET_AMOUNT_SQL}), 0), 2) AS total_amount
           FROM filtered_lines ol
           LEFT JOIN line_returns lr ON lr.order_line_id = ol.id
           LEFT JOIN product_variants pv ON ol.variant_id = pv.id
           GROUP BY ol.order_id
         ),
         order_amounts AS (
           SELECT
             fo.id AS order_id,
             fo.customer_id,
             fo.created_at,
             COALESCE(lt.total_amount, 0) AS total_amount
           FROM filtered_orders fo
           LEFT JOIN line_totals lt ON lt.order_id = fo.id
         ),
         order_payments AS (
           SELECT p.order_id, ROUND(COALESCE(SUM(p.amount), 0), 2) AS total_paid
           FROM payments p
           WHERE p.order_id IN (SELECT id FROM filtered_orders)
           GROUP BY p.order_id
         ),
         order_ledger AS MATERIALIZED (
           SELECT
             oa.order_id,
             oa.customer_id,
             oa.created_at,
             oa.total_amount,
             COALESCE(op.total_paid, 0) AS total_paid,
             MAX(ROUND(oa.total_amount - COALESCE(op.total_paid, 0), 2), 0) AS outstanding,
             MAX(ROUND(COALESCE(op.total_paid, 0) - oa.total_amount, 2), 0) AS overpaid
           FROM order_amounts oa
           LEFT JOIN order_payments op ON op.order_id = oa.order_id
         )
         SELECT
           'summary' AS row_type,
           COUNT(*) AS order_count,
           COALESCE(SUM(ol.total_amount), 0) AS total_amount,
           COALESCE(SUM(ol.total_paid), 0) AS total_paid,
           COALESCE(SUM(ol.outstanding), 0) AS total_outstanding,
           COALESCE(SUM(ol.overpaid), 0) AS overpaid_amount,
           SUM(CASE WHEN ol.created_at >= ? THEN 1 ELSE 0 END) AS count_0_30,
           SUM(CASE WHEN ol.created_at >= ? AND ol.created_at < ? THEN 1 ELSE 0 END) AS count_31_60,
           SUM(CASE WHEN ol.created_at >= ? AND ol.created_at < ? THEN 1 ELSE 0 END) AS count_61_90,
           SUM(CASE WHEN ol.created_at < ? THEN 1 ELSE 0 END) AS count_90_plus,
           COALESCE(SUM(CASE WHEN ol.created_at >= ? THEN ol.total_paid ELSE 0 END), 0) AS paid_0_30,
           COALESCE(SUM(CASE WHEN ol.created_at >= ? AND ol.created_at < ? THEN ol.total_paid ELSE 0 END), 0) AS paid_31_60,
           COALESCE(SUM(CASE WHEN ol.created_at >= ? AND ol.created_at < ? THEN ol.total_paid ELSE 0 END), 0) AS paid_61_90,
           COALESCE(SUM(CASE WHEN ol.created_at < ? THEN ol.total_paid ELSE 0 END), 0) AS paid_90_plus,
           COALESCE(SUM(CASE WHEN ol.created_at >= ? THEN ol.total_amount ELSE 0 END), 0) AS amount_0_30,
           COALESCE(SUM(CASE WHEN ol.created_at >= ? AND ol.created_at < ? THEN ol.total_amount ELSE 0 END), 0) AS amount_31_60,
           COALESCE(SUM(CASE WHEN ol.created_at >= ? AND ol.created_at < ? THEN ol.total_amount ELSE 0 END), 0) AS amount_61_90,
           COALESCE(SUM(CASE WHEN ol.created_at < ? THEN ol.total_amount ELSE 0 END), 0) AS amount_90_plus,
           COALESCE(SUM(CASE WHEN ol.created_at >= ? THEN ol.outstanding ELSE 0 END), 0) AS outstanding_0_30,
           COALESCE(SUM(CASE WHEN ol.created_at >= ? AND ol.created_at < ? THEN ol.outstanding ELSE 0 END), 0) AS outstanding_31_60,
           COALESCE(SUM(CASE WHEN ol.created_at >= ? AND ol.created_at < ? THEN ol.outstanding ELSE 0 END), 0) AS outstanding_61_90,
           COALESCE(SUM(CASE WHEN ol.created_at < ? THEN ol.outstanding ELSE 0 END), 0) AS outstanding_90_plus,
           NULL AS customer_id,
           NULL AS customer_name,
           NULL AS customer_company,
           0 AS sort_rank
         FROM order_ledger ol
         UNION ALL
         SELECT
           'debtor' AS row_type,
           order_count,
           total_amount,
           total_paid,
           total_outstanding,
           NULL AS overpaid_amount,
           NULL, NULL, NULL, NULL,
           NULL, NULL, NULL, NULL,
           NULL, NULL, NULL, NULL,
           NULL, NULL, NULL, NULL,
           customer_id,
           customer_name,
           customer_company,
           sort_rank
         FROM (
           SELECT
             c.id AS customer_id,
             c.name AS customer_name,
             c.company AS customer_company,
             COUNT(ol.order_id) AS order_count,
             COALESCE(SUM(ol.total_amount), 0) AS total_amount,
             COALESCE(SUM(ol.total_paid), 0) AS total_paid,
             COALESCE(SUM(ol.outstanding), 0) AS total_outstanding,
             ROW_NUMBER() OVER (ORDER BY COALESCE(SUM(ol.outstanding), 0) DESC) AS sort_rank
           FROM order_ledger ol
           JOIN customers c ON ol.customer_id = c.id
           GROUP BY c.id, c.name, c.company
           HAVING ROUND(COALESCE(SUM(ol.outstanding), 0), 2) > 0
           ORDER BY COALESCE(SUM(ol.outstanding), 0) DESC
           LIMIT ?
         )`
      )
      .bind(
        ...filterParams,
        t30,
        t60,
        t30,
        t90,
        t60,
        t90,
        t30,
        t60,
        t30,
        t90,
        t60,
        t90,
        t30,
        t60,
        t30,
        t90,
        t60,
        t90,
        t30,
        t60,
        t30,
        t90,
        t60,
        t90,
        safeLimit
      )
      .all();

    let summaryRow = null;
    const debtorRows = [];
    for (const row of results) {
      if (row.row_type === 'summary') {
        summaryRow = row;
      } else if (row.row_type === 'debtor') {
        debtorRows.push(row);
      }
    }
    debtorRows.sort((a, b) => Number(a.sort_rank || 0) - Number(b.sort_rank || 0));

    const totalAmount = roundMoney(summaryRow?.total_amount);
    const totalPaid = roundMoney(summaryRow?.total_paid);
    const totalOutstanding =
      summaryRow?.total_outstanding !== undefined && summaryRow?.total_outstanding !== null
        ? roundMoney(summaryRow.total_outstanding)
        : Math.max(0, roundMoney(totalAmount - totalPaid));
    const overpaidAmount = roundMoney(summaryRow?.overpaid_amount);

    return {
      orderCount: Number(summaryRow?.order_count) || 0,
      totalAmount,
      totalPaid,
      totalOutstanding,
      overpaidAmount,
      aging: this._mapAgingBuckets(summaryRow),
      topDebtors: debtorRows.map((row) => {
        const dTotalAmount = roundMoney(row.total_amount);
        const dTotalPaid = roundMoney(row.total_paid);
        const dOutstanding =
          row.total_outstanding !== undefined && row.total_outstanding !== null
            ? roundMoney(row.total_outstanding)
            : Math.max(0, roundMoney(dTotalAmount - dTotalPaid));
        return {
          customerId: row.customer_id,
          customerName: row.customer_name,
          customerCompany: row.customer_company,
          orderCount: Number(row.order_count) || 0,
          totalAmount: dTotalAmount,
          totalPaid: dTotalPaid,
          outstanding: dOutstanding,
        };
      }),
    };
  }
}
