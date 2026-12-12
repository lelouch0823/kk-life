/**
 * 付款记录仓库 (Payment Repository)
 * ====================================
 *
 * 处理订单付款记录的 CRUD 操作
 * 应收账款跟踪的核心数据层
 *
 * @module repositories/PaymentRepository
 */

import { generateId, now } from '../api/utils/id.js';
import { ORDER_LINE_NET_AMOUNT_SQL } from '../api/utils/order-amount-sql.js';
import { MS_PER_DAY } from '../api/utils/constants.js';
import { BadRequestError, ConflictError } from '../lib/hono/errors.js';

/**
 * (order_id, reference_no) 部分唯一索引（0101）冲突 → 409，
 * 不再把 SQLite 约束错误当 500 暴露（审查 R1 / F11）。
 */
function isPaymentReferenceConflictError(error) {
  const message = String(error?.message || error).toLowerCase();
  return (
    message.includes('unique constraint failed') && message.includes('reference_no')
  );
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
   * 查询订单的付款记录列表
   * @param {string} orderId - 订单 ID
   * @returns {Promise<Array<Object>>}
   */
  async findByOrder(orderId) {
    const { results } = await this.db
      .prepare(
        `SELECT id, order_id, amount, type, method, reference_no, notes, received_at, created_by
         FROM payments
         WHERE order_id = ?
         ORDER BY received_at DESC`
      )
      .bind(orderId)
      .all();

    return results.map((row) => ({
      id: row.id,
      orderId: row.order_id,
      amount: row.amount,
      type: row.type || 'payment',
      method: row.method,
      referenceNo: row.reference_no,
      notes: row.notes,
      receivedAt: row.received_at,
      createdBy: row.created_by,
    }));
  }

  /**
   * 添加付款记录
   * @param {Object} params
   * @param {string} params.orderId - 订单 ID
   * @param {number} params.amount - 付款金额
   * @param {string} params.method - 付款方式 (cash/bank/wechat/alipay/other)
   * @param {string} [params.referenceNo] - 参考编号
   * @param {string} [params.notes] - 备注
   * @param {string} [params.createdBy] - 创建人
   * @returns {Promise<Object>} 创建的付款记录
   */
  async create({
    orderId,
    amount,
    method = 'cash',
    referenceNo = null,
    notes = null,
    createdBy = null,
  }) {
    const id = generateId();
    const timestamp = now();

    await this.db
      .prepare(
        `INSERT INTO payments (id, order_id, amount, type, method, reference_no, notes, received_at, created_by)
         VALUES (?, ?, ?, 'payment', ?, ?, ?, ?, ?)`
      )
      .bind(id, orderId, amount, method, referenceNo, notes, timestamp, createdBy)
      .run();

    return {
      id,
      orderId,
      amount,
      type: 'payment',
      method,
      referenceNo,
      notes,
      receivedAt: timestamp,
      createdBy,
    };
  }

  /**
   * 添加付款记录，并在同一条写入 SQL 中断言订单仍可付款且不会超付。
   * @param {Object} params
   * @returns {Promise<Object|null>} 创建成功返回付款记录，guard 未命中返回 null
   */
  async createIfWithinRemaining({
    orderId,
    amount,
    method = 'cash',
    referenceNo = null,
    notes = null,
    createdBy = null,
  }) {
    const id = generateId();
    const timestamp = now();
    // R1：(order_id, reference_no) 唯一冲突映射 409，不再裸 500
    const run = runGuardedPaymentInsert(async () =>
      this.db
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
         )`
        )
        .bind(id, orderId, amount, method, referenceNo, notes, timestamp, createdBy, orderId, amount)
        .run()
    );

    const result = await run();

    if ((result?.meta?.changes || 0) !== 1) {
      return null;
    }

    return {
      id,
      orderId,
      amount,
      type: 'payment',
      method,
      referenceNo,
      notes,
      receivedAt: timestamp,
      createdBy,
    };
  }

  /**
   * 删除付款记录（冲正手段）。按 (id, order_id) 条件删除，
   * 避免先查后删的竞态窗口（审查 C-L5）。
   *
   * 审查 R1（F1）：删除语句自带净额守卫——删除后订单剩余净额必须 >= 0，
   * 防止"收款 1000 + 退款 400 后删收款"把净已付打成 -400：
   * 应收虚增、且 createRefundIfWithinPaid 的净额下限永远无法再修复。
   * 两个标量子查询均基于绑定常量（非相关子查询），SQLite 会物化求值；
   * 删除负额退款行时 SUM(其余) + |x| 恒 >= 0 天然放行。
   *
   * changes=0 时区分两种情形：行不存在返回 false（路由 404）；
   * 行存在但净额守卫未命中抛 409 ConflictError（资金状态冲突，非并发）。
   * @param {string} id - 付款记录 ID
   * @param {string} orderId - 归属订单 ID（防跨订单误删）
   * @returns {Promise<boolean>} 行不存在返回 false，删除成功返回 true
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
             ), 2) >= 0`
          )
          .bind(id, orderId, orderId, orderId, id)
      : this.db
          .prepare(
            `DELETE FROM payments WHERE id = ?
             AND EXISTS (
               SELECT 1 FROM orders o WHERE o.id = payments.order_id AND o.archived_at IS NULL
             )
             AND ROUND((
               SELECT COALESCE(SUM(p2.amount), 0) FROM payments p2
               WHERE p2.order_id = payments.order_id AND p2.id != payments.id
             ), 2) >= 0`
          )
          .bind(id);
    const result = await statement.run();

    if (result.meta?.changes > 0) {
      return true;
    }
    if (!orderId) {
      return false;
    }

    // changes=0：区分行不存在（404）、订单已归档（400）与净额守卫拒绝（409）
    const existing = await this.db
      .prepare('SELECT id FROM payments WHERE id = ? AND order_id = ?')
      .bind(id, orderId)
      .first();
    if (!existing) {
      return false;
    }
    const order = await this.db
      .prepare('SELECT archived_at FROM orders WHERE id = ?')
      .bind(orderId)
      .first();
    if (order?.archived_at) {
      throw new BadRequestError('订单已归档，请先恢复后再操作');
    }
    throw new ConflictError('删除该收款将使订单净已付为负，无法执行；请先删除关联退款记录');
  }

  /**
   * 添加退款记录（负额），并在同一条写入 SQL 中断言退款不超过可退净额。
   * 退款不限制订单状态——作废/驳回订单已收款项仍必须可退（B-M9）。
   * @param {Object} params
   * @returns {Promise<Object|null>} 创建成功返回退款记录，guard 未命中返回 null
   */
  async createRefundIfWithinPaid({
    orderId,
    amount,
    method = 'cash',
    referenceNo = null,
    notes = null,
    createdBy = null,
  }) {
    const numericAmount = Number(amount);
    const refundAmount = Number.isFinite(numericAmount) ? -Math.abs(numericAmount) : 0;
    if (!Number.isFinite(refundAmount) || refundAmount >= 0) {
      throw new BadRequestError('退款金额必须大于 0');
    }
    const id = generateId();
    const timestamp = now();
    // R1：(order_id, reference_no) 唯一冲突映射 409，不再裸 500
    const result = await runGuardedPaymentInsert(async () =>
      this.db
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
        )
        .run()
    )();

    if ((result?.meta?.changes || 0) !== 1) {
      return null;
    }

    return {
      id,
      orderId,
      amount: refundAmount,
      type: 'refund',
      method,
      referenceNo,
      notes,
      receivedAt: timestamp,
      createdBy,
    };
  }

  /**
   * 订单收款汇总：正额收款、退款（绝对值）、净已付。
   * @param {string} orderId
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
      paid: Number(row?.paid) || 0,
      refunded: Number(row?.refunded) || 0,
      netPaid: Number(row?.net_paid) || 0,
    };
  }

  /**
   * 获取订单的已付总额
   * @param {string} orderId - 订单 ID
   * @returns {Promise<number>}
   */
  async getTotalPaid(orderId) {
    const row = await this.db
      .prepare('SELECT COALESCE(SUM(amount), 0) AS total FROM payments WHERE order_id = ?')
      .bind(orderId)
      .first();

    return row?.total ?? 0;
  }

  /**
   * 获取订单金额，按订单行数量和当前变体售价计算。
   * @param {string} orderId - 订单 ID
   * @returns {Promise<number>}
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

    return Number(row?.total) || 0;
  }

  /**
   * 获取应收账款汇总
   * 包括：总应收、已收、未收、账龄分析
   * @param {Object} [options]
   * @param {string} [options.customerId] - 按客户筛选
   * @param {string} [options.salespersonId] - 按销售员筛选
   * @returns {Promise<Object>}
   */
  async getReceivablesSummary(options = {}) {
    const { customerId, salespersonId, storeIds } = options;
    const nowTimestamp = now();
    const dayMs = MS_PER_DAY;
    const t30 = nowTimestamp - 30 * dayMs;
    const t60 = nowTimestamp - 60 * dayMs;
    const t90 = nowTimestamp - 90 * dayMs;

    // 单次 CTE 扫描同时产出总览汇总与 4 档账龄分桶，且将 orders 筛选下推到 order_lines/payments 子查询
    let whereClause = "WHERE o.archived_at IS NULL AND o.status NOT IN ('void', 'rejected')";
    const filterParams = [];

    if (Array.isArray(storeIds)) {
      const scoped = [...new Set(storeIds.filter(Boolean))].slice(0, 50);
      if (scoped.length === 0) {
        return {
          orderCount: 0,
          totalAmount: 0,
          totalPaid: 0,
          totalOutstanding: 0,
          aging: this._mapAgingBuckets(null),
        };
      }
      whereClause += ` AND o.store_id IN (${scoped.map(() => '?').join(', ')})`;
      filterParams.push(...scoped);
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
        `WITH filtered_orders AS (
           SELECT o.id, o.created_at
           FROM orders o
           ${whereClause}
         ),
         order_amounts AS (
           SELECT
             fo.id AS order_id,
             fo.created_at,
             COALESCE(SUM(${ORDER_LINE_NET_AMOUNT_SQL}), 0) AS total_amount
           FROM filtered_orders fo
           LEFT JOIN order_lines ol ON ol.order_id = fo.id
           LEFT JOIN product_variants pv ON ol.variant_id = pv.id
           GROUP BY fo.id, fo.created_at
         ),
         order_payments AS (
           SELECT p.order_id, SUM(p.amount) AS total_paid
           FROM payments p
           WHERE p.order_id IN (SELECT id FROM filtered_orders)
           GROUP BY p.order_id
         )
         SELECT
           COUNT(*) AS order_count,
           COALESCE(SUM(oa.total_amount), 0) AS total_amount,
           COALESCE(SUM(op.total_paid), 0) AS total_paid,
           SUM(CASE WHEN oa.created_at >= ? THEN 1 ELSE 0 END) AS count_0_30,
           SUM(CASE WHEN oa.created_at >= ? AND oa.created_at < ? THEN 1 ELSE 0 END) AS count_31_60,
           SUM(CASE WHEN oa.created_at >= ? AND oa.created_at < ? THEN 1 ELSE 0 END) AS count_61_90,
           SUM(CASE WHEN oa.created_at < ? THEN 1 ELSE 0 END) AS count_90_plus,
           COALESCE(SUM(CASE WHEN oa.created_at >= ? THEN op.total_paid ELSE 0 END), 0) AS paid_0_30,
           COALESCE(SUM(CASE WHEN oa.created_at >= ? AND oa.created_at < ? THEN op.total_paid ELSE 0 END), 0) AS paid_31_60,
           COALESCE(SUM(CASE WHEN oa.created_at >= ? AND oa.created_at < ? THEN op.total_paid ELSE 0 END), 0) AS paid_61_90,
           COALESCE(SUM(CASE WHEN oa.created_at < ? THEN op.total_paid ELSE 0 END), 0) AS paid_90_plus,
           COALESCE(SUM(CASE WHEN oa.created_at >= ? THEN oa.total_amount ELSE 0 END), 0) AS amount_0_30,
           COALESCE(SUM(CASE WHEN oa.created_at >= ? AND oa.created_at < ? THEN oa.total_amount ELSE 0 END), 0) AS amount_31_60,
           COALESCE(SUM(CASE WHEN oa.created_at >= ? AND oa.created_at < ? THEN oa.total_amount ELSE 0 END), 0) AS amount_61_90,
           COALESCE(SUM(CASE WHEN oa.created_at < ? THEN oa.total_amount ELSE 0 END), 0) AS amount_90_plus
         FROM order_amounts oa
         LEFT JOIN order_payments op ON op.order_id = oa.order_id`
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
        t90
      )
      .first();

    const totalAmount = Number(row?.total_amount) || 0;
    const totalPaid = row?.total_paid ?? 0;

    return {
      orderCount: row?.order_count ?? 0,
      totalAmount,
      totalPaid,
      totalOutstanding: totalAmount - totalPaid,
      aging: this._mapAgingBuckets(row),
    };
  }

  /**
   * 将账龄查询单行结果映射为 4 个分桶数组
   * @private
   */
  _mapAgingBuckets(row) {
    return [
      {
        label: '0-30',
        orderCount: row?.count_0_30 ?? 0,
        totalPaid: row?.paid_0_30 ?? 0,
        totalAmount: row?.amount_0_30 ?? 0,
        outstanding: (row?.amount_0_30 ?? 0) - (row?.paid_0_30 ?? 0),
      },
      {
        label: '31-60',
        orderCount: row?.count_31_60 ?? 0,
        totalPaid: row?.paid_31_60 ?? 0,
        totalAmount: row?.amount_31_60 ?? 0,
        outstanding: (row?.amount_31_60 ?? 0) - (row?.paid_31_60 ?? 0),
      },
      {
        label: '61-90',
        orderCount: row?.count_61_90 ?? 0,
        totalPaid: row?.paid_61_90 ?? 0,
        totalAmount: row?.amount_61_90 ?? 0,
        outstanding: (row?.amount_61_90 ?? 0) - (row?.paid_61_90 ?? 0),
      },
      {
        label: '90+',
        orderCount: row?.count_90_plus ?? 0,
        totalPaid: row?.paid_90_plus ?? 0,
        totalAmount: row?.amount_90_plus ?? 0,
        outstanding: (row?.amount_90_plus ?? 0) - (row?.paid_90_plus ?? 0),
      },
    ];
  }

  /**
   * 获取应收账款账龄分析
   * 将未付款的订单按创建时间分桶：0-30天、31-60天、61-90天、90天以上
   * @param {Object} [options]
   * @param {string} [options.customerId] - 按客户筛选
   * @param {string} [options.salespersonId] - 按销售员筛选
   * @returns {Promise<Array<Object>>}
   */
  async getAgingAnalysis(options = {}) {
    const { customerId, salespersonId } = options;
    const nowTimestamp = now();
    const dayMs = MS_PER_DAY;
    const t30 = nowTimestamp - 30 * dayMs;
    const t60 = nowTimestamp - 60 * dayMs;
    const t90 = nowTimestamp - 90 * dayMs;

    let whereClause = "WHERE o.archived_at IS NULL AND o.status NOT IN ('void', 'rejected')";
    const filterParams = [];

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
        `WITH filtered_orders AS (
           SELECT o.id, o.created_at
           FROM orders o
           ${whereClause}
         ),
         order_amounts AS (
           SELECT
             fo.id AS order_id,
             fo.created_at,
             COALESCE(SUM(${ORDER_LINE_NET_AMOUNT_SQL}), 0) AS order_amount
           FROM filtered_orders fo
           LEFT JOIN order_lines ol ON ol.order_id = fo.id
           LEFT JOIN product_variants pv ON ol.variant_id = pv.id
           GROUP BY fo.id, fo.created_at
         ),
         order_payments AS (
           SELECT p.order_id, SUM(p.amount) AS total_paid
           FROM payments p
           WHERE p.order_id IN (SELECT id FROM filtered_orders)
           GROUP BY p.order_id
         )
         SELECT
           SUM(CASE WHEN oa.created_at >= ? THEN 1 ELSE 0 END) AS count_0_30,
           SUM(CASE WHEN oa.created_at >= ? AND oa.created_at < ? THEN 1 ELSE 0 END) AS count_31_60,
           SUM(CASE WHEN oa.created_at >= ? AND oa.created_at < ? THEN 1 ELSE 0 END) AS count_61_90,
           SUM(CASE WHEN oa.created_at < ? THEN 1 ELSE 0 END) AS count_90_plus,
           COALESCE(SUM(CASE WHEN oa.created_at >= ? THEN op.total_paid ELSE 0 END), 0) AS paid_0_30,
           COALESCE(SUM(CASE WHEN oa.created_at >= ? AND oa.created_at < ? THEN op.total_paid ELSE 0 END), 0) AS paid_31_60,
           COALESCE(SUM(CASE WHEN oa.created_at >= ? AND oa.created_at < ? THEN op.total_paid ELSE 0 END), 0) AS paid_61_90,
           COALESCE(SUM(CASE WHEN oa.created_at < ? THEN op.total_paid ELSE 0 END), 0) AS paid_90_plus,
           COALESCE(SUM(CASE WHEN oa.created_at >= ? THEN oa.order_amount ELSE 0 END), 0) AS amount_0_30,
           COALESCE(SUM(CASE WHEN oa.created_at >= ? AND oa.created_at < ? THEN oa.order_amount ELSE 0 END), 0) AS amount_31_60,
           COALESCE(SUM(CASE WHEN oa.created_at >= ? AND oa.created_at < ? THEN oa.order_amount ELSE 0 END), 0) AS amount_61_90,
           COALESCE(SUM(CASE WHEN oa.created_at < ? THEN oa.order_amount ELSE 0 END), 0) AS amount_90_plus
         FROM order_amounts oa
         LEFT JOIN order_payments op ON op.order_id = oa.order_id`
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
        t90
      )
      .first();

    return this._mapAgingBuckets(row);
  }

  /**
   * 获取欠款最多的客户列表
   * @param {number} [limit=10] - 返回数量
   * @returns {Promise<Array<Object>>}
   */
  async getTopDebtors(limit = 10, options = {}) {
    const storeIds = options?.storeIds;
    let storeWhere = '';
    const storeParams = [];
    if (Array.isArray(storeIds)) {
      const scoped = [...new Set(storeIds.filter(Boolean))].slice(0, 50);
      if (scoped.length === 0) return [];
      storeWhere = ` AND o.store_id IN (${scoped.map(() => '?').join(', ')})`;
      storeParams.push(...scoped);
    }

    const { results } = await this.db
      .prepare(
        `WITH order_amounts AS (
           SELECT
             o.id AS order_id,
             o.customer_id,
             COALESCE(SUM(${ORDER_LINE_NET_AMOUNT_SQL}), 0) AS order_total
           FROM orders o
           LEFT JOIN order_lines ol ON ol.order_id = o.id
           LEFT JOIN product_variants pv ON ol.variant_id = pv.id
           WHERE o.archived_at IS NULL AND o.status NOT IN ('void', 'rejected')${storeWhere}
           GROUP BY o.id, o.customer_id
         ),
         paid AS (
           SELECT order_id, SUM(amount) AS order_paid
           FROM payments
           WHERE order_id IN (SELECT order_id FROM order_amounts)
           GROUP BY order_id
         )
         SELECT
           c.id AS customer_id,
           c.name AS customer_name,
           c.company AS customer_company,
           COUNT(order_amounts.order_id) AS order_count,
           COALESCE(SUM(order_amounts.order_total), 0) AS sum_total_amount,
           COALESCE(SUM(paid.order_paid), 0) AS sum_total_paid,
           COALESCE(SUM(order_amounts.order_total), 0) AS total_amount,
           COALESCE(SUM(paid.order_paid), 0) AS total_paid
         FROM order_amounts
         JOIN customers c ON order_amounts.customer_id = c.id
         LEFT JOIN paid ON paid.order_id = order_amounts.order_id
         GROUP BY c.id, c.name, c.company
         HAVING ROUND(COALESCE(SUM(paid.order_paid), 0), 2) < ROUND(COALESCE(SUM(order_amounts.order_total), 0), 2)
         ORDER BY (COALESCE(SUM(order_amounts.order_total), 0) - COALESCE(SUM(paid.order_paid), 0)) DESC
         LIMIT ?`
      )
      .bind(...storeParams, limit)
      .all();

    return results.map((row) => ({
      customerId: row.customer_id,
      customerName: row.customer_name,
      customerCompany: row.customer_company,
      orderCount: row.order_count,
      totalAmount: row.sum_total_amount ?? row.total_amount,
      totalPaid: row.sum_total_paid ?? row.total_paid,
      outstanding:
        (row.sum_total_amount ?? row.total_amount) - (row.sum_total_paid ?? row.total_paid),
    }));
  }
}
