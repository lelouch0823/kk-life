import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { BindWechatSchema } from '../../schemas/sales.js';
import { SalespersonRepository } from '../../../../repositories/SalespersonRepository.js';
import { SalesSessionRepository } from '../../../../repositories/SalesSessionRepository.js';
import { getWeChatOpenid } from '../../../../services/WeChatService.js';
import { withCache } from '../../middleware/cache.js';
import { clearSalesSessionCookies } from '../../_shared/auth-helpers.js';
import { NotFoundError } from '../../errors.js';
import { scheduleAuditEvent } from '../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../_shared/audit-route-contract.js';

const app = new Hono();

export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'POST',
    path: '/bind-wechat',
    domain: 'sales-profile',
    action: 'sales.profile.bind_wechat',
    severity: 'high',
    targetType: 'salesperson',
  },
  {
    method: 'POST',
    path: '/auth/logout-all',
    domain: 'sales-auth',
    action: 'sales.auth.logout_all',
    severity: 'high',
    targetType: 'salesperson',
  },
  {
    method: 'DELETE',
    path: '/auth/sessions/:sid',
    domain: 'sales-auth',
    action: 'sales.auth.session_revoke',
    severity: 'high',
    targetType: 'sales_session',
  },
]);

const renderMe = async (c) => {
  const salesperson = c.get('salesperson');
  let salesStores = Array.isArray(salesperson.salesStores) ? salesperson.salesStores : [];

  // 全局角色（salesStoreIds === null）在销售端支持按活跃门店切换服务门店
  if (
    salesStores.length === 0 &&
    salesperson.isUnifiedUser &&
    salesperson.salesStoreIds === null &&
    c.env?.DB &&
    typeof c.env.DB.prepare === 'function'
  ) {
    try {
      const { results = [] } = await c.env.DB.prepare(
        `SELECT id, name, code FROM stores WHERE is_active = 1 ORDER BY sort_order ASC, name ASC LIMIT 100`
      ).all();
      salesStores = results.map((s) => ({
        id: s.id,
        name: s.name,
        code: s.code || '',
      }));
    } catch {
      salesStores = [];
    }
  }

  return c.json({
    success: true,
    data: {
      id: salesperson.id,
      name: salesperson.name,
      store: salesperson.store,
      storeId: salesperson.storeId || null,
      phone: salesperson.phone,
      sessionId: salesperson.sessionId || null,
      canAccessAdmin: Boolean(salesperson.canAccessAdmin),
      ...(salesperson.salesStoreIds !== undefined
        ? { salesStoreIds: salesperson.salesStoreIds }
        : {}),
      ...(salesStores.length > 0 ? { salesStores } : {}),
    },
  });
};

/**
 * GET /auth/me 与 GET /auth - 获取当前已认证销售顾问档案
 */
app.get('/auth/me', renderMe);
app.get('/auth', renderMe);

/**
 * GET /auth/sessions - 查询当前销售顾问的所有活跃登录设备
 */
app.get('/auth/sessions', async (c) => {
  const salesperson = c.get('salesperson');
  const sessionRepo = new SalesSessionRepository(c.env.DB);
  const sessions = await sessionRepo.listActiveBySalesperson(salesperson.id);
  return c.json({
    success: true,
    data: sessions.map((item) => ({
      ...item,
      isCurrent: item.id === salesperson.sessionId,
    })),
  });
});

/**
 * DELETE /auth/sessions/:sid - 远程下线指定设备会话
 */
app.delete('/auth/sessions/:sid', async (c) => {
    const salesperson = c.get('salesperson');
    const targetSid = c.req.param('sid');
    const sessionRepo = new SalesSessionRepository(c.env.DB);
    const revoked = await sessionRepo.revokeById(targetSid, salesperson.id, 'manual_revoke');

    if (!revoked) {
      throw new NotFoundError('会话不存在或已下线');
    }

    const revokedSelf = targetSid === salesperson.sessionId;
    if (revokedSelf) {
      clearSalesSessionCookies(c);
    }

    scheduleAuditEvent(c, {
      domain: 'sales-auth',
      action: 'sales.auth.session_revoke',
      result: 'success',
      severity: 'high',
      targetType: 'sales_session',
      targetId: targetSid,
      target_label: salesperson.name,
      summary: `${salesperson.name} revoked sales session ${targetSid}`,
      metadata: { salespersonId: salesperson.id, revokedSelf },
    });

    return c.json({
      success: true,
      data: { revokedSessionId: targetSid, revokedSelf },
      message: '已下线该设备',
    });
  }
);

/**
 * POST /auth/logout-all - 一键下线当前账号全部登录设备（递增 token_version + 吊销全量会话）
 */
app.post('/auth/logout-all', async (c) => {
    const salesperson = c.get('salesperson');
    const { env } = c;
    const salespersonRepo = new SalespersonRepository(env.DB, {
      passwordPepper: env.PASSWORD_PEPPER || env.JWT_SECRET,
      legacyPasswordPepper: env.JWT_SECRET,
    });
    const sessionRepo = new SalesSessionRepository(env.DB);

    await Promise.all([
      salespersonRepo.bumpTokenVersion(salesperson.id),
      sessionRepo.revokeAllForSalesperson(salesperson.id, 'logout_all'),
    ]);

    clearSalesSessionCookies(c);

    scheduleAuditEvent(c, {
      domain: 'sales-auth',
      action: 'sales.auth.logout_all',
      result: 'success',
      severity: 'high',
      targetType: 'salesperson',
      targetId: salesperson.id,
      target_label: salesperson.name,
      summary: `${salesperson.name} logged out all sales sessions`,
    });

    return c.json({ success: true, message: '已下线全部设备' });
  }
);

/**
 * POST /bind-wechat - 绑定微信
 */
app.post('/bind-wechat', zValidator('json', BindWechatSchema), async (c) => {
    const salesperson = c.get('salesperson');
    const { code } = c.req.valid('json');
    const { env } = c;

    let openid;
    try {
      const wxData = await getWeChatOpenid(env, code);
      openid = wxData.openid;
    } catch (err) {
      if (err.message === '微信登录未配置') {
        return c.json({ success: false, error: '微信登录未配置' }, 503);
      }
      throw err;
    }

    const repo = new SalespersonRepository(env.DB, {
      passwordPepper: env.PASSWORD_PEPPER || env.JWT_SECRET,
      legacyPasswordPepper: env.JWT_SECRET,
    });
    await repo.updateWechatOpenid(salesperson.id, openid);
    scheduleAuditEvent(c, {
      domain: 'sales-profile',
      action: 'sales.profile.bind_wechat',
      result: 'success',
      severity: 'high',
      targetType: 'salesperson',
      targetId: salesperson.id,
      target_label: salesperson.name,
      summary: `${salesperson.name} bound WeChat`,
    });

    return c.json({ success: true, message: '绑定成功' });
  }
);

/**
 * GET /stats - 获取个人业绩统计
 */
app.get('/stats', withCache(20), async (c) => {
  const salesperson = c.get('salesperson');
  const { env } = c;

  const { OrderStatsRepository } = await import('../../../../repositories/OrderStatsRepository.js');
  const { getChinaDayStart, getChinaDateStr } = await import('../../../../api/utils/date.js');

  const statsRepo = new OrderStatsRepository(env.DB);
  const todayStart = getChinaDayStart();
  const monthStart = todayStart - 29 * 24 * 60 * 60 * 1000;

  const stats = await statsRepo.getSalesFullStats(salesperson.id, monthStart);

  const trendMap = new Map();
  stats.trend.forEach((row) => {
    trendMap.set(row.date, row.count);
  });

  const monthlyTrend = [];
  for (let i = 29; i >= 0; i--) {
    const dateStr = getChinaDateStr(todayStart - i * 24 * 60 * 60 * 1000);
    monthlyTrend.push({ date: dateStr, count: trendMap.get(dateStr) || 0 });
  }

  return c.json({
    success: true,
    data: {
      totalOrders: stats.total,
      completedOrders: stats.completed,
      monthOrders: stats.month,
      monthlyTrend,
    },
  });
});

export default app;
