/**
 * 利润数据仓库 (Profit Repository · ORD-05 单一 SQL 下推利润引擎)
 * ===============================================================
 *
 * SOTA 架构保证：
 * 1. 将采购单成本拆分为严格唯一键的两个 CTE：`poi_by_line (GROUP BY order_line_id)`
 *    与 `poi_legacy (GROUP BY pre_order_id, product_id, COALESCE(variant_id, ''))`，
 *    从数学上彻底杜绝 1:N JOIN 扇出导致收入与成本被双计/多计；
 * 2. 收入与成本统一以 `ORDER_LINE_NET_QTY_SQL` / `ORDER_LINE_NET_AMOUNT_SQL` 扣减
 *    已取消数量与非取消 `order_returns` 退货数量；
 * 3. 提供全量 SQL 下推聚合方法（`getProfitSummarySql`、`getProfitByProductSql`、`getProfitTrendSql`），
 *    彻底消除 10,000 行拉进内存的静默截断，并供 `ProfitService` 与 `OrderStatsRepository` 共享同一真源。
 *
 * @module repositories/ProfitRepository
 */

import { chinaDateExpr, chinaDateExprAliased } from '../lib/db/date-sql.js';
import { query, queryFirst } from '../lib/db/query.js';
import {
  buildOrderLineReturnsCte,
  ORDER_LINE_JOINED_NET_AMOUNT_SQL,
  ORDER_LINE_JOINED_NET_QTY_SQL,
} from '../api/utils/order-amount-sql.js';
import { roundMoney, subtractMoney } from '../../shared/utils/money.js';

const DEFAULT_PROFIT_LINES_LIMIT = 10000;
const MAX_PROFIT_LINES_LIMIT = 50000;
const SINGLE_ORDER_PROFIT_LINES_LIMIT = 5000;
const MAX_TOP_PRODUCTS_LIMIT = 200;

function resolveProfitLinesLimit(limit) {
  const numeric = Number(limit);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return DEFAULT_PROFIT_LINES_LIMIT;
  }
  return Math.min(Math.floor(numeric), MAX_PROFIT_LINES_LIMIT);
}

function normalizeStoreIdsFilter(storeIds) {
  if (storeIds === undefined || storeIds === null) return null;
  // P1-7：门店作用域类型非法时严格 Fail-Closed 返回空集，绝不静默放行全库数据
  if (!Array.isArray(storeIds)) return [];
  return [...new Set(storeIds.filter((id) => typeof id === 'string' && id.trim() !== ''))];
}

function weightedCostExpr(column) {
  return `CASE
            WHEN COALESCE(SUM(COALESCE(poi_raw.received_qty, 0)), 0) > 0
              THEN SUM(COALESCE(poi_raw.received_qty, 0) * COALESCE(poi_raw.${column}, 0)) / SUM(COALESCE(poi_raw.received_qty, 0))
            WHEN COALESCE(SUM(MAX(COALESCE(poi_raw.quantity, 0) - COALESCE(poi_raw.cancelled_qty, 0), 0)), 0) > 0
              THEN SUM(MAX(COALESCE(poi_raw.quantity, 0) - COALESCE(poi_raw.cancelled_qty, 0), 0) * COALESCE(poi_raw.${column}, 0))
                / SUM(MAX(COALESCE(poi_raw.quantity, 0) - COALESCE(poi_raw.cancelled_qty, 0), 0))
            ELSE MAX(poi_raw.${column})
          END`;
}

/**
 * 构建去重后的采购成本 CTE（poi_by_line + poi_legacy）与 JOIN 子句：
 * - `poi_by_line` 按 `order_line_id` 唯一分组（现代精确行绑定）；
 * - `poi_legacy` 按 `(pre_order_id, product_id, COALESCE(variant_id, ''))` 唯一分组，
 *   且仅在 `pbl.order_line_id IS NULL` 时生效；
 * 保证每条 `order_lines` 行在 JOIN 后严格产出 1 行，永不扇出。
 */
export function buildDeduplicatedPoCostCtes(cteAlias = 'target_lines') {
  const ctes = `poi_by_line AS (
        SELECT
          poi_raw.order_line_id,
          ${weightedCostExpr('unit_cost')} AS unit_cost,
          ${weightedCostExpr('allocated_freight')} AS allocated_freight,
          ${weightedCostExpr('allocated_tariff')} AS allocated_tariff
        FROM purchase_order_items poi_raw
        INNER JOIN purchase_orders po ON po.id = poi_raw.po_id
        WHERE po.status NOT IN ('draft', 'cancelled')
          AND (COALESCE(poi_raw.received_qty, 0) > 0 OR COALESCE(poi_raw.display_status, 'open') != 'cancelled')
          AND poi_raw.order_line_id IS NOT NULL
          AND poi_raw.order_line_id IN (SELECT id FROM ${cteAlias})
        GROUP BY poi_raw.order_line_id
      ),
      poi_legacy AS (
        SELECT
          poi_raw.pre_order_id,
          poi_raw.product_id,
          COALESCE(poi_raw.variant_id, '') AS variant_key,
          ${weightedCostExpr('unit_cost')} AS unit_cost,
          ${weightedCostExpr('allocated_freight')} AS allocated_freight,
          ${weightedCostExpr('allocated_tariff')} AS allocated_tariff
        FROM purchase_order_items poi_raw
        INNER JOIN purchase_orders po ON po.id = poi_raw.po_id
        WHERE po.status NOT IN ('draft', 'cancelled')
          AND (COALESCE(poi_raw.received_qty, 0) > 0 OR COALESCE(poi_raw.display_status, 'open') != 'cancelled')
          AND poi_raw.order_line_id IS NULL
          AND poi_raw.pre_order_id IS NOT NULL
          AND poi_raw.pre_order_id IN (SELECT order_id FROM ${cteAlias})
        GROUP BY poi_raw.pre_order_id, poi_raw.product_id, COALESCE(poi_raw.variant_id, '')
      )`;

  const joins = `LEFT JOIN poi_by_line pbl ON pbl.order_line_id = ol.id
      LEFT JOIN poi_legacy pl ON pbl.order_line_id IS NULL
        AND pl.pre_order_id = ol.order_id
        AND pl.product_id = ol.product_id
        AND pl.variant_key = COALESCE(ol.variant_id, '')`;

  return { ctes, joins };
}

/**
 * 单件有效成本 SQL 表达式（优先采购单到岸成本，兜底变体 cost_price，无成本则为 0）。
 * 依赖别名 `pbl`（poi_by_line）、`pl`（poi_legacy）、`pv`（product_variants）。
 */
export const EFFECTIVE_UNIT_COST_SQL = `CASE
      WHEN (COALESCE(pbl.unit_cost, pl.unit_cost, 0) + COALESCE(pbl.allocated_freight, pl.allocated_freight, 0) + COALESCE(pbl.allocated_tariff, pl.allocated_tariff, 0)) > 0
        THEN COALESCE(pbl.unit_cost, pl.unit_cost, 0) + COALESCE(pbl.allocated_freight, pl.allocated_freight, 0) + COALESCE(pbl.allocated_tariff, pl.allocated_tariff, 0)
      WHEN COALESCE(pv.cost_price, 0) > 0 THEN pv.cost_price
      ELSE 0
    END`;

function buildOrderFilterClause(filters = {}) {
  let whereClause = "o.archived_at IS NULL AND o.status NOT IN ('void', 'rejected')";
  const params = [];

  const scopedStores = normalizeStoreIdsFilter(filters.storeIds);
  if (scopedStores !== null) {
    if (scopedStores.length === 0) {
      return { empty: true, whereClause, params };
    }
    whereClause += ' AND o.store_id IN (SELECT value FROM json_each(?))';
    params.push(JSON.stringify(scopedStores));
  }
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
  if (filters.requireSnapshotName) {
    whereClause += " AND ol.snapshot_name IS NOT NULL AND ol.snapshot_name != ''";
  }

  return { empty: false, whereClause, params };
}

function attachTruncationMeta(rows, safeLimit, label) {
  const list = Array.isArray(rows) ? rows : [];
  const truncated = list.length > safeLimit;
  const sliced = truncated ? list.slice(0, safeLimit) : list;
  if (truncated) {
    console.warn(`[ProfitRepository] ${label} reached hard LIMIT ${safeLimit}; results truncated.`);
  }
  Object.defineProperty(sliced, 'truncated', {
    value: truncated,
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(sliced, 'limit', {
    value: safeLimit,
    enumerable: false,
    configurable: true,
  });
  return sliced;
}

export class ProfitRepository {
  /** @param {D1Database} db */
  constructor(db) {
    this.db = db;
  }

  /**
   * 查询单个订单的行级利润数据（去重 PO 成本 + 扣减非取消退货数量）
   * @param {string} orderId
   * @returns {Promise<Array>}
   */
  async findOrderLinesForProfit(orderId) {
    const { ctes, joins } = buildDeduplicatedPoCostCtes('target_lines');
    const { results } = await query(
      this.db,
      `
      WITH target_lines AS MATERIALIZED (
        SELECT
          ol.id,
          ol.order_id,
          ol.snapshot_name,
          ol.ordered_qty,
          ol.cancelled_qty,
          ol.product_id,
          ol.variant_id,
          ol.unit_price,
          ol.created_at
        FROM order_lines ol
        INNER JOIN orders o ON o.id = ol.order_id
        WHERE ol.order_id = ?
          AND o.archived_at IS NULL
          AND o.status NOT IN ('void', 'rejected')
        ORDER BY ol.created_at ASC
        LIMIT ${SINGLE_ORDER_PROFIT_LINES_LIMIT}
      ),
      ${buildOrderLineReturnsCte('target_lines', 'id')},
      ${ctes}
      SELECT
        ol.id AS order_line_id,
        ol.snapshot_name,
        ol.ordered_qty,
        ol.cancelled_qty,
        COALESCE(lr.returned_qty, 0) AS returned_qty,
        ol.product_id,
        ol.variant_id,
        COALESCE(ol.unit_price, pv.price) AS variant_price,
        pv.cost_price AS variant_cost_price,
        COALESCE(pbl.unit_cost, pl.unit_cost) AS po_unit_cost,
        COALESCE(pbl.allocated_freight, pl.allocated_freight) AS po_freight,
        COALESCE(pbl.allocated_tariff, pl.allocated_tariff) AS po_tariff
      FROM target_lines ol
      LEFT JOIN line_returns lr ON lr.order_line_id = ol.id
      LEFT JOIN product_variants pv ON pv.id = ol.variant_id
      ${joins}
      ORDER BY ol.created_at ASC
      `,
      [orderId],
      { label: 'profit.order.lines' }
    );
    return results || [];
  }

  /**
   * ORD-05：全量 SQL 下推利润总览聚合（零 10,000 行内存截断、零 1:N 扇出、扣减退货、支持 storeIds）
   */
  async getProfitSummarySql(filters = {}, { label = 'profit.summary.sql' } = {}) {
    const { empty, whereClause, params } = buildOrderFilterClause(filters);
    if (empty) {
      return {
        totalRevenue: 0,
        totalCost: 0,
        totalProfit: 0,
        margin: null,
        orderCount: 0,
        costCompleteOrderCount: 0,
        ordersWithCost: 0,
        ordersWithoutCost: 0,
      };
    }

    const { ctes, joins } = buildDeduplicatedPoCostCtes('target_lines');
    const row = await queryFirst(
      this.db,
      `
      WITH target_lines AS MATERIALIZED (
        SELECT
          o.id AS order_id,
          o.created_at AS order_created_at,
          ol.id,
          ol.ordered_qty,
          ol.cancelled_qty,
          ol.product_id,
          ol.variant_id,
          ol.unit_price
        FROM orders o
        INNER JOIN order_lines ol ON ol.order_id = o.id
        WHERE ${whereClause}
      ),
      ${buildOrderLineReturnsCte('target_lines', 'id')},
      ${ctes},
      line_facts AS (
        SELECT
          ol.order_id,
          (${ORDER_LINE_JOINED_NET_AMOUNT_SQL}) AS line_revenue,
          (${ORDER_LINE_JOINED_NET_QTY_SQL}) * (${EFFECTIVE_UNIT_COST_SQL}) AS line_cost,
          CASE WHEN (${EFFECTIVE_UNIT_COST_SQL}) > 0 THEN 1 ELSE 0 END AS has_cost
        FROM target_lines ol
        LEFT JOIN line_returns lr ON lr.order_line_id = ol.id
        LEFT JOIN product_variants pv ON pv.id = ol.variant_id
        ${joins}
      ),
      order_facts AS (
        SELECT
          order_id,
          COALESCE(SUM(line_revenue), 0) AS order_revenue,
          COALESCE(SUM(line_cost), 0) AS order_cost,
          MAX(has_cost) AS any_line_has_cost,
          MIN(has_cost) AS all_lines_have_cost
        FROM line_facts
        GROUP BY order_id
      )
      SELECT
        COALESCE(SUM(order_revenue), 0) AS total_revenue,
        COALESCE(SUM(order_cost), 0) AS total_cost,
        COUNT(*) AS total_orders,
        COALESCE(SUM(any_line_has_cost), 0) AS orders_with_cost,
        COALESCE(SUM(all_lines_have_cost), 0) AS cost_complete_orders
      FROM order_facts
      `,
      params,
      { label }
    );

    const totalRevenue = roundMoney(row?.total_revenue);
    const totalCost = roundMoney(row?.total_cost);
    const totalProfit = subtractMoney(totalRevenue, totalCost);
    const totalOrders = Number(row?.total_orders) || 0;
    const ordersWithCost = Number(row?.orders_with_cost) || 0;
    const costCompleteOrderCount = Number(row?.cost_complete_orders) || 0;

    return {
      totalRevenue,
      totalCost,
      totalProfit,
      margin: totalRevenue > 0 ? Math.round((totalProfit / totalRevenue) * 10000) / 100 : null,
      orderCount: totalOrders,
      costCompleteOrderCount,
      ordersWithCost,
      ordersWithoutCost: Math.max(0, totalOrders - ordersWithCost),
    };
  }

  /**
   * ORD-05：全量 SQL 下推按商品维度利润排行（零 10,000 行内存截断、零 1:N 扇出、扣减退货）
   */
  async getProfitByProductSql(
    limit = 10,
    filters = {},
    { label = 'profit.byProduct.sql' } = {}
  ) {
    const safeLimit = Math.min(Math.max(1, Math.trunc(Number(limit) || 10)), MAX_TOP_PRODUCTS_LIMIT);
    const { empty, whereClause, params } = buildOrderFilterClause(filters);
    if (empty) return [];

    const { ctes, joins } = buildDeduplicatedPoCostCtes('target_lines');
    const { results = [] } = await query(
      this.db,
      `
      WITH target_lines AS MATERIALIZED (
        SELECT
          o.id AS order_id,
          ol.id,
          COALESCE(NULLIF(TRIM(ol.snapshot_name), ''), '未知商品') AS product_name,
          ol.ordered_qty,
          ol.cancelled_qty,
          ol.product_id,
          ol.variant_id,
          ol.unit_price
        FROM orders o
        INNER JOIN order_lines ol ON ol.order_id = o.id
        WHERE ${whereClause}
      ),
      ${buildOrderLineReturnsCte('target_lines', 'id')},
      ${ctes}
      SELECT
        ol.product_name AS product_name,
        COALESCE(SUM(${ORDER_LINE_JOINED_NET_AMOUNT_SQL}), 0) AS revenue,
        COALESCE(SUM((${ORDER_LINE_JOINED_NET_QTY_SQL}) * (${EFFECTIVE_UNIT_COST_SQL})), 0) AS cost,
        COUNT(*) AS order_count
      FROM target_lines ol
      LEFT JOIN line_returns lr ON lr.order_line_id = ol.id
      LEFT JOIN product_variants pv ON pv.id = ol.variant_id
      ${joins}
      GROUP BY ol.product_name
      ORDER BY (revenue - cost) DESC
      LIMIT ?
      `,
      [...params, safeLimit],
      { label }
    );

    return results.map((row) => {
      const revenue = roundMoney(row.revenue);
      const cost = roundMoney(row.cost);
      const profit = subtractMoney(revenue, cost);
      return {
        productName: row.product_name,
        revenue,
        cost,
        profit,
        margin: revenue > 0 ? Math.round((profit / revenue) * 10000) / 100 : null,
        orderCount: Number(row.order_count) || 0,
      };
    });
  }

  /**
   * ORD-05：全量 SQL 下推利润日趋势聚合（零 10,000 行内存截断、零 1:N 扇出、扣减退货）
   */
  async getProfitTrendSql(
    startTimestamp,
    options = {},
    { label = 'profit.trend.sql' } = {}
  ) {
    const { empty, whereClause, params } = buildOrderFilterClause({
      ...options,
      startTimestamp,
    });
    if (empty) return [];

    const { ctes, joins } = buildDeduplicatedPoCostCtes('target_lines');
    const { results = [] } = await query(
      this.db,
      `
      WITH target_lines AS MATERIALIZED (
        SELECT
          o.id AS order_id,
          o.created_at AS order_created_at,
          ol.id,
          ol.ordered_qty,
          ol.cancelled_qty,
          ol.product_id,
          ol.variant_id,
          ol.unit_price
        FROM orders o
        INNER JOIN order_lines ol ON ol.order_id = o.id
        WHERE ${whereClause}
      ),
      ${buildOrderLineReturnsCte('target_lines', 'id')},
      ${ctes}
      SELECT
        ${chinaDateExpr('ol.order_created_at')} AS date,
        COALESCE(SUM(${ORDER_LINE_JOINED_NET_AMOUNT_SQL}), 0) AS revenue,
        COALESCE(SUM((${ORDER_LINE_JOINED_NET_QTY_SQL}) * (${EFFECTIVE_UNIT_COST_SQL})), 0) AS cost
      FROM target_lines ol
      LEFT JOIN line_returns lr ON lr.order_line_id = ol.id
      LEFT JOIN product_variants pv ON pv.id = ol.variant_id
      ${joins}
      GROUP BY date
      ORDER BY date ASC
      `,
      params,
      { label }
    );

    return results.map((row) => {
      const revenue = roundMoney(row.revenue);
      const cost = roundMoney(row.cost);
      return {
        date: row.date,
        revenue,
        cost,
        profit: subtractMoney(revenue, cost),
      };
    });
  }

  /**
   * 查询多订单的行级利润明细（保留明细导出/诊断能力，使用去重 CTE 并携带 returned_qty）
   */
  async findOrderLinesForProfitSummary(filters = {}) {
    const { empty, whereClause, params } = buildOrderFilterClause(filters);
    if (empty) return attachTruncationMeta([], resolveProfitLinesLimit(filters.limit), 'profit.summary.lines');
    const safeLimit = resolveProfitLinesLimit(filters.limit);
    params.push(safeLimit);

    const { ctes, joins } = buildDeduplicatedPoCostCtes('target_lines');
    const { results } = await query(
      this.db,
      `
      WITH target_lines AS MATERIALIZED (
        SELECT
          o.id AS order_id,
          o.created_at AS order_created_at,
          ol.id,
          ol.ordered_qty,
          ol.cancelled_qty,
          ol.product_id,
          ol.variant_id,
          ol.unit_price
        FROM orders o
        INNER JOIN order_lines ol ON ol.order_id = o.id
        WHERE ${whereClause}
        ORDER BY o.created_at DESC, ol.id DESC
        LIMIT ? + 1
      ),
      ${buildOrderLineReturnsCte('target_lines', 'id')},
      ${ctes}
      SELECT
        ol.order_id,
        ol.id AS order_line_id,
        ol.ordered_qty,
        ol.cancelled_qty,
        COALESCE(lr.returned_qty, 0) AS returned_qty,
        ol.product_id,
        ol.variant_id,
        COALESCE(ol.unit_price, pv.price) AS variant_price,
        pv.cost_price AS variant_cost_price,
        COALESCE(pbl.unit_cost, pl.unit_cost) AS po_unit_cost,
        COALESCE(pbl.allocated_freight, pl.allocated_freight) AS po_freight,
        COALESCE(pbl.allocated_tariff, pl.allocated_tariff) AS po_tariff
      FROM target_lines ol
      LEFT JOIN line_returns lr ON lr.order_line_id = ol.id
      LEFT JOIN product_variants pv ON pv.id = ol.variant_id
      ${joins}
      ORDER BY ol.order_created_at DESC, ol.id DESC
      `,
      params,
      { label: 'profit.summary.lines' }
    );
    return attachTruncationMeta(results, safeLimit, 'profit.summary.lines');
  }

  async findOrderLinesForProfitByProduct(filters = {}) {
    const { empty, whereClause, params } = buildOrderFilterClause(filters);
    if (empty) return attachTruncationMeta([], resolveProfitLinesLimit(filters.limit), 'profit.byProduct.lines');
    const safeLimit = resolveProfitLinesLimit(filters.limit);
    params.push(safeLimit);

    const { ctes, joins } = buildDeduplicatedPoCostCtes('target_lines');
    const { results } = await query(
      this.db,
      `
      WITH target_lines AS MATERIALIZED (
        SELECT
          o.id AS order_id,
          o.created_at AS order_created_at,
          ol.id,
          ol.snapshot_name,
          ol.ordered_qty,
          ol.cancelled_qty,
          ol.product_id,
          ol.variant_id,
          ol.unit_price
        FROM orders o
        INNER JOIN order_lines ol ON ol.order_id = o.id
        WHERE ${whereClause}
        ORDER BY o.created_at DESC, ol.id DESC
        LIMIT ? + 1
      ),
      ${buildOrderLineReturnsCte('target_lines', 'id')},
      ${ctes}
      SELECT
        ol.snapshot_name AS product_name,
        ol.ordered_qty,
        ol.cancelled_qty,
        COALESCE(lr.returned_qty, 0) AS returned_qty,
        ol.product_id,
        ol.variant_id,
        COALESCE(ol.unit_price, pv.price) AS variant_price,
        pv.cost_price AS variant_cost_price,
        COALESCE(pbl.unit_cost, pl.unit_cost) AS po_unit_cost,
        COALESCE(pbl.allocated_freight, pl.allocated_freight) AS po_freight,
        COALESCE(pbl.allocated_tariff, pl.allocated_tariff) AS po_tariff
      FROM target_lines ol
      LEFT JOIN line_returns lr ON lr.order_line_id = ol.id
      LEFT JOIN product_variants pv ON pv.id = ol.variant_id
      ${joins}
      ORDER BY ol.order_created_at DESC, ol.id DESC
      `,
      params,
      { label: 'profit.byProduct.lines' }
    );
    return attachTruncationMeta(results, safeLimit, 'profit.byProduct.lines');
  }

  async findOrderLinesForProfitTrend(startTimestamp, options = {}) {
    const safeLimit = resolveProfitLinesLimit(options?.limit);
    // P1-7：与 getProfitTrendSql 共享同一 buildOrderFilterClause，严格强制 storeIds、endTimestamp、status 过滤且非法/空作用域 Fail-Closed
    const { empty, whereClause, params } = buildOrderFilterClause({
      ...options,
      startTimestamp,
    });
    if (empty) {
      return attachTruncationMeta([], safeLimit, 'profit.trend.lines');
    }

    const { ctes, joins } = buildDeduplicatedPoCostCtes('target_lines');
    const { results } = await query(
      this.db,
      `
      WITH target_lines AS MATERIALIZED (
        SELECT
          o.id AS order_id,
          o.created_at AS order_created_at,
          ${chinaDateExprAliased('o')} AS date,
          ol.id,
          ol.ordered_qty,
          ol.cancelled_qty,
          ol.product_id,
          ol.variant_id,
          ol.unit_price
        FROM orders o
        INNER JOIN order_lines ol ON ol.order_id = o.id
        WHERE ${whereClause}
        ORDER BY o.created_at DESC, ol.id DESC
        LIMIT ? + 1
      ),
      ${buildOrderLineReturnsCte('target_lines', 'id')},
      ${ctes}
      SELECT
        ol.date,
        ol.ordered_qty,
        ol.cancelled_qty,
        COALESCE(lr.returned_qty, 0) AS returned_qty,
        ol.product_id,
        ol.variant_id,
        COALESCE(ol.unit_price, pv.price) AS variant_price,
        pv.cost_price AS variant_cost_price,
        COALESCE(pbl.unit_cost, pl.unit_cost) AS po_unit_cost,
        COALESCE(pbl.allocated_freight, pl.allocated_freight) AS po_freight,
        COALESCE(pbl.allocated_tariff, pl.allocated_tariff) AS po_tariff
      FROM target_lines ol
      LEFT JOIN line_returns lr ON lr.order_line_id = ol.id
      LEFT JOIN product_variants pv ON pv.id = ol.variant_id
      ${joins}
      ORDER BY ol.order_created_at DESC, ol.id DESC
      `,
      [...params, safeLimit],
      { label: 'profit.trend.lines' }
    );
    return attachTruncationMeta(results, safeLimit, 'profit.trend.lines');
  }
}
