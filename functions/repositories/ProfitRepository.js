/**
 * 利润数据仓库 (Profit Repository)
 * ===================================
 *
 * 封装利润核算所需的 SQL 查询，供 ProfitService 调用。
 *
 * @module repositories/ProfitRepository
 */

import { chinaDateExprAliased } from '../lib/db/date-sql.js';
import { query } from '../lib/db/query.js';

const DEFAULT_PROFIT_LINES_LIMIT = 10000;
const MAX_PROFIT_LINES_LIMIT = 50000;
const SINGLE_ORDER_PROFIT_LINES_LIMIT = 5000;

function resolveProfitLinesLimit(limit) {
  const numeric = Number(limit);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return DEFAULT_PROFIT_LINES_LIMIT;
  }
  return Math.min(Math.floor(numeric), MAX_PROFIT_LINES_LIMIT);
}

function purchaseOrderItemCostJoinClause() {
  return `LEFT JOIN (
        SELECT
          poi_raw.order_line_id,
          poi_raw.pre_order_id,
          poi_raw.product_id,
          poi_raw.variant_id,
          CASE
            WHEN COALESCE(SUM(poi_raw.quantity), 0) > 0 THEN SUM(poi_raw.quantity * COALESCE(poi_raw.unit_cost, 0)) / SUM(poi_raw.quantity)
            ELSE MAX(poi_raw.unit_cost)
          END AS unit_cost,
          CASE
            WHEN COALESCE(SUM(poi_raw.quantity), 0) > 0 THEN SUM(poi_raw.quantity * COALESCE(poi_raw.allocated_freight, 0)) / SUM(poi_raw.quantity)
            ELSE MAX(poi_raw.allocated_freight)
          END AS allocated_freight,
          CASE
            WHEN COALESCE(SUM(poi_raw.quantity), 0) > 0 THEN SUM(poi_raw.quantity * COALESCE(poi_raw.allocated_tariff, 0)) / SUM(poi_raw.quantity)
            ELSE MAX(poi_raw.allocated_tariff)
          END AS allocated_tariff
        FROM purchase_order_items poi_raw
        INNER JOIN purchase_orders po ON po.id = poi_raw.po_id
        WHERE po.status NOT IN ('draft', 'cancelled')
        GROUP BY poi_raw.order_line_id, poi_raw.pre_order_id, poi_raw.product_id, poi_raw.variant_id
      ) poi ON (
        poi.order_line_id = ol.id
        OR (
          poi.order_line_id IS NULL
          AND poi.pre_order_id = ol.order_id
          AND poi.product_id = ol.product_id
          AND (poi.variant_id = ol.variant_id OR (poi.variant_id IS NULL AND ol.variant_id IS NULL))
          AND NOT EXISTS (
            SELECT 1
            FROM purchase_order_items modern_poi
            INNER JOIN purchase_orders modern_po ON modern_po.id = modern_poi.po_id
            WHERE modern_poi.order_line_id = ol.id
              AND modern_po.status NOT IN ('draft', 'cancelled')
          )
        )
      )`;
}

export class ProfitRepository {
  /** @param {D1Database} db */
  constructor(db) {
    this.db = db;
  }

  /**
   * 查询单个订单的行级利润数据
   * @param {string} orderId
   * @returns {Promise<Array>}
   */
  async findOrderLinesForProfit(orderId) {
    const { results } = await query(
      this.db,
      `
      SELECT
        ol.id AS order_line_id,
        ol.snapshot_name,
        ol.ordered_qty,
        ol.cancelled_qty,
        ol.product_id,
        ol.variant_id,
        COALESCE(ol.unit_price, pv.price) AS variant_price,
        pv.cost_price AS variant_cost_price,
        poi.unit_cost AS po_unit_cost,
        poi.allocated_freight AS po_freight,
        poi.allocated_tariff AS po_tariff
      FROM order_lines ol
      INNER JOIN orders o ON o.id = ol.order_id
      LEFT JOIN product_variants pv ON pv.id = ol.variant_id
      ${purchaseOrderItemCostJoinClause()}
      WHERE ol.order_id = ?
        AND o.archived_at IS NULL
        -- R8（F8）：作废/驳回订单不计利润（与 OrderStatsRepository 口径对齐）
        AND o.status NOT IN ('void', 'rejected')
      ORDER BY ol.created_at ASC
      LIMIT ${SINGLE_ORDER_PROFIT_LINES_LIMIT}
      `,
      [orderId],
      { label: 'profit.order.lines' }
    );
    return results || [];
  }

  /**
   * 查询多订单的行级利润数据（用于统计）
   * @param {Object} [filters]
   * @param {number} [filters.startTimestamp]
   * @param {number} [filters.endTimestamp]
   * @param {string} [filters.status]
   * @returns {Promise<Array>}
   */
  async findOrderLinesForProfitSummary(filters = {}) {
    // R8（F8）：默认排除 void/rejected（显式 status 过滤时以调用方为准，
    // 但 void/rejected 始终排除——利润统计不应包含作废单）
    let whereClause = "o.archived_at IS NULL AND o.status NOT IN ('void', 'rejected')";
    const params = [];

    if (filters.startTimestamp) {
      whereClause += ' AND o.created_at >= ?';
      params.push(filters.startTimestamp);
    }
    if (filters.endTimestamp) {
      whereClause += ' AND o.created_at <= ?';
      params.push(filters.endTimestamp);
    }
    if (filters.status) {
      whereClause += ' AND o.status = ?';
      params.push(filters.status);
    }
    const safeLimit = resolveProfitLinesLimit(filters.limit);
    params.push(safeLimit);

    const { results } = await query(
      this.db,
      `
      SELECT
        o.id AS order_id,
        ol.id AS order_line_id,
        ol.ordered_qty,
        ol.cancelled_qty,
        ol.product_id,
        ol.variant_id,
        COALESCE(ol.unit_price, pv.price) AS variant_price,
        pv.cost_price AS variant_cost_price,
        poi.unit_cost AS po_unit_cost,
        poi.allocated_freight AS po_freight,
        poi.allocated_tariff AS po_tariff
      FROM orders o
      INNER JOIN order_lines ol ON ol.order_id = o.id
      LEFT JOIN product_variants pv ON pv.id = ol.variant_id
      ${purchaseOrderItemCostJoinClause()}
      WHERE ${whereClause}
      ORDER BY o.created_at DESC, ol.id DESC
      LIMIT ?
      `,
      params,
      { label: 'profit.summary.lines' }
    );
    return results || [];
  }

  /**
   * 查询商品维度利润数据
   * @param {Object} [filters]
   * @returns {Promise<Array>}
   */
  async findOrderLinesForProfitByProduct(filters = {}) {
    // R8（F8）：利润统计排除作废/驳回订单，数量取净数量（cancelled_qty 由
    // 服务层扣减）
    let whereClause = "o.archived_at IS NULL AND o.status NOT IN ('void', 'rejected')";
    const params = [];

    if (filters.startTimestamp) {
      whereClause += ' AND o.created_at >= ?';
      params.push(filters.startTimestamp);
    }
    if (filters.endTimestamp) {
      whereClause += ' AND o.created_at <= ?';
      params.push(filters.endTimestamp);
    }
    const safeLimit = resolveProfitLinesLimit(filters.limit);
    params.push(safeLimit);

    const { results } = await query(
      this.db,
      `
      SELECT
        ol.snapshot_name AS product_name,
        ol.ordered_qty,
        ol.cancelled_qty,
        ol.product_id,
        ol.variant_id,
        COALESCE(ol.unit_price, pv.price) AS variant_price,
        pv.cost_price AS variant_cost_price,
        poi.unit_cost AS po_unit_cost,
        poi.allocated_freight AS po_freight,
        poi.allocated_tariff AS po_tariff
      FROM orders o
      INNER JOIN order_lines ol ON ol.order_id = o.id
      LEFT JOIN product_variants pv ON pv.id = ol.variant_id
      ${purchaseOrderItemCostJoinClause()}
      WHERE ${whereClause}
      ORDER BY o.created_at DESC, ol.id DESC
      LIMIT ?
      `,
      params,
      { label: 'profit.byProduct.lines' }
    );
    return results || [];
  }

  /**
   * 查询利润趋势数据（按日）
   * @param {number} startTimestamp
   * @param {Object} [options]
   * @param {number} [options.limit]
   * @returns {Promise<Array>}
   */
  async findOrderLinesForProfitTrend(startTimestamp, options = {}) {
    const safeLimit = resolveProfitLinesLimit(options?.limit);
    const { results } = await query(
      this.db,
      `
      SELECT
        ${chinaDateExprAliased('o')} AS date,
        ol.ordered_qty,
        ol.cancelled_qty,
        ol.product_id,
        ol.variant_id,
        COALESCE(ol.unit_price, pv.price) AS variant_price,
        pv.cost_price AS variant_cost_price,
        poi.unit_cost AS po_unit_cost,
        poi.allocated_freight AS po_freight,
        poi.allocated_tariff AS po_tariff
      FROM orders o
      INNER JOIN order_lines ol ON ol.order_id = o.id
      LEFT JOIN product_variants pv ON pv.id = ol.variant_id
      ${purchaseOrderItemCostJoinClause()}
      WHERE o.archived_at IS NULL
        AND o.status NOT IN ('void', 'rejected')
        AND o.created_at >= ?
      ORDER BY o.created_at DESC, ol.id DESC
      LIMIT ?
      `,
      [startTimestamp, safeLimit],
      { label: 'profit.trend.lines' }
    );
    return results || [];
  }
}
