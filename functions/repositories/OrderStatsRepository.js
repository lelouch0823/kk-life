/**
 * 订单统计仓库 (Order Stats Repository)
 * ===================================
 *
 * 负责订单相关的统计查询，将统计逻辑从主 OrderRepository 中分离。
 * - ORD-05：利润统计统一委托 `ProfitRepository` 单一去重 SQL 下推引擎，消除双份利润 SQL 与 1:N 扇出；
 * - 跨域协同（w2-ai-engine）：`getRecentPending` 兼容增量返回 `summaryName` 与 `salespersonName`；
 * - ORD-10：`getSalespersonStats` 补 `storeIds`（json_each）与有界 `LIMIT`；`getAdminStats` 升级 `json_each(?)`。
 */

import { parseJsonObject } from '../api/utils/json.js';
import { chinaDateExpr, chinaHourExpr } from '../lib/db/date-sql.js';
import { query, queryFirst } from '../lib/db/query.js';
import { ProfitRepository } from './ProfitRepository.js';
import {
  ORDER_SUMMARY_EFFECTIVE_DELIVERY_STATUS_SQL,
  ORDER_SUMMARY_PROJECTION_JOIN,
} from './order/summary-projection.js';

const DEFAULT_SALESPERSON_STATS_LIMIT = 200;
const MAX_SALESPERSON_STATS_LIMIT = 1000;

export class OrderStatsRepository {
  constructor(db) {
    this.db = db;
    this.profitRepo = new ProfitRepository(db);
  }

  async runQuery(sql, bindings = [], label) {
    return query(this.db, sql, bindings, { label });
  }

  async runQueryFirst(sql, bindings = [], label) {
    return queryFirst(this.db, sql, bindings, { label });
  }

  /**
   * 获取最近的待处理订单（兼容增量返回 summaryName 与 salespersonName 供 AIReportService 消费）
   * @param {number} limit
   * @returns {Promise<Array>}
   */
  async getRecentPending(limit = 5) {
    const safeLimit = Math.min(Math.max(1, Math.trunc(Number(limit) || 5)), 100);
    const result = await this.runQuery(
      `
            SELECT o.id, o.order_no, o.summary_name, o.current_data, o.created_at, o.status,
                   s.name AS salesperson_name
            FROM orders o
            LEFT JOIN salespersons s ON s.id = o.salesperson_id
            WHERE o.archived_at IS NULL AND o.status = 'pending'
            ORDER BY o.created_at DESC
            LIMIT ?
        `,
      [safeLimit],
      'order.stats.recentPending'
    );

    return (result.results || []).map((order) => {
      const data = parseJsonObject(order.current_data, {});
      const summaryName =
        (typeof order.summary_name === 'string' && order.summary_name.trim()) ||
        (typeof data.name === 'string' ? data.name : '') ||
        '';
      return {
        id: order.id,
        orderNo: order.order_no,
        name: data.name || summaryName || '',
        summaryName,
        salespersonName: order.salesperson_name || '',
        createdAt: order.created_at,
        status: order.status,
      };
    });
  }

  /**
   * 统计指定时间之后创建的订单数
   */
  async countCreatedAfter(timestamp) {
    const result = await this.runQueryFirst(
      `
            SELECT COUNT(*) as count FROM orders WHERE archived_at IS NULL AND created_at >= ?
        `,
      [timestamp],
      'order.stats.countCreatedAfter'
    );
    return result?.count || 0;
  }

  /**
   * 按状态统计订单数
   */
  async countByStatus(status) {
    const result = await this.runQueryFirst(
      `
            SELECT COUNT(*) as count FROM orders WHERE archived_at IS NULL AND status = ?
        `,
      [status],
      'order.stats.countByStatus'
    );
    return result?.count || 0;
  }

  /**
   * 统计指定时间范围内创建的订单数
   */
  async countCreatedBetween(startTimestamp, endTimestamp) {
    const result = await this.runQueryFirst(
      `
            SELECT COUNT(*) as count FROM orders 
            WHERE archived_at IS NULL AND created_at >= ? AND created_at < ?
        `,
      [startTimestamp, endTimestamp],
      'order.stats.countCreatedBetween'
    );
    return result?.count || 0;
  }

  /**
   * 获取销售员的订单统计
   */
  async getSalesStats(salespersonId, todayStart) {
    const [totalResult, todayResult, pendingResult] = await Promise.all([
      this.runQueryFirst(
        `
                SELECT COUNT(*) as count FROM orders WHERE archived_at IS NULL AND salesperson_id = ?
            `,
        [salespersonId],
        'order.stats.sales.total'
      ),
      this.runQueryFirst(
        `
                SELECT COUNT(*) as count FROM orders 
                WHERE archived_at IS NULL AND salesperson_id = ? AND created_at >= ?
            `,
        [salespersonId, todayStart],
        'order.stats.sales.today'
      ),
      this.runQueryFirst(
        `
                SELECT COUNT(*) as count FROM orders 
                WHERE archived_at IS NULL AND salesperson_id = ? AND status = 'pending'
            `,
        [salespersonId],
        'order.stats.sales.pending'
      ),
    ]);

    return {
      total: totalResult.count,
      today: todayResult.count,
      pending: pendingResult.count,
    };
  }

  /**
   * 获取销售员完整统计（含趋势）
   */
  async getSalesFullStats(salespersonId, monthStart) {
    const [totalResult, completedResult, monthResult, trendResult] = await Promise.all([
      this.runQueryFirst(
        `
                SELECT COUNT(*) as count FROM orders WHERE archived_at IS NULL AND salesperson_id = ?
            `,
        [salespersonId],
        'order.stats.salesFull.total'
      ),
      this.runQueryFirst(
        `
                SELECT COUNT(*) as count FROM orders 
                WHERE archived_at IS NULL AND salesperson_id = ? AND status IN ('fulfilled', 'delivered')
            `,
        [salespersonId],
        'order.stats.salesFull.completed'
      ),
      this.runQueryFirst(
        `
                SELECT COUNT(*) as count FROM orders 
                WHERE archived_at IS NULL AND salesperson_id = ? AND created_at >= ?
            `,
        [salespersonId, monthStart],
        'order.stats.salesFull.month'
      ),
      this.runQuery(
        `
                SELECT ${chinaDateExpr()} as date, COUNT(*) as count
                FROM orders
                WHERE archived_at IS NULL AND salesperson_id = ? AND created_at >= ?
                GROUP BY ${chinaDateExpr()}
                ORDER BY date ASC
            `,
        [salespersonId, monthStart],
        'order.stats.salesFull.trend'
      ),
    ]);

    return {
      total: totalResult.count,
      completed: completedResult.count,
      month: monthResult.count,
      trend: trendResult.results,
    };
  }

  /**
   * 获取管理端订单统计（含状态分布，使用 json_each(?) 消除 80 店截断）
   */
  async getAdminStats(todayStart, weekStart, monthStart, { storeIds = null } = {}) {
    if (Array.isArray(storeIds) && storeIds.length === 0) {
      return {
        today: 0,
        week: 0,
        month: 0,
        statusDistribution: {},
        deliveryStatusDistribution: {},
        awaitingDelivery: 0,
        delivered: 0,
        partiallyReturned: 0,
        returned: 0,
        recentTrend: [],
      };
    }

    const scopedStores = Array.isArray(storeIds) ? [...new Set(storeIds.filter(Boolean))] : null;
    if (scopedStores !== null && scopedStores.length === 0) {
      return {
        today: 0,
        week: 0,
        month: 0,
        statusDistribution: {},
        deliveryStatusDistribution: {},
        awaitingDelivery: 0,
        delivered: 0,
        partiallyReturned: 0,
        returned: 0,
        recentTrend: [],
      };
    }
    const storeClausePlain =
      scopedStores !== null ? ' AND store_id IN (SELECT value FROM json_each(?))' : '';
    const storeClauseAliased =
      scopedStores !== null ? ' AND o.store_id IN (SELECT value FROM json_each(?))' : '';
    const storeBindings = scopedStores !== null ? [JSON.stringify(scopedStores)] : [];

    const [
      todayResult,
      weekResult,
      monthResult,
      statusDistribution,
      deliveryStatusDistribution,
      awaitingDeliveryResult,
      recentTrend,
    ] = await Promise.all([
      this.runQueryFirst(
        `
                SELECT COUNT(*) as count FROM orders WHERE archived_at IS NULL AND created_at >= ?${storeClausePlain}
            `,
        [todayStart, ...storeBindings],
        'order.stats.admin.today'
      ),
      this.runQueryFirst(
        `
                SELECT COUNT(*) as count FROM orders WHERE archived_at IS NULL AND created_at >= ?${storeClausePlain}
            `,
        [weekStart, ...storeBindings],
        'order.stats.admin.week'
      ),
      this.runQueryFirst(
        `
                SELECT COUNT(*) as count FROM orders WHERE archived_at IS NULL AND created_at >= ?${storeClausePlain}
            `,
        [monthStart, ...storeBindings],
        'order.stats.admin.month'
      ),
      this.runQuery(
        `
                SELECT status, COUNT(*) as count FROM orders WHERE archived_at IS NULL${storeClausePlain} GROUP BY status
            `,
        [...storeBindings],
        'order.stats.admin.statusDistribution'
      ),
      this.runQuery(
        `
                SELECT ${ORDER_SUMMARY_EFFECTIVE_DELIVERY_STATUS_SQL} as status, COUNT(*) as count
                FROM orders o
                ${ORDER_SUMMARY_PROJECTION_JOIN}
                WHERE o.archived_at IS NULL${storeClauseAliased}
                GROUP BY ${ORDER_SUMMARY_EFFECTIVE_DELIVERY_STATUS_SQL}
            `,
        [...storeBindings],
        'order.stats.admin.deliveryStatusDistribution'
      ),
      this.runQueryFirst(
        `
                SELECT COUNT(*) as count
                FROM (
                    SELECT
                      LOWER(TRIM(COALESCE(o.status, ''))) AS normalized_status,
                      ${ORDER_SUMMARY_EFFECTIVE_DELIVERY_STATUS_SQL} AS effective_delivery_status
                    FROM orders o
                    ${ORDER_SUMMARY_PROJECTION_JOIN}
                    WHERE o.archived_at IS NULL${storeClauseAliased}
                )
                WHERE normalized_status IN ('fulfilled', 'delivered')
                  AND effective_delivery_status = 'in_transit'
            `,
        [...storeBindings],
        'order.stats.admin.awaitingDelivery'
      ),
      this.runQuery(
        `
                SELECT ${chinaDateExpr()} as date, COUNT(*) as count
                FROM orders
                WHERE archived_at IS NULL AND created_at >= ?${storeClausePlain}
                GROUP BY date ORDER BY date
            `,
        [monthStart, ...storeBindings],
        'order.stats.admin.recentTrend'
      ),
    ]);
    return {
      today: todayResult.count,
      week: weekResult.count,
      month: monthResult.count,
      statusDistribution: statusDistribution.results.reduce((acc, row) => {
        acc[row.status] = row.count;
        return acc;
      }, {}),
      deliveryStatusDistribution: deliveryStatusDistribution.results.reduce((acc, row) => {
        acc[row.status] = row.count;
        return acc;
      }, {}),
      awaitingDelivery: awaitingDeliveryResult.count,
      delivered:
        deliveryStatusDistribution.results.find((row) => row.status === 'delivered')?.count || 0,
      partiallyReturned:
        deliveryStatusDistribution.results.find((row) => row.status === 'partially_returned')
          ?.count || 0,
      returned:
        deliveryStatusDistribution.results.find((row) => row.status === 'returned')?.count || 0,
      recentTrend: recentTrend.results,
    };
  }

  async getTodayHourlyTrend(todayStart) {
    const result = await this.runQuery(
      `
            SELECT ${chinaHourExpr()} as hour, COUNT(*) as count
            FROM orders
            WHERE archived_at IS NULL AND created_at >= ?
            GROUP BY hour
            ORDER BY hour ASC
        `,
      [todayStart],
      'order.stats.todayHourlyTrend'
    );
    return result.results;
  }

  async getLast7DaysOrderTrend(startTimestamp) {
    const result = await this.runQuery(
      `
            SELECT ${chinaDateExpr()} as date, COUNT(*) as count
            FROM orders
            WHERE archived_at IS NULL AND created_at >= ?
            GROUP BY date
            ORDER BY date ASC
        `,
      [startTimestamp],
      'order.stats.last7DaysOrderTrend'
    );
    return result.results;
  }

  async getLast7DaysPendingTrend(startTimestamp) {
    const result = await this.runQuery(
      `
            SELECT ${chinaDateExpr()} as date, COUNT(*) as count
            FROM orders
            WHERE archived_at IS NULL AND created_at >= ? AND status = 'pending'
            GROUP BY date
            ORDER BY date ASC
        `,
      [startTimestamp],
      'order.stats.last7DaysPendingTrend'
    );
    return result.results;
  }

  async getLast7DaysShareTrend(startTimestamp) {
    const result = await this.runQuery(
      `
            SELECT ${chinaDateExpr()} as date, COUNT(*) as count
            FROM folders
            WHERE is_public = 1
              AND (is_deleted IS NULL OR is_deleted = 0)
              AND created_at >= ?
            GROUP BY date
            ORDER BY date ASC
        `,
      [startTimestamp],
      'order.stats.last7DaysShareTrend'
    );
    return result.results;
  }

  async getSalesTrend(startTimestamp) {
    const result = await this.runQuery(
      `
            SELECT ${chinaDateExpr()} as date,
                   COUNT(*) as orderCount
            FROM orders
            WHERE archived_at IS NULL AND created_at >= ?
            GROUP BY date
            ORDER BY date ASC
        `,
      [startTimestamp],
      'order.stats.salesTrend'
    );
    return result.results;
  }

  async getStatusDistribution() {
    const result = await this.runQuery(
      `
            SELECT status, COUNT(*) as count
            FROM orders
            WHERE archived_at IS NULL
            GROUP BY status
            ORDER BY count DESC
        `,
      [],
      'order.stats.statusDistribution'
    );
    return result.results;
  }

  async getTopProducts(limit = 10) {
    const safeLimit = Math.min(Math.max(1, Math.trunc(Number(limit) || 10)), 200);
    const result = await this.runQuery(
      `
            SELECT ol.snapshot_name as productName,
                   COUNT(*) as orderCount,
                   SUM(ol.ordered_qty) as totalQty
            FROM order_lines ol
            INNER JOIN orders o ON o.id = ol.order_id
            WHERE o.archived_at IS NULL
              AND ol.snapshot_name IS NOT NULL AND ol.snapshot_name != ''
            GROUP BY ol.snapshot_name
            ORDER BY orderCount DESC
            LIMIT ?
        `,
      [safeLimit],
      'order.stats.topProducts'
    );
    return result.results;
  }

  /**
   * 获取销售员业绩统计（ORD-10：补 storeIds 作用域与有界 LIMIT）
   */
  async getSalespersonStats({ storeIds = null, limit = DEFAULT_SALESPERSON_STATS_LIMIT } = {}) {
    const safeLimit = Math.min(
      Math.max(1, Math.trunc(Number(limit) || DEFAULT_SALESPERSON_STATS_LIMIT)),
      MAX_SALESPERSON_STATS_LIMIT
    );
    let storeWhere = '';
    const params = [];
    if (Array.isArray(storeIds)) {
      const scoped = [...new Set(storeIds.filter(Boolean))];
      if (scoped.length === 0) return [];
      storeWhere = ' AND o.store_id IN (SELECT value FROM json_each(?))';
      params.push(JSON.stringify(scoped));
    }
    params.push(safeLimit);

    const result = await this.runQuery(
      `
            SELECT COALESCE(s.name, '未知') as name,
                   COUNT(*) as orderCount
            FROM orders o
            LEFT JOIN salespersons s ON s.id = o.salesperson_id
            WHERE o.archived_at IS NULL${storeWhere}
            GROUP BY o.salesperson_id
            ORDER BY orderCount DESC
            LIMIT ?
        `,
      params,
      'order.stats.salespersonStats'
    );
    return result.results;
  }

  /**
   * 获取利润汇总统计（ORD-05：共享 ProfitRepository 单一去重 SQL 下推引擎）
   */
  async getProfitSummary(startTimestamp, options = {}) {
    const summary = await this.profitRepo.getProfitSummarySql(
      {
        ...(options || {}),
        ...(startTimestamp ? { startTimestamp } : {}),
      },
      { label: 'order.stats.profitSummary' }
    );
    return {
      totalRevenue: summary.totalRevenue,
      totalCost: summary.totalCost,
      totalProfit: summary.totalProfit,
      margin: summary.margin,
      ordersWithCost: summary.ordersWithCost,
      ordersWithoutCost: summary.ordersWithoutCost,
    };
  }

  /**
   * 获取利润趋势（按日，共享 ProfitRepository 单一去重 SQL 下推引擎）
   */
  async getProfitTrend(startTimestamp, options = {}) {
    return this.profitRepo.getProfitTrendSql(startTimestamp, options, {
      label: 'order.stats.profitTrend',
    });
  }

  /**
   * 按商品统计利润排行（共享 ProfitRepository 单一去重 SQL 下推引擎）
   */
  async getProfitByProduct(limit = 10, options = {}) {
    return this.profitRepo.getProfitByProductSql(
      limit,
      {
        ...(options || {}),
        requireSnapshotName: true,
      },
      { label: 'order.stats.profitByProduct' }
    );
  }
}
