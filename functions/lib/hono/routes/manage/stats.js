import { Hono } from 'hono';
import { requirePermission } from '../../middleware/auth.js';
import { withCache } from '../../middleware/cache.js';
import { getChinaDayStart } from '../../../../_shared/utils.js';
import { ForbiddenError } from '../../errors.js';
import { StatsRepository } from '../../../../repositories/StatsRepository.js';
import { OrderStatsRepository } from '../../../../repositories/OrderStatsRepository.js';
import { SystemStatsProjectionRepository } from '../../../../repositories/SystemStatsProjectionRepository.js';
import {
  STATS_PROJECTION_SCOPES,
  SystemStatsProjectionRefreshService,
} from '../../../../services/SystemStatsProjectionRefreshService.js';
import { getRequestDataScope } from './orders/authz-helpers.js';

const app = new Hono();

async function loadStatsProjection(db) {
  const projectionRepo = new SystemStatsProjectionRepository(db);
  const cachedProjection = await projectionRepo.get(STATS_PROJECTION_SCOPES.MANAGE_STATS);
  if (cachedProjection?.payload) {
    return cachedProjection.payload;
  }

  const refreshService = new SystemStatsProjectionRefreshService(db, {
    projectionRepo,
  });
  const refreshedProjection = await refreshService.refresh(STATS_PROJECTION_SCOPES.MANAGE_STATS);
  return refreshedProjection?.payload || { data: null };
}

function stripProfitFromStats(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  const clone = { ...payload };
  if (clone.data && typeof clone.data === 'object') {
    const { profit: _omitProfit, ...safeData } = clone.data;
    if (safeData.charts && typeof safeData.charts === 'object') {
      const {
        profitTrend: _omitTrend,
        profitByProduct: _omitByProduct,
        ...safeCharts
      } = safeData.charts;
      safeData.charts = safeCharts;
    }
    clone.data = safeData;
  }
  return clone;
}

/**
 * GET /api/manage/stats - 获取系统统计信息（按门店作用域与成本可见性裁剪）
 */
app.get('/', requirePermission('stats:read'), withCache(60), async (c) => {
  const scope = getRequestDataScope(c);
  if (scope.mode === 'none') {
    throw new ForbiddenError('无权访问统计数据');
  }

  if (scope.mode === 'stores') {
    const todayStart = getChinaDayStart();
    const dayMs = 24 * 60 * 60 * 1000;
    const weekStart = todayStart - 6 * dayMs;
    const monthStart = todayStart - 29 * dayMs;
    const orderStatsRepo = new OrderStatsRepository(c.env.DB);
    const orderStats = await orderStatsRepo.getAdminStats(todayStart, weekStart, monthStart, {
      storeIds: scope.storeIds,
    });
    return c.json({
      success: true,
      data: {
        orders: orderStats,
        scopedStores: scope.storeIds,
      },
    });
  }

  const projection = await loadStatsProjection(c.env.DB);
  const sanitized = scope.canViewCost ? projection : stripProfitFromStats(projection);
  return c.json({
    success: true,
    ...(sanitized || {}),
  });
});

/**
 * GET /api/manage/stats/uploads - 上传统计（按日期）
 */
app.get('/uploads', requirePermission('stats:read'), withCache(120), async (c) => {
  const scope = getRequestDataScope(c);
  if (scope.mode !== 'global') {
    throw new ForbiddenError('仅总部管理人员可查看全站上传统计');
  }
  const { env } = c;
  const days = Math.max(1, Math.min(365, parseInt(c.req.query('days') || '30', 10) || 30));

  const todayStart = getChinaDayStart();
  const startTime = todayStart - (days - 1) * 24 * 60 * 60 * 1000;

  const repo = new StatsRepository(env.DB);
  const results = await repo.getUploadTrends(startTime);

  return c.json({
    success: true,
    data: {
      period: days,
      uploads: results,
    },
  });
});

export default app;
