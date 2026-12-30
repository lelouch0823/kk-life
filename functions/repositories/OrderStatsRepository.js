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

  _mapRecentPendingOrder(order) {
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

    return (result.results || []).map((order) => this._mapRecentPendingOrder(order));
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
    const [countsResult, trendResult] = await Promise.all([
      this.runQueryFirst(
        `
                SELECT
                    COUNT(*) as total,
                    COALESCE(SUM(CASE WHEN status IN ('fulfilled', 'delivered') THEN 1 ELSE 0 END), 0) as completed,
                    COALESCE(SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END), 0) as month
                FROM orders
                WHERE archived_at IS NULL AND salesperson_id = ?
            `,
        [monthStart, salespersonId],
        'order.stats.salesFull.counts'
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
      total: Number(countsResult?.total || 0),
      completed: Number(countsResult?.completed || 0),
      month: Number(countsResult?.month || 0),
      trend: trendResult.results,
    };
  }

  /**
   * 个人订单状态分布与最近可跟进订单（供 GET /api/sales/stats 扩展与销售端 AI 个人统计工具共用）
   * 强制硬绑定 salesperson_id 且排除 archived_at，GROUP BY 单 SQL 一次聚合 + LIMIT 1 取快捷提醒。
   */
  async getSalesOrderPulse(salespersonId) {
    const spId = String(salespersonId || '').trim();
    if (!spId) {
      return {
        total: 0,
        statusBreakdown: {
          pending: 0,
          inProgress: 0,
          arrived: 0,
          completed: 0,
          rejected: 0,
        },
        statusCounts: {},
        latestActionableOrder: null,
      };
    }

    const [groupResult, actionableRow] = await Promise.all([
      this.runQuery(
        `SELECT status, COUNT(*) AS count
         FROM orders
         WHERE archived_at IS NULL AND salesperson_id = ?
         GROUP BY status`,
        [spId],
        'order.stats.salesOrderPulse.group'
      ),
      this.runQueryFirst(
        `SELECT id, order_no, status, summary_name, updated_at
         FROM orders
         WHERE archived_at IS NULL
           AND salesperson_id = ?
           AND status IN ('arrived', 'pending')
         ORDER BY CASE WHEN status = 'arrived' THEN 0 ELSE 1 END ASC, updated_at DESC
         LIMIT 1`,
        [spId],
        'order.stats.salesOrderPulse.latestActionable'
      ).catch(() => null),
    ]);

    const statusCounts = {};
    for (const row of groupResult?.results || []) {
      const st = String(row?.status || '').trim();
      if (st) statusCounts[st] = Number(row.count || 0) || 0;
    }
    const sumStatuses = (keys) => keys.reduce((acc, k) => acc + (statusCounts[k] || 0), 0);
    const total = Object.values(statusCounts).reduce((acc, n) => acc + n, 0);

    return {
      total,
      statusBreakdown: {
        pending: statusCounts.pending || 0,
        inProgress: sumStatuses(['confirmed', 'production', 'shipping']),
        arrived: statusCounts.arrived || 0,
        completed: sumStatuses(['fulfilled', 'delivered']),
        rejected: statusCounts.rejected || 0,
      },
      statusCounts,
      latestActionableOrder: actionableRow?.id
        ? {
            id: actionableRow.id,
            orderNo: actionableRow.order_no || '',
            status: actionableRow.status || '',
            summaryName: actionableRow.summary_name || '',
            updatedAt: actionableRow.updated_at || null,
          }
        : null,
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

    const [summaryResult, recentTrend] = await Promise.all([
      this.runQuery(
        `
                SELECT
                  status,
                  effective_delivery_status,
                  COUNT(*) AS count,
                  COALESCE(SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END), 0) AS today_count,
                  COALESCE(SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END), 0) AS week_count,
                  COALESCE(SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END), 0) AS month_count,
                  COALESCE(
                    SUM(
                      CASE
                        WHEN LOWER(TRIM(COALESCE(status, ''))) IN ('fulfilled', 'delivered')
                         AND effective_delivery_status = 'in_transit'
                        THEN 1
                        ELSE 0
                      END
                    ),
                    0
                  ) AS awaiting_delivery_count
                FROM (
                  SELECT
                    o.status AS status,
                    o.created_at AS created_at,
                    ${ORDER_SUMMARY_EFFECTIVE_DELIVERY_STATUS_SQL} AS effective_delivery_status
                  FROM orders o
                  ${ORDER_SUMMARY_PROJECTION_JOIN}
                  WHERE o.archived_at IS NULL${storeClauseAliased}
                )
                GROUP BY status, effective_delivery_status
            `,
        [todayStart, weekStart, monthStart, ...storeBindings],
        'order.stats.admin.summary'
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

    let today = 0;
    let week = 0;
    let month = 0;
    let awaitingDelivery = 0;
    const statusDistribution = {};
    const deliveryStatusDistribution = {};

    for (const row of summaryResult?.results || []) {
      const count = Number(row.count || 0);
      today += Number(row.today_count || 0);
      week += Number(row.week_count || 0);
      month += Number(row.month_count || 0);
      awaitingDelivery += Number(row.awaiting_delivery_count || 0);
      statusDistribution[row.status] = (statusDistribution[row.status] || 0) + count;
      deliveryStatusDistribution[row.effective_delivery_status] =
        (deliveryStatusDistribution[row.effective_delivery_status] || 0) + count;
    }

    return {
      today,
      week,
      month,
      statusDistribution,
      deliveryStatusDistribution,
      awaitingDelivery,
      delivered: deliveryStatusDistribution.delivered || 0,
      partiallyReturned: deliveryStatusDistribution.partially_returned || 0,
      returned: deliveryStatusDistribution.returned || 0,
      recentTrend: recentTrend?.results || [],
    };
  }

  /**
   * 仪表盘全量订单概览单 SQL 合并聚合：
   * 将今日/本周/上周/待处理计数、状态分布、今日小时趋势、近 7 日订单/待处理趋势、近 30 日销售趋势与最近待处理订单
   * 从 10 条独立 SQL 合并为 1 条（对 orders 主聚合仅单遍扫描 + 待处理索引 LIMIT 8）。
   */
  async getDashboardOrderOverview({
    todayStart,
    weekStart,
    lastWeekStart,
    thirtyDaysAgo,
    recentPendingLimit = 8,
  }) {
    const safePendingLimit = Math.min(
      Math.max(1, Math.trunc(Number(recentPendingLimit) || 8)),
      100
    );
    const bucketCutoff = Math.min(weekStart, thirtyDaysAgo);

    const result = await this.runQuery(
      `
            SELECT
              'agg' AS row_type,
              status,
              CASE WHEN created_at >= ? THEN ${chinaDateExpr()} ELSE NULL END AS bucket_date,
              CASE WHEN created_at >= ? THEN ${chinaHourExpr()} ELSE NULL END AS today_hour,
              COUNT(*) AS row_count,
              COALESCE(SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END), 0) AS today_count,
              COALESCE(SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END), 0) AS week_count,
              COALESCE(SUM(CASE WHEN created_at >= ? AND created_at < ? THEN 1 ELSE 0 END), 0) AS last_week_count,
              COALESCE(SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END), 0) AS sales_count,
              NULL AS id,
              NULL AS order_no,
              NULL AS summary_name,
              NULL AS current_data,
              NULL AS created_at,
              NULL AS salesperson_name,
              0 AS sort_rank
            FROM orders
            WHERE archived_at IS NULL
            GROUP BY status, bucket_date, today_hour
            UNION ALL
            SELECT
              'recent_pending' AS row_type,
              status,
              NULL, NULL, NULL, NULL, NULL, NULL, NULL,
              id, order_no, summary_name, current_data, created_at, salesperson_name, sort_rank
            FROM (
              SELECT
                o.id,
                o.order_no,
                o.summary_name,
                o.current_data,
                o.created_at,
                o.status,
                s.name AS salesperson_name,
                ROW_NUMBER() OVER (ORDER BY o.created_at DESC) AS sort_rank
              FROM orders o
              LEFT JOIN salespersons s ON s.id = o.salesperson_id
              WHERE o.archived_at IS NULL AND o.status = 'pending'
              ORDER BY o.created_at DESC
              LIMIT ?
            )
        `,
      [
        bucketCutoff,
        todayStart,
        todayStart,
        weekStart,
        lastWeekStart,
        weekStart,
        thirtyDaysAgo,
        safePendingLimit,
      ],
      'order.stats.dashboardOverview'
    );

    let todayCount = 0;
    let weekCount = 0;
    let lastWeekCount = 0;
    const statusMap = new Map();
    const hourlyMap = new Map();
    const weekTrendMap = new Map();
    const pendingTrendMap = new Map();
    const salesTrendMap = new Map();
    const recentPendingRows = [];

    for (const row of result?.results || []) {
      if (row.row_type === 'recent_pending') {
        recentPendingRows.push(row);
        continue;
      }

      const count = Number(row.row_count || 0);
      const tCount = Number(row.today_count || 0);
      const wCount = Number(row.week_count || 0);
      const lwCount = Number(row.last_week_count || 0);
      const sCount = Number(row.sales_count || 0);

      todayCount += tCount;
      weekCount += wCount;
      lastWeekCount += lwCount;
      statusMap.set(row.status, (statusMap.get(row.status) || 0) + count);

      if (row.today_hour !== null && row.today_hour !== undefined && tCount > 0) {
        hourlyMap.set(row.today_hour, (hourlyMap.get(row.today_hour) || 0) + tCount);
      }
      if (row.bucket_date !== null && row.bucket_date !== undefined) {
        if (sCount > 0) {
          salesTrendMap.set(row.bucket_date, (salesTrendMap.get(row.bucket_date) || 0) + sCount);
        }
        if (wCount > 0) {
          weekTrendMap.set(row.bucket_date, (weekTrendMap.get(row.bucket_date) || 0) + wCount);
          if (row.status === 'pending') {
            pendingTrendMap.set(
              row.bucket_date,
              (pendingTrendMap.get(row.bucket_date) || 0) + wCount
            );
          }
        }
      }
    }

    recentPendingRows.sort((a, b) => Number(a.sort_rank || 0) - Number(b.sort_rank || 0));

    const sortKeysAsc = (map) =>
      [...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

    const statusDistribution = [...statusMap.entries()]
      .sort(
        ([sa, ca], [sb, cb]) =>
          cb - ca ||
          (String(sa ?? '') < String(sb ?? '') ? -1 : String(sa ?? '') > String(sb ?? '') ? 1 : 0)
      )
      .map(([status, count]) => ({ status, count }));

    return {
      todayCount,
      pendingCount: statusMap.get('pending') || 0,
      weekCount,
      lastWeekCount,
      recentPendingOrders: recentPendingRows.map((row) => this._mapRecentPendingOrder(row)),
      todayHourlyTrend: sortKeysAsc(hourlyMap).map(([hour, count]) => ({ hour, count })),
      pendingTrend: sortKeysAsc(pendingTrendMap).map(([date, count]) => ({ date, count })),
      weekTrendData: sortKeysAsc(weekTrendMap).map(([date, count]) => ({ date, count })),
      salesTrend: sortKeysAsc(salesTrendMap).map(([date, orderCount]) => ({ date, orderCount })),
      statusDistribution,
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
              AND is_deleted = 0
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
            ORDER BY count DESC, status ASC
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
