import { Hono } from 'hono';
import { withCache } from '../../middleware/cache.js';
import { requirePermission } from '../../middleware/auth.js';
import { SystemStatsProjectionRepository } from '../../../../repositories/SystemStatsProjectionRepository.js';
import {
  STATS_PROJECTION_SCOPES,
  SystemStatsProjectionRefreshService,
} from '../../../../services/SystemStatsProjectionRefreshService.js';
import { OrderStatsRepository } from '../../../../repositories/OrderStatsRepository.js';
import { OrderRepository } from '../../../../repositories/OrderRepository.js';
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

function stripProfitFromDashboard(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  const clone = { ...payload };
  if (clone.data && typeof clone.data === 'object') {
    const { profit: _omitProfit, ...safeData } = clone.data;
    clone.data = safeData;
  }
  return clone;
}

/**
 * GET /overview - 获取仪表盘概览数据 (SOTA: 聚合接口，按门店作用域与成本可见性隔离)
 */
app.get('/overview', withCache(20), async (c) => {
  const scope = getRequestDataScope(c);
  if (scope.mode === 'none') {
    throw new ForbiddenError('无权访问仪表盘统计数据');
  }

  if (scope.mode === 'stores') {
    const todayStart = getChinaDayStart();
    const weekStart = todayStart - 6 * DAY_MS;
    const monthStart = todayStart - 29 * DAY_MS;
    const orderStatsRepo = new OrderStatsRepository(c.env.DB);
    const orderRepo = new OrderRepository(c.env.DB);
    const [stats, pendingList] = await Promise.all([
      orderStatsRepo.getAdminStats(todayStart, weekStart, monthStart, {
        storeIds: scope.storeIds,
      }),
      orderRepo.listForAdmin({
        status: 'pending',
        storeIds: scope.storeIds,
        page: 1,
        limit: 10,
      }),
    ]);
    return c.json({
      success: true,
      data: {
        stats,
        recentPendingOrders: pendingList?.items || [],
        scopedStores: scope.storeIds,
      },
    });
  }

  const projection = await loadDashboardProjection(c.env.DB);
  const sanitized = scope.canViewCost ? projection : stripProfitFromDashboard(projection);
  return c.json({
    success: true,
    ...(sanitized || {}),
  });
});

export default app;
