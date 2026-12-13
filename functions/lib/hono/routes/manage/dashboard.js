import { Hono } from 'hono';
import { withCache } from '../../middleware/cache.js';
import { requirePermission } from '../../middleware/auth.js';
import { evaluateUserPermission } from '../../../authz/index.js';
import { SystemStatsProjectionRepository } from '../../../../repositories/SystemStatsProjectionRepository.js';
import {
  STATS_PROJECTION_SCOPES,
  SystemStatsProjectionRefreshService,
} from '../../../../services/SystemStatsProjectionRefreshService.js';
import { OrderStatsRepository } from '../../../../repositories/OrderStatsRepository.js';
import { OrderRepository } from '../../../../repositories/OrderRepository.js';
import { PaymentRepository } from '../../../../repositories/PaymentRepository.js';
import { getChinaDayStart } from '../../../../_shared/utils.js';
import { ForbiddenError } from '../../errors.js';
import { getRequestDataScope } from './orders/authz-helpers.js';

const DAY_MS = 24 * 60 * 60 * 1000;

const app = new Hono();
app.use('*', requirePermission('stats:read'));

async function loadDashboardProjection(db) {
  const projectionRepo = new SystemStatsProjectionRepository(db);
  const cachedProjection = await projectionRepo.get(STATS_PROJECTION_SCOPES.DASHBOARD_OVERVIEW);
  if (cachedProjection?.payload) {
    return cachedProjection.payload;
  }

  const refreshService = new SystemStatsProjectionRefreshService(db, {
    projectionRepo,
  });
  const refreshedProjection = await refreshService.refresh(
    STATS_PROJECTION_SCOPES.DASHBOARD_OVERVIEW
  );
  return refreshedProjection?.payload || { data: null };
}

async function resolveDashboardPermissions(c, user) {
  if (!user) {
    return {
      canManageProducts: false,
      canManageOrders: false,
      canReadFiles: false,
      canReadSpaces: false,
    };
  }
  const path = c.req.path;
  const method = c.req.method;
  const [canManageProducts, canManageOrders, canReadFiles, canReadSpaces] = await Promise.all([
    evaluateUserPermission({ user, permission: 'products:manage', path, method }),
    evaluateUserPermission({ user, permission: 'orders:manage', path, method }),
    evaluateUserPermission({ user, permission: 'files:read', path, method }),
    evaluateUserPermission({ user, permission: 'spaces:read', path, method }),
  ]);
  return { canManageProducts, canManageOrders, canReadFiles, canReadSpaces };
}

function sanitizeDashboardPayload(payload, { canViewCost, permissions }) {
  if (!payload || typeof payload !== 'object') return payload;
  const clone = { ...payload };
  if (!clone.data || typeof clone.data !== 'object') {
    return clone;
  }

  const safeData = { ...clone.data };

  if (!canViewCost) {
    delete safeData.profit;
    if (safeData.inventory && typeof safeData.inventory === 'object') {
      const nextInventory = { ...safeData.inventory };
      if (nextInventory.summary && typeof nextInventory.summary === 'object') {
        const { totalInventoryValue: _omitValue, ...safeSummary } = nextInventory.summary;
        nextInventory.summary = safeSummary;
      }
      safeData.inventory = nextInventory;
    }
  }

  if (!permissions.canManageProducts) {
    delete safeData.inventory;
    delete safeData.procurement;
  }

  if (!permissions.canManageOrders) {
    delete safeData.receivables;
  }

  if (!permissions.canReadFiles) {
    delete safeData.recentFiles;
  }

  if (!permissions.canReadSpaces && !permissions.canReadFiles) {
    delete safeData.recentShares;
    delete safeData.activeSharesCount;
  }

  clone.data = safeData;
  return clone;
}

/**
 * 查询授权门店的预订单对比快照（单条 json_each 参数化 SQL，支持无限门店，默认排除已归档单）
 */
async function loadScopedStoreBreakdown(db, storeIds, todayStart, weekStart) {
  if (!Array.isArray(storeIds) || storeIds.length === 0) {
    return [];
  }
  const scopedJson = JSON.stringify(storeIds);
  const { results = [] } = await db
    .prepare(
      `
      SELECT
        s.id AS store_id,
        s.name AS store_name,
        COALESCE(SUM(CASE WHEN o.id IS NOT NULL AND o.created_at >= ? THEN 1 ELSE 0 END), 0) AS today_count,
        COALESCE(SUM(CASE WHEN o.id IS NOT NULL AND o.created_at >= ? THEN 1 ELSE 0 END), 0) AS week_count,
        COALESCE(SUM(CASE WHEN o.id IS NOT NULL AND o.status = 'pending' THEN 1 ELSE 0 END), 0) AS pending_count,
        COALESCE(SUM(CASE WHEN o.id IS NOT NULL AND o.status IN ('fulfilled', 'delivered') THEN 1 ELSE 0 END), 0) AS completed_count,
        COALESCE(SUM(CASE WHEN o.id IS NOT NULL AND o.status NOT IN ('void', 'rejected') THEN 1 ELSE 0 END), 0) AS active_count
      FROM stores s
      LEFT JOIN orders o
        ON o.store_id = s.id
       AND o.archived_at IS NULL
      WHERE s.id IN (SELECT value FROM json_each(?))
      GROUP BY s.id, s.name
      ORDER BY week_count DESC, s.name ASC
      LIMIT 50
    `
    )
    .bind(todayStart, weekStart, scopedJson)
    .all();

  return results.map((row) => {
    const activeCount = Number(row.active_count || 0);
    const completedCount = Number(row.completed_count || 0);
    return {
      storeId: row.store_id,
      storeName: row.store_name || row.store_id,
      todayCount: Number(row.today_count || 0),
      weekCount: Number(row.week_count || 0),
      pendingCount: Number(row.pending_count || 0),
      completedCount,
      activeCount,
      fulfillmentRate: activeCount > 0 ? Math.round((completedCount / activeCount) * 100) : 0,
    };
  });
}

/**
 * GET /overview - 获取仪表盘概览数据 (SOTA: 全链路聚合接口，按门店作用域、RBAC 权限与成本可见性隔离)
 */
app.get('/overview', withCache(20), async (c) => {
  const scope = getRequestDataScope(c);
  if (scope.mode === 'none') {
    throw new ForbiddenError('无权访问仪表盘统计数据');
  }

  const user = c.get('user');
  const permissions = await resolveDashboardPermissions(c, user);

  if (scope.mode === 'stores') {
    const todayStart = getChinaDayStart();
    const weekStart = todayStart - 6 * DAY_MS;
    const monthStart = todayStart - 29 * DAY_MS;
    const orderStatsRepo = new OrderStatsRepository(c.env.DB);
    const orderRepo = new OrderRepository(c.env.DB);
    const paymentRepo = new PaymentRepository(c.env.DB);

    const [stats, pendingList, storeBreakdown, receivables] = await Promise.all([
      orderStatsRepo.getAdminStats(todayStart, weekStart, monthStart, {
        storeIds: scope.storeIds,
      }),
      orderRepo.listForAdmin({
        status: 'pending',
        storeIds: scope.storeIds,
        page: 1,
        limit: 10,
      }),
      loadScopedStoreBreakdown(c.env.DB, scope.storeIds, todayStart, weekStart),
      permissions.canManageOrders
        ? Promise.all([
            paymentRepo.getReceivablesSummary({ storeIds: scope.storeIds }),
            paymentRepo.getTopDebtors(5, { storeIds: scope.storeIds }),
          ]).then(([summary, topDebtors]) => ({
            ...summary,
            topDebtors,
          }))
        : Promise.resolve(null),
    ]);

    return c.json({
      success: true,
      data: {
        stats,
        recentPendingOrders: pendingList?.items || [],
        scopedStores: scope.storeIds,
        storeBreakdown,
        ...(receivables ? { receivables } : {}),
      },
    });
  }

  const projection = await loadDashboardProjection(c.env.DB);
  const sanitized = sanitizeDashboardPayload(projection, {
    canViewCost: scope.canViewCost,
    permissions,
  });
  return c.json({
    success: true,
    ...(sanitized || {}),
  });
});

export default app;
