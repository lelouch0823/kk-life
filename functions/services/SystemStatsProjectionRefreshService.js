import { getChinaDayStart, getFileUrl, getShareUrl } from '../_shared/utils.js';
import { FolderRepository } from '../repositories/FolderRepository.js';
import { InventoryDashboardRepository } from '../repositories/InventoryDashboardRepository.js';
import { OrderStatsRepository } from '../repositories/OrderStatsRepository.js';
import { PaymentRepository } from '../repositories/PaymentRepository.js';
import { PurchaseOrderRepository } from '../repositories/PurchaseOrderRepository.js';
import { StatsRepository } from '../repositories/StatsRepository.js';
import { SystemStatsProjectionRepository } from '../repositories/SystemStatsProjectionRepository.js';
import { MS_PER_DAY } from '../api/utils/constants.js';

export const STATS_PROJECTION_SCOPES = {
  MANAGE_STATS: 'manage.stats',
  DASHBOARD_OVERVIEW: 'manage.dashboard.overview',
};

// 全量聚合刷新的最小间隔：统计投影由读端 60s/20s 缓存兜底，
// 事件风暴（批量上传、导入）中每次事件都触发全表聚合纯属浪费。
// 投影在窗口内的短暂陈旧由缓存 TTL 对齐兜底。
const MIN_REFRESH_INTERVAL_MS = 5_000;

function formatRecentShare(folder) {
  if (!folder || typeof folder !== 'object') return folder;
  const { password, ...rest } = folder;
  const hasPassword = Boolean(folder.has_password ?? folder.hasPassword ?? password);
  const shareToken = folder.shareToken ?? folder.share_token ?? null;
  const expiresAt = folder.expiresAt ?? folder.share_expires_at ?? null;
  const shareUrl = folder.shareUrl ?? (shareToken ? getShareUrl(shareToken) : null);
  return {
    ...rest,
    ...(shareToken !== null ? { shareToken } : {}),
    ...(expiresAt !== null ? { expiresAt } : {}),
    ...(shareUrl !== null ? { shareUrl } : {}),
    has_password: hasPassword ? 1 : 0,
    hasPassword,
  };
}

export class SystemStatsProjectionRefreshService {
  constructor(db, deps = {}) {
    this.db = db;
    this.now = deps.now || (() => Date.now());
    this.statsRepo = deps.statsRepo || new StatsRepository(db);
    this.orderStatsRepo = deps.orderStatsRepo || new OrderStatsRepository(db);
    this.folderRepo = deps.folderRepo || new FolderRepository(db);
    this.inventoryDashboardRepo =
      deps.inventoryDashboardRepo || new InventoryDashboardRepository(db);
    this.purchaseOrderRepo = deps.purchaseOrderRepo || new PurchaseOrderRepository(db);
    this.paymentRepo = deps.paymentRepo || new PaymentRepository(db);
    this.projectionRepo =
      deps.projectionRepo || new SystemStatsProjectionRepository(db, { now: this.now });
  }

  async refresh(scope, options = {}) {
    const force = Boolean(options?.force);
    const nowTs = this.now();

    // INV-10：节流窗口内记录跨 isolate 持久化脏标记（不再静默丢尾事件）；
    // 窗口外或存在尚未刷出的脏标记（且超出最小间隔或显式 force）时执行全量聚合。
    if (!force && this.projectionRepo && typeof this.projectionRepo.get === 'function') {
      const existing = await this.projectionRepo.get(scope);
      if (existing?.updatedAt && nowTs - existing.updatedAt < MIN_REFRESH_INTERVAL_MS) {
        if (typeof this.projectionRepo.markDirty === 'function') {
          await this.projectionRepo.markDirty(scope, nowTs);
        }
        return { skipped: true, dirty: true, scope, updatedAt: existing.updatedAt };
      }
    }

    if (scope === STATS_PROJECTION_SCOPES.MANAGE_STATS) {
      return this.refreshManageStats();
    }
    if (scope === STATS_PROJECTION_SCOPES.DASHBOARD_OVERVIEW) {
      return this.refreshDashboardOverview();
    }
    throw new Error(`unknown system stats projection scope: ${scope}`);
  }

  /**
   * 仅当某统计域存在待刷脏标记（dirtyAt > updatedAt）时执行补刷（供定时/读后自愈调用）。
   */
  async flushIfDirty(scope) {
    if (typeof this.projectionRepo?.getDirtyAt !== 'function') {
      return { flushed: false, scope };
    }
    const [dirtyAt, existing] = await Promise.all([
      this.projectionRepo.getDirtyAt(scope),
      typeof this.projectionRepo.get === 'function' ? this.projectionRepo.get(scope) : null,
    ]);
    if (!dirtyAt || (existing?.updatedAt && dirtyAt <= existing.updatedAt)) {
      return { flushed: false, scope };
    }
    const result = await this.refresh(scope, { force: true });
    return { flushed: true, scope, result };
  }

  async refreshManageStats() {
    const snapshotTimestamp = this.now();
    const generatedAt = new Date(snapshotTimestamp).toISOString();
    const todayStart = getChinaDayStart();
    const ninetyDaysAgo = todayStart - 89 * MS_PER_DAY;

    const [
      data,
      salesTrend,
      statusDistribution,
      topProducts,
      salespersonStats,
      profitSummary,
      profitTrend,
      profitByProduct,
    ] = await Promise.all([
      this.statsRepo.getGlobalStats(todayStart),
      this.orderStatsRepo.getSalesTrend(ninetyDaysAgo),
      this.orderStatsRepo.getStatusDistribution(),
      this.orderStatsRepo.getTopProducts(10),
      this.orderStatsRepo.getSalespersonStats(),
      this.orderStatsRepo.getProfitSummary(),
      this.orderStatsRepo.getProfitTrend(ninetyDaysAgo),
      this.orderStatsRepo.getProfitByProduct(10),
    ]);

    const saved = await this.projectionRepo.upsert(
      STATS_PROJECTION_SCOPES.MANAGE_STATS,
      {
        data: {
          business: {
            totalOrders: data.business?.totalOrders || 0,
            pendingOrders: data.business?.pendingOrders || 0,
            fulfilledOrders: data.business?.fulfilledOrders || 0,
            activeSalespersons: data.business?.activeSalespersons || 0,
            multilineOrders: data.business?.multilineOrders || 0,
          },
          profit: {
            totalRevenue: profitSummary.totalRevenue,
            totalCost: profitSummary.totalCost,
            totalProfit: profitSummary.totalProfit,
            margin: profitSummary.margin,
            ordersWithCost: profitSummary.ordersWithCost,
            ordersWithoutCost: profitSummary.ordersWithoutCost,
          },
          storage: {
            totalFiles: data.files.total,
            totalSize: data.files.totalSize,
            todayUploads: data.files.todayUploads,
            used: data.files.totalSize,
            limit: null,
          },
          traffic: data.traffic,
          health: {
            status: data.status,
            fileTypes: data.fileTypes,
          },
          charts: {
            salesTrend,
            statusDistribution,
            topProducts,
            salespersonStats,
            profitTrend,
            profitByProduct,
          },
          generatedAt,
        },
      },
      snapshotTimestamp
    );
    if (typeof this.projectionRepo?.clearDirty === 'function') {
      await this.projectionRepo.clearDirty(STATS_PROJECTION_SCOPES.MANAGE_STATS, snapshotTimestamp);
    }
    return saved;
  }

  async refreshDashboardOverview() {
    const snapshotTimestamp = this.now();
    const generatedAt = new Date(snapshotTimestamp).toISOString();
    const todayStartTimestamp = getChinaDayStart();
    const weekStartTimestamp = todayStartTimestamp - 6 * MS_PER_DAY;
    const lastWeekStartTimestamp = weekStartTimestamp - 7 * MS_PER_DAY;
    const thirtyDaysAgo = todayStartTimestamp - 29 * MS_PER_DAY;
    const now = snapshotTimestamp;

    // SOTA: 将原 22 路并发 / 23+ 条 SELECT SQL（扫 orders 13 次）合并为 7 路单遍条件聚合 SQL：
    // 1. 订单计数 + 状态分布 + 4 组趋势 + 最近待处理 (1 SQL, 原 10 SQL)
    // 2. 文件夹活跃分享 + 分享趋势 + 最近分享 (1 SQL, 原 4 SQL)
    // 3. 最近上传文件 (1 SQL, 索引 LIMIT 5)
    // 4. 利润总览 (1 SQL, ProfitRepository 单源)
    // 5. 库存摘要 + 零库存 + 低库存 (1 SQL, 原 3 SQL)
    // 6. 采购统计 + 活跃采购单 (1 SQL, 原 2 SQL)
    // 7. 应收总览 + 欠款客户排行 (1 SQL, 原 2 SQL)
    const loadOrderOverview = () =>
      typeof this.orderStatsRepo?.getDashboardOrderOverview === 'function'
        ? this.orderStatsRepo.getDashboardOrderOverview({
            todayStart: todayStartTimestamp,
            weekStart: weekStartTimestamp,
            lastWeekStart: lastWeekStartTimestamp,
            thirtyDaysAgo,
            recentPendingLimit: 8,
          })
        : Promise.all([
            this.orderStatsRepo.countCreatedAfter(todayStartTimestamp),
            this.orderStatsRepo.countByStatus('pending'),
            this.orderStatsRepo.getRecentPending(8),
            this.orderStatsRepo.countCreatedAfter(weekStartTimestamp),
            this.orderStatsRepo.countCreatedBetween(lastWeekStartTimestamp, weekStartTimestamp),
            this.orderStatsRepo.getTodayHourlyTrend(todayStartTimestamp),
            this.orderStatsRepo.getLast7DaysPendingTrend(weekStartTimestamp),
            this.orderStatsRepo.getLast7DaysOrderTrend(weekStartTimestamp),
            this.orderStatsRepo.getSalesTrend(thirtyDaysAgo),
            this.orderStatsRepo.getStatusDistribution(),
          ]).then(
            ([
              todayCount,
              pendingCount,
              recentPendingOrders,
              weekCount,
              lastWeekCount,
              todayHourlyTrend,
              pendingTrend,
              weekTrendData,
              salesTrend,
              statusDistribution,
            ]) => ({
              todayCount,
              pendingCount,
              recentPendingOrders,
              weekCount,
              lastWeekCount,
              todayHourlyTrend,
              pendingTrend,
              weekTrendData,
              salesTrend,
              statusDistribution,
            })
          );

    const loadShareOverview = () =>
      typeof this.folderRepo?.getDashboardShareOverview === 'function'
        ? this.folderRepo.getDashboardShareOverview({
            now,
            weekStart: weekStartTimestamp,
            limit: 5,
          })
        : Promise.all([
            this.db
              .prepare(
                `
        SELECT COUNT(*) as count FROM folders
        WHERE is_public = 1
          AND is_deleted = 0
          AND (share_expires_at IS NULL OR share_expires_at > ?)
      `
              )
              .bind(now)
              .first()
              .then((row) => row?.count || 0),
            this.orderStatsRepo.getLast7DaysShareTrend(weekStartTimestamp),
            this.folderRepo.findShared({ limit: 5 }).then((result) => result?.items || []),
          ]).then(([activeSharesCount, shareTrend, recentShares]) => ({
            activeSharesCount,
            shareTrend,
            recentShares,
          }));

    const loadInventoryOverview = () =>
      typeof this.inventoryDashboardRepo?.getDashboardOverview === 'function'
        ? this.inventoryDashboardRepo.getDashboardOverview({ zeroLimit: 5, lowLimit: 5 })
        : Promise.all([
            this.inventoryDashboardRepo.getSummary(),
            this.inventoryDashboardRepo.getZeroStockItems(5),
            this.inventoryDashboardRepo.getLowStockItems(5),
          ]).then(([summary, zeroStockItems, lowStockItems]) => ({
            summary,
            zeroStockItems,
            lowStockItems,
          }));

    const loadProcurementOverview = () =>
      typeof this.purchaseOrderRepo?.getDashboardOverview === 'function'
        ? this.purchaseOrderRepo.getDashboardOverview({ activeLimit: 5 })
        : Promise.all([
            this.purchaseOrderRepo.getStats(),
            this.purchaseOrderRepo.listActive(5),
          ]).then(([stats, activeOrders]) => ({
            stats,
            activeOrders,
          }));

    const loadReceivablesOverview = () =>
      typeof this.paymentRepo?.getReceivablesOverview === 'function'
        ? this.paymentRepo.getReceivablesOverview({ topDebtorsLimit: 5 })
        : Promise.all([
            this.paymentRepo.getReceivablesSummary(),
            this.paymentRepo.getTopDebtors(5),
          ]).then(([receivablesSummary, topDebtors]) => ({
            ...receivablesSummary,
            topDebtors,
          }));

    const [
      orderOverview,
      shareOverview,
      recentFiles,
      profitSummary,
      inventoryOverview,
      procurementOverview,
      receivables,
    ] = await Promise.all([
      loadOrderOverview(),
      loadShareOverview(),
      this.statsRepo.getRecentFiles(5).then((files) =>
        files.map((file) => ({
          ...file,
          url: getFileUrl(file.storage_key),
        }))
      ),
      this.orderStatsRepo.getProfitSummary(),
      loadInventoryOverview(),
      loadProcurementOverview(),
      loadReceivablesOverview(),
    ]);

    const recentShares = (shareOverview.recentShares || []).map(formatRecentShare);

    const saved = await this.projectionRepo.upsert(
      STATS_PROJECTION_SCOPES.DASHBOARD_OVERVIEW,
      {
        data: {
          todayCount: orderOverview.todayCount,
          pendingCount: orderOverview.pendingCount,
          recentPendingOrders: orderOverview.recentPendingOrders,
          weekCount: orderOverview.weekCount,
          lastWeekCount: orderOverview.lastWeekCount,
          activeSharesCount: shareOverview.activeSharesCount,
          profit: {
            totalRevenue: profitSummary.totalRevenue,
            totalCost: profitSummary.totalCost,
            totalProfit: profitSummary.totalProfit,
            margin: profitSummary.margin,
          },
          inventory: {
            summary: inventoryOverview.summary,
            zeroStockItems: inventoryOverview.zeroStockItems,
            lowStockItems: inventoryOverview.lowStockItems,
          },
          procurement: {
            stats: procurementOverview.stats,
            activeOrders: procurementOverview.activeOrders,
          },
          receivables,
          charts: {
            today: orderOverview.todayHourlyTrend,
            pending: orderOverview.pendingTrend,
            week: orderOverview.weekTrendData,
            shares: shareOverview.shareTrend,
            salesTrend: orderOverview.salesTrend,
            statusDistribution: orderOverview.statusDistribution,
          },
          recentFiles,
          recentShares,
          generatedAt,
        },
      },
      snapshotTimestamp
    );
    if (typeof this.projectionRepo?.clearDirty === 'function') {
      await this.projectionRepo.clearDirty(
        STATS_PROJECTION_SCOPES.DASHBOARD_OVERVIEW,
        snapshotTimestamp
      );
    }
    return saved;
  }
}
