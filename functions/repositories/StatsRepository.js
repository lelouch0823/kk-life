/**
 * 统计仓库 (Stats Repository)
 * ===================================
 */

import { chinaDateExpr } from '../lib/db/date-sql.js';
import { MS_PER_DAY } from '../api/utils/constants.js';

export class StatsRepository {
  constructor(db) {
    this.db = db;
  }

  /**
   * 获取系统核心统计数据
   * SOTA: 单遍条件聚合将 files 扫描压至 2 次（1 次 GROUP BY mime_type 汇总总量/大小/类型/今日/状态 + 1 次索引 LIMIT 10），
   * orders 扫描压至 1 次（单遍条件聚合 + order_lines 覆盖索引去重左连）。
   */
  async getGlobalStats(todayStart) {
    const thirtyDaysAgo = Date.now() - 30 * MS_PER_DAY;

    const [
      fileGroupResult,
      entityCounts,
      recentFiles,
      topSpacesResult,
      trafficLogsResult,
      businessCounts,
    ] = await Promise.all([
      this.db
        .prepare(
          `SELECT
             mime_type AS type,
             COUNT(*) AS count,
             COALESCE(SUM(size), 0) AS size,
             COALESCE(SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END), 0) AS today_uploads,
             COALESCE(SUM(CASE WHEN status = 'normal' THEN 1 ELSE 0 END), 0) AS status_normal,
             COALESCE(SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END), 0) AS status_blocked,
             COALESCE(SUM(CASE WHEN status = 'whitelisted' THEN 1 ELSE 0 END), 0) AS status_whitelisted,
             COALESCE(SUM(CASE WHEN status = 'liked' THEN 1 ELSE 0 END), 0) AS status_liked
           FROM files
           WHERE is_deleted = 0
           GROUP BY mime_type
           ORDER BY count DESC`
        )
        .bind(todayStart)
        .all(),
      this.db
        .prepare(
          `SELECT
             (SELECT COUNT(*) FROM folders WHERE id != 'root' AND is_deleted = 0) AS folder_count,
             (SELECT COUNT(*) FROM albums) AS album_count,
             (SELECT COUNT(*) FROM spaces) AS space_count`
        )
        .first(),
      this.db
        .prepare(
          `SELECT id, name, size, mime_type as type, created_at
           FROM files
           WHERE is_deleted = 0
           ORDER BY created_at DESC
           LIMIT 10`
        )
        .all(),
      this.db
        .prepare(
          `SELECT id, name, view_count as views, created_at
           FROM spaces
           ORDER BY view_count DESC
           LIMIT 5`
        )
        .all(),
      this.db
        .prepare(
          `SELECT
             ${chinaDateExpr('accessed_at')} as date,
             COUNT(*) as count
           FROM space_access_logs
           WHERE accessed_at >= ?
           GROUP BY date
           ORDER BY date ASC`
        )
        .bind(thirtyDaysAgo)
        .all(),
      this.db
        .prepare(
          `SELECT
             COUNT(*) AS total_orders,
             COALESCE(SUM(CASE WHEN o.status = 'pending' THEN 1 ELSE 0 END), 0) AS pending_orders,
             COALESCE(SUM(CASE WHEN o.status IN ('fulfilled', 'delivered') THEN 1 ELSE 0 END), 0) AS fulfilled_orders,
             COUNT(DISTINCT CASE WHEN o.salesperson_id IS NOT NULL AND o.salesperson_id != '' THEN o.salesperson_id END) AS active_salespersons,
             COALESCE(SUM(CASE WHEN ml.order_id IS NOT NULL THEN 1 ELSE 0 END), 0) AS multiline_orders
           FROM orders o
           LEFT JOIN (
             SELECT order_id
             FROM order_lines
             GROUP BY order_id
             HAVING COUNT(*) > 1
           ) ml ON ml.order_id = o.id
           WHERE o.archived_at IS NULL`
        )
        .first(),
    ]);

    const fileGroupRows = fileGroupResult?.results || [];
    let totalFiles = 0;
    let totalSize = 0;
    let typeCount = 0;
    let todayUploads = 0;
    const statusMap = { normal: 0, blocked: 0, whitelisted: 0, liked: 0 };
    const typeStats = [];

    for (const row of fileGroupRows) {
      const count = Number(row?.count || 0);
      const size = Number(row?.size || 0);
      totalFiles += count;
      totalSize += size;
      if (row?.type !== null && row?.type !== undefined) {
        typeCount += 1;
      }
      todayUploads += Number(row?.today_uploads || 0);
      statusMap.normal += Number(row?.status_normal || 0);
      statusMap.blocked += Number(row?.status_blocked || 0);
      statusMap.whitelisted += Number(row?.status_whitelisted || 0);
      statusMap.liked += Number(row?.status_liked || 0);
      typeStats.push({
        type: row.type,
        count,
        size,
      });
    }

    const topSpaces = topSpacesResult?.results || [];
    const trafficLogs = trafficLogsResult?.results || [];
    const monthTotalTraffic = trafficLogs.reduce((acc, log) => acc + log.count, 0);

    return {
      files: {
        total: totalFiles,
        totalSize,
        typeCount,
        todayUploads,
      },
      folders: { total: entityCounts?.folder_count || 0 },
      albums: { total: entityCounts?.album_count || 0 },
      spaces: { total: entityCounts?.space_count || 0 },

      // For Frontend: Health & Distribution
      fileTypes: typeStats, // List for Chart
      status: statusMap,

      // For Frontend: Traffic
      traffic: {
        monthTotal: monthTotalTraffic,
        daily: trafficLogs.reduce((acc, log) => {
          acc[log.date] = log.count;
          return acc;
        }, {}),
        topSpaces: topSpaces,
      },

      recentFiles: recentFiles?.results || [],
      business: {
        totalOrders: businessCounts?.total_orders || 0,
        pendingOrders: businessCounts?.pending_orders || 0,
        fulfilledOrders: businessCounts?.fulfilled_orders || 0,
        activeSalespersons: businessCounts?.active_salespersons || 0,
        multilineOrders: businessCounts?.multiline_orders || 0,
      },
    };
  }

  /**
   * 获取趋势统计 (Uploads)
   */
  async getUploadTrends(startTime) {
    const { results } = await this.db
      .prepare(
        `
            SELECT
                ${chinaDateExpr()} as date,
                COUNT(*) as count,
                COALESCE(SUM(size), 0) as size
            FROM files
            WHERE created_at >= ?
              AND is_deleted = 0
            GROUP BY date
            ORDER BY date DESC
        `
      )
      .bind(startTime)
      .all();
    return results;
  }

  /**
   * 获取最近上传的文件
   * @param {number} limit - 返回数量
   * @returns {Promise<Object[]>}
   */
  async getRecentFiles(limit = 5) {
    const { results } = await this.db
      .prepare(
        `SELECT id, name, size, mime_type as type, storage_key, created_at as timestamp
             FROM files
             WHERE is_deleted = 0
             ORDER BY created_at DESC LIMIT ?`
      )
      .bind(limit)
      .all();
    return results;
  }
}
