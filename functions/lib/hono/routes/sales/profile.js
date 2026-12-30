import { Hono } from 'hono';
import { setCookie } from 'hono/cookie';
import { zValidator } from '@hono/zod-validator';
import { BindWechatSchema } from '../../schemas/sales.js';
import { SalespersonRepository } from '../../../../repositories/SalespersonRepository.js';
import { SalesSessionRepository } from '../../../../repositories/SalesSessionRepository.js';
import { UserSessionRepository } from '../../../../repositories/UserSessionRepository.js';
import {
  UNIFIED_ACCESS_COOKIE,
  UNIFIED_REFRESH_COOKIE,
} from '../../../../services/AuthSessionService.js';
import { ADMIN_AUTH_COOKIE } from '../../../../_shared/utils.js';
import { generateScopedAccessToken } from '../../../../api/utils/auth.js';
import { getWeChatOpenid } from '../../../../services/WeChatService.js';
import { buildRevokeAllUserCredentialsStatements } from '../../../../services/CredentialRevocationService.js';
import { withCache } from '../../middleware/cache.js';
import { noStoreMiddleware } from '../../middleware/no-store.js';
import { clearSalesSessionCookies } from '../../_shared/auth-helpers.js';
import { NotFoundError, ConflictError } from '../../errors.js';
import { executeAtomicBatch } from '../../../../lib/db/batch.js';
import { isUniqueConstraintError } from '../../../../lib/db/errors.js';
import { scheduleAuditEvent } from '../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../_shared/audit-route-contract.js';
import { buildSalesAuditActor } from './_shared/audit-actor.js';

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

function clearUnifiedAndSalesCookies(c) {
  clearSalesSessionCookies(c);
  const secure = String(c.req.url || '').startsWith('https://');
  setCookie(c, UNIFIED_ACCESS_COOKIE, '', {
    path: '/',
    httpOnly: true,
    secure,
    sameSite: 'Strict',
    maxAge: 0,
  });
  setCookie(c, UNIFIED_REFRESH_COOKIE, '', {
    path: '/api/v1/auth',
    httpOnly: true,
    secure,
    sameSite: 'Strict',
    maxAge: 0,
  });
  setCookie(c, ADMIN_AUTH_COOKIE, '', {
    path: '/',
    httpOnly: true,
    secure,
    sameSite: 'Strict',
    maxAge: 0,
  });
}

const renderMe = async (c) => {
  const salesperson = c.get('salesperson');
  const dataScope = c.get('dataScope') || null;
  let salesStores = Array.isArray(salesperson.salesStores) ? [...salesperson.salesStores] : [];

  // 1. 全局写管理角色（admin/manager）切入销售端时返回全部启用门店以支持按门店开单（与 sales/orders.js 对齐）
  const isGlobalSales = Boolean(salesperson.isGlobalSales || dataScope?.isGlobalWrite);
  if (
    salesStores.length === 0 &&
    salesperson.isUnifiedUser &&
    isGlobalSales &&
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
  } else if (
    salesStores.length > 0 &&
    salesStores.some((s) => !s.name || s.name === s.id) &&
    c.env?.DB &&
    typeof c.env.DB.prepare === 'function'
  ) {
    // 2. 若仅带 storeId 未水合门店名/编码，从 stores 表按 json_each(?) 单参补齐（消除 50 门店截断）
    try {
      const ids = [...new Set(salesStores.map((s) => String(s?.id || '').trim()).filter(Boolean))];
      if (ids.length > 0) {
        const { results = [] } = await c.env.DB.prepare(
          `SELECT id, name, code
           FROM stores
           WHERE is_active = 1
             AND id IN (SELECT value FROM json_each(?))`
        )
          .bind(JSON.stringify(ids))
          .all();
        const map = new Map(results.map((r) => [r.id, r]));
        salesStores = salesStores.map((s) => {
          const hit = map.get(s.id);
          return hit ? { id: hit.id, name: hit.name, code: hit.code || '' } : s;
        });
      }
    } catch {
      // 保留现有列表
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

const SALES_MEDIA_TOKEN_TTL_SECONDS = 10 * 60;

/**
 * GET /auth/me 与 GET /auth - 获取当前已认证销售顾问档案（禁止浏览器与代理缓存个人会话档案）
 */
app.get('/auth/me', noStoreMiddleware(), renderMe);
app.get('/auth', noStoreMiddleware(), renderMe);

/**
 * GET /auth/media-token - 签发短效销售媒体访问票据（供小程序 <image src="/file/:id?access=..."> 鉴权）
 */
app.get('/auth/media-token', noStoreMiddleware(), async (c) => {
  const salesperson = c.get('salesperson');
  const expiresIn = SALES_MEDIA_TOKEN_TTL_SECONDS;
  const payload =
    salesperson?.isUnifiedUser && salesperson.userId
      ? {
          type: 'sales_file_access',
          principalType: 'user',
          sub: salesperson.userId,
          spId: salesperson.id,
          sid: salesperson.sessionId || null,
          tv: Number(salesperson.token_version || 1),
        }
      : {
          type: 'sales_file_access',
          principalType: 'salesperson',
          sub: salesperson.id,
          sid: salesperson.sessionId || null,
          ver: Number(salesperson.token_version || 1),
        };

  const token = await generateScopedAccessToken(payload, c.env, expiresIn);
  return c.json({
    success: true,
    data: {
      token,
      expiresIn,
      expiresAt: Date.now() + expiresIn * 1000,
    },
  });
});

/**
 * GET /auth/sessions - 查询当前销售顾问的所有活跃登录设备
 */
app.get('/auth/sessions', noStoreMiddleware(), async (c) => {
  const salesperson = c.get('salesperson');
  if (salesperson?.isUnifiedUser && salesperson.userId) {
    const userSessionRepo = new UserSessionRepository(c.env.DB);
    const sessions = await userSessionRepo.listActiveByUser(salesperson.userId);
    return c.json({
      success: true,
      data: sessions.map((item) => ({
        ...item,
        isCurrent: item.id === salesperson.sessionId,
      })),
    });
  }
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
  const targetSid = String(c.req.param('sid') || '').trim();
  if (!targetSid || targetSid.length > 128) {
    throw new NotFoundError('会话不存在或已下线');
  }
  let revoked = false;
  if (salesperson?.isUnifiedUser && salesperson.userId) {
    revoked = await new UserSessionRepository(c.env.DB).revokeById(
      targetSid,
      salesperson.userId,
      'manual_revoke'
    );
  } else {
    const sessionRepo = new SalesSessionRepository(c.env.DB);
    revoked = await sessionRepo.revokeById(targetSid, salesperson.id, 'manual_revoke');
  }

  if (!revoked) {
    throw new NotFoundError('会话不存在或已下线');
  }

  const revokedSelf = targetSid === salesperson.sessionId;
  if (revokedSelf) {
    clearUnifiedAndSalesCookies(c);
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
    ...buildSalesAuditActor(c, salesperson),
  });

  return c.json({
    success: true,
    data: { revokedSessionId: targetSid, revokedSelf },
    message: '已下线该设备',
  });
});

/**
 * POST /auth/logout-all - 一键下线当前账号全部登录设备（CORE-04 单批原子递增 token_version + 吊销全渠道凭证）
 */
app.post('/auth/logout-all', async (c) => {
  const salesperson = c.get('salesperson');
  const { env } = c;
  const nowMs = Date.now();
  const isSchemaMissing = (err) => /no such (table|column)/i.test(String(err?.message || ''));

  let revokedAtomically = false;
  if (env?.DB && typeof env.DB.prepare === 'function' && typeof env.DB.batch === 'function') {
    try {
      const statements = buildRevokeAllUserCredentialsStatements(env.DB, {
        userId: salesperson?.isUnifiedUser && salesperson.userId ? salesperson.userId : null,
        salespersonId: salesperson.id,
        reason:
          salesperson?.isUnifiedUser && salesperson.userId ? 'sales_logout_all' : 'logout_all',
        nowMs,
      });
      await executeAtomicBatch(env.DB, statements);
      revokedAtomically = true;
    } catch (err) {
      if (!isSchemaMissing(err)) {
        throw err;
      }
    }
  }

  if (!revokedAtomically) {
    const salespersonRepo = new SalespersonRepository(env.DB, {
      passwordPepper: env.PASSWORD_PEPPER || env.JWT_SECRET,
      legacyPasswordPepper: env.JWT_SECRET,
    });
    const sessionRepo = new SalesSessionRepository(env.DB);
    const fallbackOps = [
      salespersonRepo.bumpTokenVersion(salesperson.id),
      sessionRepo.revokeAllForSalesperson(salesperson.id, 'logout_all', nowMs),
    ];
    if (
      salesperson?.isUnifiedUser &&
      salesperson.userId &&
      env?.DB &&
      typeof env.DB.prepare === 'function'
    ) {
      const userSessionRepo = new UserSessionRepository(env.DB);
      fallbackOps.push(
        env.DB.prepare(
          'UPDATE users SET token_version = COALESCE(token_version, 1) + 1, updated_at = ? WHERE id = ?'
        )
          .bind(nowMs, salesperson.userId)
          .run(),
        userSessionRepo
          .buildRevokeAllForUserStatement(salesperson.userId, 'sales_logout_all', nowMs)
          .run()
      );
    }
    await Promise.all(fallbackOps);
  }

  clearUnifiedAndSalesCookies(c);

  scheduleAuditEvent(c, {
    domain: 'sales-auth',
    action: 'sales.auth.logout_all',
    result: 'success',
    severity: 'high',
    targetType: 'salesperson',
    targetId: salesperson.id,
    target_label: salesperson.name,
    summary: `${salesperson.name} logged out all sales sessions`,
    ...buildSalesAuditActor(c, salesperson),
  });

  return c.json({ success: true, message: '已下线全部设备' });
});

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
  const isSchemaMissing = (err) => /no such (table|column)/i.test(String(err?.message || ''));
  if (env?.DB && typeof env.DB.prepare === 'function') {
    // 1. 统一查重：严禁绑定已被其他 users 账号或其他销售员占用的微信 OpenID
    try {
      const existingUser = await env.DB.prepare(
        'SELECT id FROM users WHERE wechat_openid = ? AND (? IS NULL OR id != ?) LIMIT 1'
      )
        .bind(openid, salesperson?.userId || null, salesperson?.userId || null)
        .first();
      if (existingUser) {
        throw new ConflictError('该微信已绑定其他成员账号');
      }
    } catch (err) {
      if (err instanceof ConflictError) throw err;
      if (!isSchemaMissing(err)) throw err;
    }

    try {
      const existingSalesperson = await env.DB.prepare(
        'SELECT id FROM salespersons WHERE wechat_openid = ? AND id != ? LIMIT 1'
      )
        .bind(openid, salesperson.id)
        .first();
      if (existingSalesperson) {
        throw new ConflictError('该微信已绑定其他销售账号');
      }
    } catch (err) {
      if (err instanceof ConflictError) throw err;
      if (!isSchemaMissing(err)) throw err;
    }

    // 2. 同步写入 users.wechat_openid（唯一冲突返回 409，不静默吞错）
    if (salesperson?.userId) {
      try {
        await env.DB.prepare('UPDATE users SET wechat_openid = ?, updated_at = ? WHERE id = ?')
          .bind(openid, Date.now(), salesperson.userId)
          .run();
      } catch (err) {
        if (isUniqueConstraintError(err)) {
          throw new ConflictError('该微信已绑定其他成员账号');
        }
        if (!isSchemaMissing(err)) throw err;
      }
    }
  }
  try {
    await repo.updateWechatOpenid(salesperson.id, openid);
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      throw new ConflictError('该微信已绑定其他销售账号');
    }
    throw err;
  }
  scheduleAuditEvent(c, {
    domain: 'sales-profile',
    action: 'sales.profile.bind_wechat',
    result: 'success',
    severity: 'high',
    targetType: 'salesperson',
    targetId: salesperson.id,
    target_label: salesperson.name,
    summary: `${salesperson.name} bound WeChat`,
    ...buildSalesAuditActor(c, salesperson),
  });

  return c.json({ success: true, message: '绑定成功' });
});

/**
 * GET /stats - 获取个人业绩统计（增量补返 pendingOrders 对齐 Web/小程序待审核角标真源）
 */
app.get('/stats', withCache(20), async (c) => {
  const salesperson = c.get('salesperson');
  const { env } = c;

  const { OrderStatsRepository } = await import('../../../../repositories/OrderStatsRepository.js');
  const { getChinaDayStart, getChinaDateStr } = await import('../../../../api/utils/date.js');

  const statsRepo = new OrderStatsRepository(env.DB);
  const todayStart = getChinaDayStart();
  const monthStart = todayStart - 29 * 24 * 60 * 60 * 1000;

  const [stats, pulse] = await Promise.all([
    statsRepo.getSalesFullStats(salesperson.id, monthStart),
    typeof statsRepo.getSalesOrderPulse === 'function'
      ? statsRepo.getSalesOrderPulse(salesperson.id).catch(() => null)
      : Promise.resolve(null),
  ]);

  const trendMap = new Map();
  stats.trend.forEach((row) => {
    trendMap.set(row.date, row.count);
  });

  const monthlyTrend = [];
  for (let i = 29; i >= 0; i--) {
    const dateStr = getChinaDateStr(todayStart - i * 24 * 60 * 60 * 1000);
    monthlyTrend.push({ date: dateStr, count: trendMap.get(dateStr) || 0 });
  }

  const fallbackPendingRow =
    !pulse && env?.DB && typeof env.DB.prepare === 'function'
      ? await env.DB.prepare(
          "SELECT COUNT(*) AS count FROM orders WHERE archived_at IS NULL AND salesperson_id = ? AND status = 'pending'"
        )
          .bind(salesperson.id)
          .first()
          .catch(() => null)
      : null;

  const statusBreakdown = pulse?.statusBreakdown || {
    pending: fallbackPendingRow?.count ?? stats.pending ?? 0,
    inProgress: 0,
    arrived: 0,
    completed: Number(stats.completed || 0),
    rejected: 0,
  };
  const pendingOrders =
    statusBreakdown.pending !== undefined && statusBreakdown.pending !== null
      ? Number(statusBreakdown.pending) || 0
      : Number(stats.pending || 0);

  return c.json({
    success: true,
    data: {
      totalOrders: stats.total,
      completedOrders: stats.completed,
      pendingOrders,
      monthOrders: stats.month,
      monthlyTrend,
      statusBreakdown: {
        pending: Number(statusBreakdown.pending || 0),
        inProgress: Number(statusBreakdown.inProgress || 0),
        arrived: Number(statusBreakdown.arrived || 0),
        completed: Number(statusBreakdown.completed || 0),
        rejected: Number(statusBreakdown.rejected || 0),
      },
      latestActionableOrder: pulse?.latestActionableOrder || null,
    },
  });
});

export default app;
