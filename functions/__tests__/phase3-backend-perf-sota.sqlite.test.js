// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

import { createRealSqliteD1 } from '../../test/helpers/real-sqlite-d1.js';
import { MS_PER_DAY } from '../api/utils/constants.js';
import { getChinaDayStart, getFileUrl, getShareUrl } from '../_shared/utils.js';
import { chinaDateExpr } from '../lib/db/date-sql.js';
import {
  bumpCacheGeneration,
  CACHE_SCOPES,
  resetCacheGenerationMemo,
} from '../lib/hono/_shared/cache-generation.js';
import { resolveDataScope } from '../lib/hono/_shared/data-scope.js';
import { errorHandler } from '../lib/hono/middleware/errorHandler.js';
import { ORDER_SUMMARY_EFFECTIVE_DELIVERY_STATUS_SQL, ORDER_SUMMARY_PROJECTION_JOIN } from '../repositories/order/summary-projection.js';
import { ErpSyncRepository, ERP_SEALED_PREFIX } from '../repositories/ErpSyncRepository.js';
import { FolderRepository } from '../repositories/FolderRepository.js';
import { InventoryDashboardRepository } from '../repositories/InventoryDashboardRepository.js';
import { OrderStatsRepository } from '../repositories/OrderStatsRepository.js';
import { PaymentRepository } from '../repositories/PaymentRepository.js';
import { PurchaseOrderRepository } from '../repositories/PurchaseOrderRepository.js';
import { StatsRepository } from '../repositories/StatsRepository.js';
import {
  ManageProductSuggestSnapshotService,
  resetManageProductSuggestSnapshotCache,
} from '../services/ManageProductSuggestSnapshotService.js';
import { SystemStatsProjectionRefreshService } from '../services/SystemStatsProjectionRefreshService.js';
import productsApp, {
  resetManageCategoryTreeCache,
} from '../lib/hono/routes/manage/products/index.js';
import erpSyncApp from '../lib/hono/routes/manage/erp-sync.js';

const closers = [];

function createTrackedDb() {
  const queries = [];
  const db = createRealSqliteD1({
    onQuery: (info) => {
      queries.push({
        sql: String(info.sql || ''),
        params: info.params,
        method: info.method,
      });
    },
  });
  closers.push(() => db.close());
  return {
    db,
    queries,
    resetQueries() {
      queries.length = 0;
    },
  };
}

function createMockKv() {
  const store = new Map();
  let failGet = false;
  return {
    store,
    setFailGet(flag) {
      failGet = Boolean(flag);
    },
    get: vi.fn(async (key, type) => {
      if (failGet) {
        throw new Error('Simulated KV transient failure');
      }
      const raw = store.get(key);
      if (raw === undefined) return null;
      return type === 'json' ? JSON.parse(raw) : raw;
    }),
    put: vi.fn(async (key, value) => {
      store.set(key, String(value));
    }),
  };
}

/** 优化前 StatsRepository.getGlobalStats 参考基线实现（多扫 Oracle） */
async function baselineGetGlobalStats(db, todayStart, nowTs) {
  const thirtyDaysAgo = nowTs - 30 * MS_PER_DAY;
  const [
    counts,
    recentFiles,
    fileStatusStats,
    typeStatsResult,
    topSpacesResult,
    trafficLogsResult,
    businessCounts,
  ] = await Promise.all([
    db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM files WHERE is_deleted = 0) as total_files,
           (SELECT COALESCE(SUM(size), 0) FROM files WHERE is_deleted = 0) as total_size,
           (SELECT COUNT(DISTINCT mime_type) FROM files WHERE is_deleted = 0) as type_count,
           (SELECT COUNT(*) FROM files WHERE created_at >= ? AND is_deleted = 0) as today_uploads,
           (SELECT COUNT(*) FROM folders WHERE id != 'root' AND is_deleted = 0) as folder_count,
           (SELECT COUNT(*) FROM albums) as album_count,
           (SELECT COUNT(*) FROM spaces) as space_count`
      )
      .bind(todayStart)
      .first(),
    db
      .prepare(
        `SELECT id, name, size, mime_type as type, created_at
         FROM files WHERE is_deleted = 0 ORDER BY created_at DESC LIMIT 10`
      )
      .all(),
    db
      .prepare(`SELECT status, COUNT(*) as count FROM files WHERE is_deleted = 0 GROUP BY status`)
      .all(),
    db
      .prepare(
        `SELECT mime_type as type, COUNT(*) as count, COALESCE(SUM(size), 0) as size
         FROM files WHERE is_deleted = 0 GROUP BY mime_type ORDER BY count DESC`
      )
      .all(),
    db
      .prepare(`SELECT id, name, view_count as views, created_at FROM spaces ORDER BY view_count DESC LIMIT 5`)
      .all(),
    db
      .prepare(
        `SELECT ${chinaDateExpr('accessed_at')} as date, COUNT(*) as count
         FROM space_access_logs WHERE accessed_at >= ? GROUP BY date ORDER BY date ASC`
      )
      .bind(thirtyDaysAgo)
      .all(),
    db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM orders WHERE archived_at IS NULL) as total_orders,
           (SELECT COUNT(*) FROM orders WHERE archived_at IS NULL AND status = 'pending') as pending_orders,
           (SELECT COUNT(*) FROM orders WHERE archived_at IS NULL AND status IN ('fulfilled', 'delivered')) as fulfilled_orders,
           (SELECT COUNT(DISTINCT salesperson_id) FROM orders WHERE archived_at IS NULL AND salesperson_id IS NOT NULL AND salesperson_id != '') as active_salespersons,
           (
             SELECT COUNT(*) FROM (
               SELECT order_id FROM order_lines ol
               JOIN orders o ON o.id = ol.order_id
               WHERE o.archived_at IS NULL
               GROUP BY order_id HAVING COUNT(*) > 1
             )
           ) as multiline_orders`
      )
      .first(),
  ]);

  const statusMap = { normal: 0, blocked: 0, whitelisted: 0, liked: 0 };
  for (const row of fileStatusStats.results || []) {
    if (row.status) statusMap[row.status] = row.count;
  }
  const trafficLogs = trafficLogsResult.results || [];
  return {
    files: {
      total: counts?.total_files || 0,
      totalSize: counts?.total_size || 0,
      typeCount: counts?.type_count || 0,
      todayUploads: counts?.today_uploads || 0,
    },
    folders: { total: counts?.folder_count || 0 },
    albums: { total: counts?.album_count || 0 },
    spaces: { total: counts?.space_count || 0 },
    fileTypes: typeStatsResult.results || [],
    status: statusMap,
    traffic: {
      monthTotal: trafficLogs.reduce((acc, log) => acc + log.count, 0),
      daily: trafficLogs.reduce((acc, log) => {
        acc[log.date] = log.count;
        return acc;
      }, {}),
      topSpaces: topSpacesResult.results || [],
    },
    recentFiles: recentFiles.results || [],
    business: {
      totalOrders: businessCounts?.total_orders || 0,
      pendingOrders: businessCounts?.pending_orders || 0,
      fulfilledOrders: businessCounts?.fulfilled_orders || 0,
      activeSalespersons: businessCounts?.active_salespersons || 0,
      multilineOrders: businessCounts?.multiline_orders || 0,
    },
  };
}

/** 优化前 OrderStatsRepository.getAdminStats 参考基线实现（7 SQL Oracle） */
async function baselineGetAdminStats(db, todayStart, weekStart, monthStart, { storeIds = null } = {}) {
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

  const [todayRes, weekRes, monthRes, statusDist, deliveryDist, awaitingRes, recentTrend] =
    await Promise.all([
      db
        .prepare(`SELECT COUNT(*) as count FROM orders WHERE archived_at IS NULL AND created_at >= ?${storeClausePlain}`)
        .bind(todayStart, ...storeBindings)
        .first(),
      db
        .prepare(`SELECT COUNT(*) as count FROM orders WHERE archived_at IS NULL AND created_at >= ?${storeClausePlain}`)
        .bind(weekStart, ...storeBindings)
        .first(),
      db
        .prepare(`SELECT COUNT(*) as count FROM orders WHERE archived_at IS NULL AND created_at >= ?${storeClausePlain}`)
        .bind(monthStart, ...storeBindings)
        .first(),
      db
        .prepare(`SELECT status, COUNT(*) as count FROM orders WHERE archived_at IS NULL${storeClausePlain} GROUP BY status`)
        .bind(...storeBindings)
        .all(),
      db
        .prepare(
          `SELECT ${ORDER_SUMMARY_EFFECTIVE_DELIVERY_STATUS_SQL} as status, COUNT(*) as count
           FROM orders o ${ORDER_SUMMARY_PROJECTION_JOIN}
           WHERE o.archived_at IS NULL${storeClauseAliased}
           GROUP BY ${ORDER_SUMMARY_EFFECTIVE_DELIVERY_STATUS_SQL}`
        )
        .bind(...storeBindings)
        .all(),
      db
        .prepare(
          `SELECT COUNT(*) as count FROM (
             SELECT LOWER(TRIM(COALESCE(o.status, ''))) AS normalized_status,
                    ${ORDER_SUMMARY_EFFECTIVE_DELIVERY_STATUS_SQL} AS effective_delivery_status
             FROM orders o ${ORDER_SUMMARY_PROJECTION_JOIN}
             WHERE o.archived_at IS NULL${storeClauseAliased}
           ) WHERE normalized_status IN ('fulfilled', 'delivered') AND effective_delivery_status = 'in_transit'`
        )
        .bind(...storeBindings)
        .first(),
      db
        .prepare(
          `SELECT ${chinaDateExpr()} as date, COUNT(*) as count FROM orders
           WHERE archived_at IS NULL AND created_at >= ?${storeClausePlain}
           GROUP BY date ORDER BY date`
        )
        .bind(monthStart, ...storeBindings)
        .all(),
    ]);

  return {
    today: todayRes.count,
    week: weekRes.count,
    month: monthRes.count,
    statusDistribution: statusDist.results.reduce((acc, r) => {
      acc[r.status] = r.count;
      return acc;
    }, {}),
    deliveryStatusDistribution: deliveryDist.results.reduce((acc, r) => {
      acc[r.status] = r.count;
      return acc;
    }, {}),
    awaitingDelivery: awaitingRes.count,
    delivered: deliveryDist.results.find((r) => r.status === 'delivered')?.count || 0,
    partiallyReturned:
      deliveryDist.results.find((r) => r.status === 'partially_returned')?.count || 0,
    returned: deliveryDist.results.find((r) => r.status === 'returned')?.count || 0,
    recentTrend: recentTrend.results,
  };
}

/** 优化前 refreshDashboardOverview 参考基线实现（调用全部 22 个单源方法） */
async function baselineDashboardOverview(db, nowTs) {
  const orderStatsRepo = new OrderStatsRepository(db);
  const statsRepo = new StatsRepository(db);
  const folderRepo = new FolderRepository(db);
  const inventoryDashboardRepo = new InventoryDashboardRepository(db);
  const purchaseOrderRepo = new PurchaseOrderRepository(db);
  const paymentRepo = new PaymentRepository(db);

  const todayStart = getChinaDayStart();
  const weekStart = todayStart - 6 * MS_PER_DAY;
  const lastWeekStart = weekStart - 7 * MS_PER_DAY;
  const thirtyDaysAgo = todayStart - 29 * MS_PER_DAY;

  const [
    todayCount,
    pendingCount,
    recentPendingOrders,
    weekCount,
    lastWeekCount,
    activeSharesCount,
    todayHourlyTrend,
    pendingTrend,
    weekTrendData,
    shareTrend,
    recentFiles,
    recentSharesRaw,
    salesTrend,
    statusDistribution,
    profitSummary,
    inventorySummary,
    zeroStockItems,
    lowStockItems,
    purchaseOrderStats,
    activePurchaseOrders,
    receivablesSummary,
    topDebtors,
  ] = await Promise.all([
    orderStatsRepo.countCreatedAfter(todayStart),
    orderStatsRepo.countByStatus('pending'),
    orderStatsRepo.getRecentPending(8),
    orderStatsRepo.countCreatedAfter(weekStart),
    orderStatsRepo.countCreatedBetween(lastWeekStart, weekStart),
    db
      .prepare(
        `SELECT COUNT(*) as count FROM folders
         WHERE is_public = 1 AND is_deleted = 0 AND (share_expires_at IS NULL OR share_expires_at > ?)`
      )
      .bind(nowTs)
      .first()
      .then((row) => row?.count || 0),
    orderStatsRepo.getTodayHourlyTrend(todayStart),
    orderStatsRepo.getLast7DaysPendingTrend(weekStart),
    orderStatsRepo.getLast7DaysOrderTrend(weekStart),
    orderStatsRepo.getLast7DaysShareTrend(weekStart),
    statsRepo.getRecentFiles(5).then((files) =>
      files.map((file) => ({
        ...file,
        url: getFileUrl(file.storage_key),
      }))
    ),
    folderRepo.findShared({ limit: 5 }).then((res) => res?.items || []),
    orderStatsRepo.getSalesTrend(thirtyDaysAgo),
    orderStatsRepo.getStatusDistribution(),
    orderStatsRepo.getProfitSummary(),
    inventoryDashboardRepo.getSummary(),
    inventoryDashboardRepo.getZeroStockItems(5),
    inventoryDashboardRepo.getLowStockItems(5),
    purchaseOrderRepo.getStats(),
    purchaseOrderRepo.listActive(5),
    paymentRepo.getReceivablesSummary(),
    paymentRepo.getTopDebtors(5),
  ]);

  const recentShares = recentSharesRaw.map((folder) => {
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
  });

  return {
    todayCount,
    pendingCount,
    recentPendingOrders,
    weekCount,
    lastWeekCount,
    activeSharesCount,
    profit: {
      totalRevenue: profitSummary.totalRevenue,
      totalCost: profitSummary.totalCost,
      totalProfit: profitSummary.totalProfit,
      margin: profitSummary.margin,
    },
    inventory: {
      summary: inventorySummary,
      zeroStockItems,
      lowStockItems,
    },
    procurement: {
      stats: purchaseOrderStats,
      activeOrders: activePurchaseOrders,
    },
    receivables: {
      ...receivablesSummary,
      topDebtors,
    },
    charts: {
      today: todayHourlyTrend,
      pending: pendingTrend,
      week: weekTrendData,
      shares: shareTrend,
      salesTrend,
      statusDistribution,
    },
    recentFiles,
    recentShares,
  };
}

async function seedRichDashboardDataset(db, nowTs, todayStart) {
  // 门店、客户、销售员
  await db
    .prepare(
      `INSERT INTO stores (id, code, name, is_active, created_at, updated_at)
       VALUES ('store-a', 'SA', '上海安福店', 1, ?, ?),
              ('store-b', 'SB', '杭州天目店', 1, ?, ?)`
    )
    .bind(nowTs, nowTs, nowTs, nowTs)
    .run();

  await db
    .prepare(
      `INSERT INTO customers (id, name, company, created_at, updated_at)
       VALUES ('cust-1', '林客户', '林氏设计', ?, ?),
              ('cust-2', '陈客户', '陈氏家居', ?, ?),
              ('cust-3', '全款客户', '全款公司', ?, ?)`
    )
    .bind(nowTs, nowTs, nowTs, nowTs, nowTs, nowTs)
    .run();

  await db
    .prepare(
      `INSERT INTO salespersons (id, name, access_token, password_hash, store_id, is_active, created_at, updated_at)
       VALUES ('sp-1', '小王', 'tok-sp-1', 'hash-sp-1', 'store-a', 1, ?, ?),
              ('sp-2', '小李', 'tok-sp-2', 'hash-sp-2', 'store-b', 1, ?, ?)`
    )
    .bind(nowTs, nowTs, nowTs, nowTs)
    .run();

  // 商品、变体与库存余额（含零库存、低库存、正常库存、已归档变体）
  await db
    .prepare(
      `INSERT INTO products (id, name, spu, product_code, brand, series, category, currency, description, images, specifications, options, created_at, updated_at)
       VALUES
         ('p-1', '白瓷汤盘', 'SPU-1', 'PC-1', 'ASTIER', 'Adelaide', '深盘与汤盘', 'CNY', '手工白瓷', '["/file/img-1"]', '{}', '[]', ?, ?),
         ('p-2', '雪松香薰蜡烛', 'SPU-2', 'PC-2', 'TRUDON', 'Classic', '香氛蜡烛', 'CNY', '法国香薰', '[]', '{}', '[]', ?, ?)`
    )
    .bind(nowTs, nowTs, nowTs, nowTs)
    .run();

  await db
    .prepare(
      `INSERT INTO product_variants (id, product_id, sku, price, cost_price, stock_quantity, alert_threshold, options_values, variant_signature, status, created_at, updated_at)
       VALUES
         ('v-zero', 'p-1', 'SKU-ZERO', 500, 200, 0, 10, '{"Size":"M"}', '{"Size":"M"}', 'active', ?, ?),
         ('v-low',  'p-1', 'SKU-LOW',  600, 250, 3, 10, '{"Size":"L"}', '{"Size":"L"}', 'active', ?, ?),
         ('v-ok',   'p-2', 'SKU-OK',   800, 300, 25, 10, '{"Scent":"Cedar"}', '{"Scent":"Cedar"}', 'active', ?, ?),
         ('v-arch', 'p-2', 'SKU-ARCH', 900, 400, 0, 10, '{"Scent":"Old"}', '{"Scent":"Old"}', 'archived', ?, ?)`
    )
    .bind(nowTs, nowTs, nowTs, nowTs, nowTs, nowTs, nowTs, nowTs)
    .run();

  await db
    .prepare(
      `INSERT INTO inventory_balances (variant_id, on_hand, reserved, updated_at)
       VALUES
         ('v-zero', 2, 2, ?),
         ('v-low',  5, 2, ?),
         ('v-ok',   30, 5, ?),
         ('v-arch', 0, 0, ?)`
    )
    .bind(nowTs, nowTs, nowTs, nowTs)
    .run();

  // 文件夹（公开活跃、公开过期、公开带密码、软删除、普通活跃）+ 文件（各状态、NULL mime_type、软删除）
  await db
    .prepare(
      `INSERT INTO folders (id, name, is_public, share_token, password, share_expires_at, is_deleted, created_at, updated_at)
       VALUES
         ('fld-pub-1', '新品画册', 1, 'tok-pub-1', 'hash-secret', ?, 0, ?, ?),
         ('fld-pub-2', '永久画册', 1, 'tok-pub-2', NULL, NULL, 0, ?, ?),
         ('fld-exp',   '过期画册', 1, 'tok-exp',   NULL, ?, 0, ?, ?),
         ('fld-priv',  '私密分享', 0, 'tok-priv',  NULL, NULL, 0, ?, ?),
         ('fld-del',   '已删画册', 1, 'tok-del',   'hash-del', NULL, 1, ?, ?)`
    )
    .bind(
      nowTs + 7 * MS_PER_DAY,
      todayStart + 1000,
      nowTs - 1000,
      todayStart - 2 * MS_PER_DAY,
      nowTs - 2000,
      nowTs - 5000,
      todayStart - 10 * MS_PER_DAY,
      nowTs - 3000,
      todayStart - 1 * MS_PER_DAY,
      nowTs - 500,
      todayStart,
      nowTs
    )
    .run();

  await db
    .prepare(
      `INSERT INTO files (id, folder_id, name, original_name, storage_key, mime_type, size, status, is_deleted, created_at)
       VALUES
         ('f-1', 'fld-pub-1', 'a.jpg', 'a.jpg', 'k/a', 'image/jpeg', 1000, 'normal', 0, ?),
         ('f-2', 'fld-pub-1', 'b.jpg', 'b.jpg', 'k/b', 'image/jpeg', 2000, 'liked', 0, ?),
         ('f-3', 'fld-pub-2', 'c.png', 'c.png', 'k/c', 'image/png',  1500, 'blocked', 0, ?),
         ('f-4', 'fld-pub-2', 'd.pdf', 'd.pdf', 'k/d', 'application/pdf', 3000, 'whitelisted', 0, ?),
         ('f-null', 'fld-pub-2', 'e.bin', 'e.bin', 'k/e', NULL, 500, 'normal', 0, ?),
         ('f-del', 'fld-del', 'z.jpg', 'z.jpg', 'k/z', 'image/jpeg', 99999, 'normal', 1, ?)`
    )
    .bind(
      todayStart + 2000,
      todayStart - 2 * MS_PER_DAY,
      todayStart + 1000,
      todayStart - 5 * MS_PER_DAY,
      todayStart - 3 * MS_PER_DAY,
      todayStart + 3000
    )
    .run();

  // 相册、空间、访问日志
  await db
    .prepare(`INSERT INTO albums (id, name, created_at, updated_at) VALUES ('alb-1', '相册1', ?, ?)`)
    .bind(nowTs, nowTs)
    .run();

  await db
    .prepare(
      `INSERT INTO spaces (id, name, share_token, view_count, created_at, updated_at)
       VALUES ('spc-1', '展厅A', 'st-1', 88, ?, ?), ('spc-2', '展厅B', 'st-2', 12, ?, ?)`
    )
    .bind(nowTs, nowTs, nowTs, nowTs)
    .run();

  await db
    .prepare(
      `INSERT INTO space_access_logs (id, space_id, accessed_at)
       VALUES ('sal-1', 'spc-1', ?), ('sal-2', 'spc-1', ?), ('sal-old', 'spc-2', ?)`
    )
    .bind(todayStart + 500, todayStart - 2 * MS_PER_DAY, nowTs - 45 * MS_PER_DAY)
    .run();

  // 订单：覆盖今日（多小时）、本周、上周、近 30 天、>30 天、61-90/90+ 账龄、归档、作废、拒绝、多行、各种交付态、多门店
  const ordersData = [
    ['o-today-p1', 'SO-01', 'pending', 'store-a', 'sp-1', 'cust-1', todayStart + 3600_000, null, 'not_shipped', 0, 0],
    ['o-today-p2', 'SO-02', 'pending', 'store-b', 'sp-2', 'cust-2', todayStart + 7200_000, null, 'not_shipped', 0, 0],
    ['o-week-f1', 'SO-03', 'fulfilled', 'store-a', 'sp-1', 'cust-1', todayStart - 2 * MS_PER_DAY, null, 'in_transit', 2, 0],
    ['o-week-d1', 'SO-04', 'delivered', 'store-b', 'sp-2', 'cust-2', todayStart - 3 * MS_PER_DAY, null, 'delivered', 2, 0],
    ['o-week-d2', 'SO-05', 'delivered', 'store-a', 'sp-1', 'cust-3', todayStart - 4 * MS_PER_DAY, null, 'in_transit', 1, 0],
    ['o-lastwk-p', 'SO-06', 'pending', 'store-a', 'sp-1', 'cust-1', todayStart - 8 * MS_PER_DAY, null, 'not_shipped', 0, 0],
    ['o-30d-ret', 'SO-07', 'delivered', 'store-b', 'sp-2', 'cust-2', todayStart - 20 * MS_PER_DAY, null, 'partially_returned', 4, 1],
    ['o-60d-fullret', 'SO-08', 'fulfilled', 'store-a', 'sp-1', 'cust-1', todayStart - 45 * MS_PER_DAY, null, 'returned', 2, 2],
    ['o-95d-old', 'SO-09', 'confirmed', 'store-b', 'sp-2', 'cust-2', todayStart - 95 * MS_PER_DAY, null, 'not_shipped', 0, 0],
    ['o-void', 'SO-10', 'void', 'store-a', 'sp-1', 'cust-1', todayStart + 1000, null, 'not_shipped', 0, 0],
    ['o-rejected', 'SO-11', 'rejected', 'store-b', 'sp-2', 'cust-2', todayStart - 1 * MS_PER_DAY, null, 'not_shipped', 0, 0],
    ['o-archived', 'SO-12', 'pending', 'store-a', 'sp-1', 'cust-1', todayStart + 500, nowTs, 'not_shipped', 0, 0],
  ];

  for (const [id, orderNo, status, storeId, spId, custId, createdAt, archivedAt] of ordersData) {
    const payload = JSON.stringify({ name: `订单-${orderNo}` });
    await db
      .prepare(
        `INSERT INTO orders (id, order_no, status, store_id, salesperson_id, customer_id, summary_name, original_data, current_data, created_at, updated_at, archived_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        id,
        orderNo,
        status,
        storeId,
        spId,
        custId,
        `订单-${orderNo}`,
        payload,
        payload,
        createdAt,
        createdAt,
        archivedAt
      )
      .run();
  }

  // 插入 order_lines（含多行订单 + 归档订单多行）
  const linesData = [
    ['ol-1', 'o-today-p1', 'p-1', 'v-zero', '白瓷汤盘', 2, 0, 500],
    ['ol-2', 'o-today-p1', 'p-2', 'v-ok', '雪松香薰蜡烛', 1, 0, 800],
    ['ol-3', 'o-today-p2', 'p-1', 'v-low', '白瓷汤盘', 3, 1, 600],
    ['ol-4', 'o-week-f1', 'p-1', 'v-zero', '白瓷汤盘', 2, 0, 500],
    ['ol-5', 'o-week-d1', 'p-2', 'v-ok', '雪松香薰蜡烛', 2, 0, 800],
    ['ol-6', 'o-week-d2', 'p-1', 'v-zero', '白瓷汤盘', 1, 0, 500],
    ['ol-7', 'o-lastwk-p', 'p-1', 'v-low', '白瓷汤盘', 2, 0, 600],
    ['ol-8', 'o-30d-ret', 'p-2', 'v-ok', '雪松香薰蜡烛', 4, 0, 800],
    ['ol-9', 'o-60d-fullret', 'p-1', 'v-zero', '白瓷汤盘', 2, 0, 500],
    ['ol-10', 'o-95d-old', 'p-1', 'v-low', '白瓷汤盘', 2, 0, 600],
    ['ol-11', 'o-void', 'p-1', 'v-zero', '白瓷汤盘', 5, 0, 500],
    ['ol-12', 'o-archived', 'p-1', 'v-zero', '白瓷汤盘', 1, 0, 500],
    ['ol-13', 'o-archived', 'p-2', 'v-ok', '雪松香薰蜡烛', 1, 0, 800],
  ];
  for (const [id, orderId, productId, variantId, snapName, qty, cancelledQty, price] of linesData) {
    await db
      .prepare(
        `INSERT INTO order_lines (id, order_id, product_id, variant_id, snapshot_name, ordered_qty, cancelled_qty, unit_price, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(id, orderId, productId, variantId, snapName, qty, cancelledQty, price, nowTs, nowTs)
      .run();
  }

  // 物化 order_summary_projection（含部分退货、全退、运输中、已签收；故意留 o-lastwk-p 无投影行验证 LEFT JOIN 回退）
  for (const [id, , , , , , , , deliveryStatus, shippedQty, returnedQty] of ordersData) {
    if (id === 'o-lastwk-p') continue;
    await db
      .prepare(
        `INSERT OR REPLACE INTO order_summary_projection
           (order_id, ordered_qty, shipped_qty, returned_qty, effective_delivery_status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .bind(id, Math.max(1, shippedQty), shippedQty, returnedQty, deliveryStatus, nowTs)
      .run();
  }

  // 退货（含有效退货 + 已取消退货，已取消退货不得扣减收入/应收）
  await db
    .prepare(
      `INSERT INTO order_returns (id, order_id, order_line_id, variant_id, quantity, status, created_at, updated_at)
       VALUES
         ('ret-1', 'o-30d-ret', 'ol-8', 'v-ok', 1, 'restocked', ?, ?),
         ('ret-2', 'o-60d-fullret', 'ol-9', 'v-zero', 2, 'restocked', ?, ?),
         ('ret-cancel', 'o-week-f1', 'ol-4', 'v-zero', 1, 'cancelled', ?, ?)`
    )
    .bind(nowTs, nowTs, nowTs, nowTs, nowTs, nowTs)
    .run();

  // 收款与退款（部分收款、全额收款、超付、退款负额）
  await db
    .prepare(
      `INSERT INTO payments (id, order_id, amount, type, method, received_at)
       VALUES
         ('pay-1', 'o-today-p1', 1000, 'payment', 'bank', ?),
         ('pay-2', 'o-today-p1', -200, 'refund', 'bank', ?),
         ('pay-3', 'o-week-d2', 650, 'payment', 'cash', ?),
         ('pay-4', 'o-week-d1', 1600, 'payment', 'wechat', ?),
         ('pay-5', 'o-95d-old', 300, 'payment', 'cash', ?)`
    )
    .bind(nowTs, nowTs, nowTs, nowTs, nowTs)
    .run();

  // 采购单与明细（覆盖草稿、已下单、运输中、已到货、已完成、已取消）
  await db
    .prepare(
      `INSERT INTO purchase_orders (id, po_no, status, remark, created_at, updated_at)
       VALUES
         ('po-draft', 'PO-01', 'draft', '草稿', ?, ?),
         ('po-ord',   'PO-02', 'ordered', '下单', ?, ?),
         ('po-ship',  'PO-03', 'shipping', '在途', ?, ?),
         ('po-arr',   'PO-04', 'arrived', '已到货', ?, ?),
         ('po-done',  'PO-05', 'completed', '已完成', ?, ?),
         ('po-canc',  'PO-06', 'cancelled', '已取消', ?, ?)`
    )
    .bind(
      nowTs - 6000, nowTs - 6000,
      nowTs - 5000, nowTs - 5000,
      nowTs - 4000, nowTs - 4000,
      nowTs - 3000, nowTs - 3000,
      nowTs - 2000, nowTs - 2000,
      nowTs - 1000, nowTs - 1000
    )
    .run();

  await db
    .prepare(
      `INSERT INTO purchase_order_items
         (id, po_id, pre_order_id, order_line_id, product_id, variant_id, quantity, received_qty, cancelled_qty, unit_cost, allocated_freight, allocated_tariff, display_status, created_at)
       VALUES
         ('poi-1', 'po-draft', 'o-today-p1', 'ol-1', 'p-1', 'v-zero', 5, 0, 0, 999, 0, 0, 'open', ?),
         ('poi-2', 'po-ord',   'o-today-p1', 'ol-1', 'p-1', 'v-zero', 4, 1, 0, 180, 10, 5, 'open', ?),
         ('poi-3', 'po-ship',  'o-week-f1',  'ol-4', 'p-1', 'v-zero', 3, 0, 1, 190, 0, 0, 'open', ?),
         ('poi-4', 'po-arr',   'o-week-d1',  'ol-5', 'p-2', 'v-ok',   2, 2, 0, 260, 15, 5, 'received', ?),
         ('poi-5', 'po-done',  'o-30d-ret',  'ol-8', 'p-2', 'v-ok',   4, 4, 0, 270, 0, 0, 'received', ?),
         ('poi-6', 'po-canc',  'o-95d-old',  'ol-10','p-1', 'v-low',  2, 0, 2, 888, 0, 0, 'cancelled', ?)`
    )
    .bind(nowTs, nowTs, nowTs, nowTs, nowTs, nowTs)
    .run();
}

describe('Phase 3 Backend Performance SOTA — Real SQLite Equivalence & Query Budget', () => {
  beforeEach(() => {
    resetManageProductSuggestSnapshotCache();
    resetManageCategoryTreeCache();
    resetCacheGenerationMemo();
  });

  afterEach(() => {
    while (closers.length > 0) {
      const close = closers.pop();
      try {
        close();
      } catch {
        // ignore
      }
    }
    vi.restoreAllMocks();
  });

  it('Task 1A: StatsRepository.getGlobalStats matches baseline 100% (empty & populated) with <=2 files scans and 1 orders scan', async () => {
    const { db, queries, resetQueries } = createTrackedDb();
    const nowTs = Date.now();
    const todayStart = getChinaDayStart();
    const repo = new StatsRepository(db);

    // 1. 边界空库等价性与 SQL 次数验证
    resetQueries();
    const emptyActual = await repo.getGlobalStats(todayStart);
    const emptySqls = [...queries];
    const emptyExpected = await baselineGetGlobalStats(db, todayStart, nowTs);
    expect(emptyActual).toEqual(emptyExpected);
    expect(emptySqls.length).toBeLessThanOrEqual(6);

    // 2. 全场景（软删除/NULL mime_type/归档订单/多行订单/访问日志）等价性与扫描次数验证
    await seedRichDashboardDataset(db, nowTs, todayStart);
    resetQueries();
    const actual = await repo.getGlobalStats(todayStart);
    const actualSqls = [...queries];
    const expected = await baselineGetGlobalStats(db, todayStart, nowTs);

    expect(actual).toEqual(expected);
    // 严格核验扫描次数：总 SQL 6 条，files 表扫描 <= 2 次，orders 表扫描 1 次
    expect(actualSqls.length).toBe(6);
    const filesScans = actualSqls.filter((q) => /\bFROM\s+files\b/i.test(q.sql));
    const ordersScans = actualSqls.filter((q) => /\bFROM\s+orders\b/i.test(q.sql));
    expect(filesScans.length).toBeLessThanOrEqual(2);
    expect(ordersScans.length).toBe(1);
    // 验证 NULL mime_type 不计入 typeCount，软删除文件与归档多行订单已正确排除
    expect(actual.files.total).toBe(5);
    expect(actual.files.typeCount).toBe(3);
    expect(actual.business.multilineOrders).toBe(1);
  });

  it('Task 1B: OrderStatsRepository.getAdminStats matches 7-SQL baseline 100% across global/multi-store/empty in <=2 SQL queries', async () => {
    const { db, queries, resetQueries } = createTrackedDb();
    const nowTs = Date.now();
    const todayStart = getChinaDayStart();
    const weekStart = todayStart - 6 * MS_PER_DAY;
    const monthStart = todayStart - 29 * MS_PER_DAY;
    const repo = new OrderStatsRepository(db);

    // 1. 空库
    resetQueries();
    const emptyActual = await repo.getAdminStats(todayStart, weekStart, monthStart);
    expect(queries.length).toBe(2);
    const emptyExpected = await baselineGetAdminStats(db, todayStart, weekStart, monthStart);
    expect(emptyActual).toEqual(emptyExpected);

    // 2. 全场景（归档/作废/多门店/全 5 类交付状态/awaitingDelivery）
    await seedRichDashboardDataset(db, nowTs, todayStart);

    for (const scopeOpt of [
      {},
      { storeIds: ['store-a'] },
      { storeIds: ['store-b'] },
      { storeIds: ['store-a', 'store-b'] },
      { storeIds: [] },
    ]) {
      resetQueries();
      const actual = await repo.getAdminStats(todayStart, weekStart, monthStart, scopeOpt);
      const queryCount = queries.length;
      const expected = await baselineGetAdminStats(db, todayStart, weekStart, monthStart, scopeOpt);

      expect(actual).toEqual(expected);
      if (Array.isArray(scopeOpt.storeIds) && scopeOpt.storeIds.length === 0) {
        expect(queryCount).toBe(0);
      } else {
        expect(queryCount).toBe(2);
      }
    }
  });

  it('Task 1C: SystemStatsProjectionRefreshService.refreshDashboardOverview matches 22-call baseline 100% in <=8 SELECT SQL queries', async () => {
    const { db, queries, resetQueries } = createTrackedDb();
    const nowTs = Date.now();
    const todayStart = getChinaDayStart();

    // 1. 空库验证
    const service = new SystemStatsProjectionRefreshService(db, { now: () => nowTs });
    resetQueries();
    const emptySaved = await service.refreshDashboardOverview();
    const emptySelects = queries.filter((q) => /^\s*(?:WITH|SELECT)\b/i.test(q.sql));
    const emptyBaseline = await baselineDashboardOverview(db, nowTs);
    const { generatedAt: _g1, ...emptyActualData } = emptySaved.payload.data;
    expect(emptyActualData).toEqual(emptyBaseline);
    expect(emptySelects.length).toBeLessThanOrEqual(8);

    // 2. 富数据全场景（软删除/归档/作废/退货/超付/账龄/采购/库存预警/分享脱敏）
    await seedRichDashboardDataset(db, nowTs, todayStart);
    resetQueries();
    const saved = await service.refreshDashboardOverview();
    const allQueries = [...queries];
    const selectQueries = allQueries.filter((q) => /^\s*(?:WITH|SELECT)\b/i.test(q.sql));
    const domainSelects = selectQueries.filter((q) => !/system_stats_projection/i.test(q.sql));
    const ordersSelects = domainSelects.filter((q) => /\bFROM\s+orders\b/i.test(q.sql));

    resetQueries();
    const baseline = await baselineDashboardOverview(db, nowTs);
    const baselineSelectCount = queries.filter((q) => /^\s*(?:WITH|SELECT)\b/i.test(q.sql)).length;
    const { generatedAt: _g2, ...actualData } = saved.payload.data;

    expect(actualData).toEqual(baseline);
    // 严格校验查询预算：业务聚合 SELECT 从基线 23 条降至 7 条（含 projection 读回共 8 条 <= 8），扫 orders 从 13 次降至 3 次
    expect(baselineSelectCount).toBe(23);
    expect(domainSelects.length).toBe(7);
    expect(selectQueries.length).toBeLessThanOrEqual(8);
    expect(ordersSelects.length).toBeLessThanOrEqual(3);
    // 确保最近分享未泄露密码哈希
    for (const share of actualData.recentShares) {
      expect(share).not.toHaveProperty('password');
    }
  });

  it('Task 2: ManageProductSuggestSnapshotService delivers 0 D1 reads on warm hit, instant invalidation on generation bump, zero KV-outage poisoning, and 100% parity with D1 fallback', async () => {
    const { db, queries, resetQueries } = createTrackedDb();
    const nowTs = Date.now();
    const kv = createMockKv();

    // 分类表已由迁移预置 78 条标准品类树，额外补充一组可控测试子类用于验证拼音/发现态命中
    await db
      .prepare(
        `INSERT INTO categories (id, name, parent_id, sort_order, created_at)
         VALUES ('cat_test_root', '测试香氛', NULL, 0, ?)`
      )
      .bind(nowTs)
      .run();
    await db
      .prepare(
        `INSERT INTO categories (id, name, parent_id, sort_order, created_at)
         VALUES ('cat_test_candle', '测试香薰蜡烛', 'cat_test_root', 0, ?)`
      )
      .bind(nowTs)
      .run();

    await db
      .prepare(
        `INSERT INTO products (id, name, spu, product_code, brand, series, category, currency, description, images, specifications, options, created_at, updated_at)
         VALUES
           ('mp-1', '雪松香薰蜡烛', 'SPU-XX-01', 'PC-01', 'ASTIER', 'Winter', '香薰蜡烛', 'CNY', '绝密内部描述', '["/file/candle-1"]', '{}', '[]', ?, ?),
           ('mp-2', '阿德莱德白瓷汤盘', 'SPU-AD-02', 'PC-02', 'ASTIER', 'Adelaide', '深盘与汤盘', 'CNY', '白瓷描述', '["/file/plate-1"]', '{}', '[]', ?, ?)`
      )
      .bind(nowTs, nowTs, nowTs, nowTs - 1000)
      .run();

    await db
      .prepare(
        `INSERT INTO product_variants (id, product_id, sku, price, cost_price, stock_quantity, options_values, variant_signature, status, created_at, updated_at)
         VALUES
           ('mv-1', 'mp-1', 'SKU-XX-1', 490, 180, 8, '{}', '{}', 'archived', ?, ?),
           ('mv-2', 'mp-2', 'SKU-AD-2', 880, 310, 12, '{}', '{}', 'active', ?, ?)`
      )
      .bind(nowTs, nowTs, nowTs, nowTs)
      .run();

    await db
      .prepare(
        `INSERT INTO product_projection (product_id, min_price, min_cost_price, total_stock, total_available, min_alert_threshold, active_variant_count, updated_at)
         VALUES
           ('mp-1', 490, 180, 8, 8, 5, 0, ?),
           ('mp-2', 880, 310, 12, 10, 5, 1, ?)`
      )
      .bind(nowTs, nowTs)
      .run();

    await db
      .prepare(
        `INSERT INTO variant_upstream_codes
           (id, product_id, variant_id, system_code, supplier_code, system_code_norm, supplier_code_norm, purchase_price, standard_price, status, created_at, updated_at)
         VALUES
           ('muc-1', 'mp-1', 'mv-1', 'OQ6NU2620', 'TSCALX2-DL', 'oq6nu2620', 'tscalx2dl', 160, 490, 'active', ?, ?)`
      )
      .bind(nowTs, nowTs)
      .run();

    const adminUser = {
      id: 'u-admin',
      type: 'admin',
      role: 'admin',
      assignments: [{ role: 'admin', scope_type: 'global', scope_id: '*' }],
      permissions: ['admin:full'],
    };
    const app = new Hono();
    app.onError(errorHandler);
    app.use('/api/manage/products/*', async (c, next) => {
      c.set('user', adminUser);
      c.set('dataScope', resolveDataScope(adminUser));
      await next();
    });
    app.route('/api/manage/products', productsApp);

    const waitUntilPromises = [];
    const ctx = {
      waitUntil: vi.fn((promise) => {
        waitUntilPromises.push(promise);
      }),
    };
    const envWithKv = { DB: db, KV: kv };

    // 1. 先采集无 KV 时的 D1 降级基线结果（确保返回排序、高亮、字段契约 100% 一致）
    const d1Discovery = await (
      await app.request('http://localhost/api/manage/products/suggest', {}, { DB: db }, ctx)
    ).json();
    const d1Pinyin = await (
      await app.request('http://localhost/api/manage/products/suggest?q=xxlz', {}, { DB: db }, ctx)
    ).json();
    const d1Chinese = await (
      await app.request(
        `http://localhost/api/manage/products/suggest?q=${encodeURIComponent('香薰')}`,
        {},
        { DB: db },
        ctx
      )
    ).json();
    const d1Code = await (
      await app.request('http://localhost/api/manage/products/suggest?q=TSCALX2', {}, { DB: db }, ctx)
    ).json();

    // 清空分类树缓存，重新在带 KV 环境下冷启动
    resetManageCategoryTreeCache();
    resetManageProductSuggestSnapshotCache();
    resetCacheGenerationMemo();
    waitUntilPromises.length = 0;

    // 2. 冷启动首击：构建快照并通过 waitUntil 异步回填 KV；严格白名单零成本/描述字段泄露
    resetQueries();
    const coldRes = await app.request(
      'http://localhost/api/manage/products/suggest?q=xxlz',
      {},
      envWithKv,
      ctx
    );
    expect(coldRes.status).toBe(200);
    const coldJson = await coldRes.json();
    expect(coldJson).toEqual(d1Pinyin);
    expect(ctx.waitUntil).toHaveBeenCalled();
    await Promise.all(waitUntilPromises);

    const snapshotKvEntry = [...kv.store.entries()].find(([k]) =>
      k.startsWith('manage:products:suggest:snapshot:v1:g:')
    );
    expect(snapshotKvEntry).toBeDefined();
    expect(snapshotKvEntry[1]).not.toContain('cost_price');
    expect(snapshotKvEntry[1]).not.toContain('min_cost_price');
    expect(snapshotKvEntry[1]).not.toContain('purchase_price');
    expect(snapshotKvEntry[1]).not.toContain('绝密内部描述');

    // 3. Isolate 内存热命中：发现态 / 拼音 / 中文 / 上游款号全部 LITERAL 0 次 D1 读！
    resetQueries();
    const warmDiscovery = await (
      await app.request('http://localhost/api/manage/products/suggest', {}, envWithKv, ctx)
    ).json();
    const warmPinyin = await (
      await app.request('http://localhost/api/manage/products/suggest?q=xxlz', {}, envWithKv, ctx)
    ).json();
    const warmChinese = await (
      await app.request(
        `http://localhost/api/manage/products/suggest?q=${encodeURIComponent('香薰')}`,
        {},
        envWithKv,
        ctx
      )
    ).json();
    const warmCode = await (
      await app.request(
        'http://localhost/api/manage/products/suggest?q=TSCALX2',
        {},
        envWithKv,
        ctx
      )
    ).json();

    expect(queries.length).toBe(0);
    expect(warmDiscovery).toEqual(d1Discovery);
    expect(warmPinyin).toEqual(d1Pinyin);
    expect(warmChinese).toEqual(d1Chinese);
    expect(warmCode).toEqual(d1Code);

    // 4. 跨 Isolate（清空内存，仅保留 KV）热命中：同样 LITERAL 0 次 D1 读！
    resetManageProductSuggestSnapshotCache();
    resetManageCategoryTreeCache();
    resetQueries();
    const crossIsolateRes = await (
      await app.request('http://localhost/api/manage/products/suggest?q=xxlz', {}, envWithKv, ctx)
    ).json();
    expect(queries.length).toBe(0);
    expect(crossIsolateRes).toEqual(d1Pinyin);

    // 5. GET /api/manage/products?search=xxlz 复用快照 precomputedPinyinRecall，消除 LIMIT 4000 扫表
    resetQueries();
    const listPinyinRes = await app.request(
      'http://localhost/api/manage/products?search=xxlz',
      {},
      envWithKv,
      ctx
    );
    expect(listPinyinRes.status).toBe(200);
    const listPinyinJson = await listPinyinRes.json();
    expect(listPinyinJson.data.some((p) => p.id === 'mp-1')).toBe(true);
    expect(queries.some((q) => /LIMIT\s+4000/i.test(q.sql))).toBe(false);

    // 6. 变更代际（MANAGE_PRODUCTS）后立即可见新商品
    await db
      .prepare(
        `INSERT INTO products (id, name, spu, product_code, brand, series, category, currency, description, images, specifications, options, created_at, updated_at)
         VALUES ('mp-3', '京都抹茶茶碗', 'SPU-JD-03', 'PC-03', 'KYOTO', 'Tea', '茶碗', 'CNY', '', '[]', '{}', '[]', ?, ?)`
      )
      .bind(nowTs + 1000, nowTs + 1000)
      .run();
    await db
      .prepare(
        `INSERT INTO product_projection (product_id, min_price, min_cost_price, total_stock, total_available, min_alert_threshold, active_variant_count, updated_at)
         VALUES ('mp-3', 360, 120, 5, 5, 2, 1, ?)`
      )
      .bind(nowTs + 1000)
      .run();

    await bumpCacheGeneration(envWithKv, [CACHE_SCOPES.MANAGE_PRODUCTS]);
    waitUntilPromises.length = 0;
    const afterBumpJson = await (
      await app.request('http://localhost/api/manage/products/suggest?q=jdmc', {}, envWithKv, ctx)
    ).json();
    await Promise.all(waitUntilPromises);
    expect(afterBumpJson.data.suggestions.some((s) => s.type === 'product' && s.id === 'mp-3')).toBe(
      true
    );

    // 7. KV 瞬态故障：优雅降级 D1 返回 200 且绝不毒化缓存；KV 恢复后立即重新命中 0 D1 读
    resetManageProductSuggestSnapshotCache();
    resetManageCategoryTreeCache();
    resetCacheGenerationMemo();
    kv.setFailGet(true);
    const degradedRes = await app.request(
      'http://localhost/api/manage/products/suggest?q=jdmc',
      {},
      envWithKv,
      ctx
    );
    expect(degradedRes.status).toBe(200);
    const degradedJson = await degradedRes.json();
    expect(degradedJson.data.suggestions.some((s) => s.type === 'product' && s.id === 'mp-3')).toBe(
      true
    );

    // KV 恢复后无毒化：能再次命中 KV 并实现 0 D1 读
    kv.setFailGet(false);
    resetQueries();
    const recoveredJson = await (
      await app.request('http://localhost/api/manage/products/suggest?q=jdmc', {}, envWithKv, ctx)
    ).json();
    expect(queries.length).toBe(0);
    expect(recoveredJson.data.suggestions.some((s) => s.type === 'product' && s.id === 'mp-3')).toBe(
      true
    );

    // 服务类单测：直接验证 ManageProductSuggestSnapshotService.getSnapshot 缺失 KV 时返回 null
    const svc = new ManageProductSuggestSnapshotService();
    expect(await svc.getSnapshot({ env: { DB: db } })).toBeNull();
  });

  it('Task 3: GET /api/manage/erp-sync/connections aggregates per-connection stats in 1 SQL query with 100% parity to /connections/:id/stats and zero AES-GCM decrypt', async () => {
    const { db, queries, resetQueries } = createTrackedDb();
    const nowTs = Date.now();

    // 插入 3 条 ERP 连接：混合日志、仅失败日志且含坏密文（验证零解密）、零日志连接
    await db
      .prepare(
        `INSERT INTO erp_connections (id, name, adapter_type, base_url, auth_type, credentials, config, sync_direction, enabled, created_at, updated_at)
         VALUES
           ('erp-a', '主仓 ERP', 'generic', 'https://erp-a.example.com', 'api_key', ?, ?, 'push', 1, ?, ?),
           ('erp-b', '备仓 ERP', 'generic', 'https://erp-b.example.com', 'api_key', ?, ?, 'push', 1, ?, ?),
           ('erp-c', '新接入 ERP', 'generic', 'https://erp-c.example.com', 'api_key', '{}', '{}', 'push', 1, ?, ?)`
      )
      .bind(
        JSON.stringify({ apiKey: 'secret-a-key' }),
        JSON.stringify({ webhook_secret: 'whsec_a', maxPages: 10 }),
        nowTs - 3000,
        nowTs - 3000,
        `${ERP_SEALED_PREFIX}CORRUPT_IV:CORRUPT_CIPHER`,
        JSON.stringify({ webhook_secret: `${ERP_SEALED_PREFIX}BAD:DATA`, maxPages: 5 }),
        nowTs - 2000,
        nowTs - 2000,
        nowTs - 1000,
        nowTs - 1000
      )
      .run();

    await db
      .prepare(
        `INSERT INTO erp_sync_logs (id, connection_id, entity_type, entity_id, direction, action, status, created_at)
         VALUES
           ('l-1', 'erp-a', 'product', 'p-1', 'push', 'create', 'success', ?),
           ('l-2', 'erp-a', 'product', 'p-2', 'push', 'update', 'success', ?),
           ('l-3', 'erp-a', 'product', 'p-3', 'push', 'update', 'failed', ?),
           ('l-4', 'erp-a', 'product', 'p-4', 'push', 'update', 'pending', ?),
           ('l-5', 'erp-a', 'product', 'p-5', 'push', 'update', 'conflict', ?),
           ('l-6', 'erp-b', 'product', 'p-6', 'push', 'create', 'failed', ?),
           ('l-7', 'erp-b', 'product', 'p-7', 'push', 'create', 'failed', ?)`
      )
      .bind(nowTs, nowTs, nowTs, nowTs, nowTs, nowTs, nowTs)
      .run();

    const adminUser = {
      id: 'u-admin',
      type: 'admin',
      role: 'admin',
      assignments: [{ role: 'admin', scope_type: 'global', scope_id: '*' }],
      permissions: ['admin:full'],
    };
    const app = new Hono();
    app.onError(errorHandler);
    app.use('/api/manage/erp-sync/*', async (c, next) => {
      c.set('user', adminUser);
      await next();
    });
    app.route('/api/manage/erp-sync', erpSyncApp);

    const decryptSpy = vi.spyOn(crypto.subtle, 'decrypt');

    // 1. 列表接口严格仅执行 1 条 SQL 且零 AES-GCM 解密
    resetQueries();
    const listRes = await app.request(
      'http://localhost/api/manage/erp-sync/connections',
      { method: 'GET' },
      { DB: db }
    );
    expect(listRes.status).toBe(200);
    expect(queries.length).toBe(1);
    expect(decryptSpy).not.toHaveBeenCalled();

    const listBody = await listRes.json();
    expect(listBody.success).toBe(true);
    expect(listBody.data).toHaveLength(3);
    // 严禁泄露任何敏感密钥
    const serialized = JSON.stringify(listBody.data);
    expect(serialized).not.toContain('secret-a-key');
    expect(serialized).not.toContain('whsec_a');
    expect(serialized).not.toContain('CORRUPT_CIPHER');

    // 2. 与逐个调用 /connections/:id/stats 100% 数值字段对齐
    const repo = new ErpSyncRepository(db);
    for (const conn of listBody.data) {
      const statsRes = await app.request(
        `http://localhost/api/manage/erp-sync/connections/${conn.id}/stats`,
        { method: 'GET' },
        { DB: db }
      );
      expect(statsRes.status).toBe(200);
      const statsBody = await statsRes.json();
      expect(conn.stats).toEqual(statsBody.data);
      expect(conn.stats).toEqual(await repo.getSyncStats(conn.id));
    }

    const byId = Object.fromEntries(listBody.data.map((c) => [c.id, c]));
    expect(byId['erp-a'].stats).toEqual({
      total: 5,
      success: 2,
      failed: 1,
      pending: 1,
      conflict: 1,
    });
    expect(byId['erp-b'].stats).toEqual({
      total: 2,
      success: 0,
      failed: 2,
      pending: 0,
      conflict: 0,
    });
    expect(byId['erp-c'].stats).toEqual({
      total: 0,
      success: 0,
      failed: 0,
      pending: 0,
      conflict: 0,
    });
  });
});
