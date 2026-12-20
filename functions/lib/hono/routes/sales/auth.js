import { Hono } from 'hono';
import { setCookie, getCookie } from 'hono/cookie';
import { zValidator } from '@hono/zod-validator';
import { SalesLoginSchema, WechatLoginSchema } from '../../schemas/sales.js';
import { MSG, ADMIN_AUTH_COOKIE, extractRequestToken, verifyJWT } from '../../../../_shared/utils.js';
import { SalespersonRepository } from '../../../../repositories/SalespersonRepository.js';
import {
  SalesSessionRepository,
  hashSalesRefreshToken,
} from '../../../../repositories/SalesSessionRepository.js';
import {
  UserSessionRepository,
  hashUserRefreshToken,
} from '../../../../repositories/UserSessionRepository.js';
import {
  AuthSessionService,
  UNIFIED_ACCESS_COOKIE,
  UNIFIED_REFRESH_COOKIE,
  UNIFIED_ACCESS_MAX_AGE,
  UNIFIED_REFRESH_MAX_AGE,
} from '../../../../services/AuthSessionService.js';
import { evaluateActionPermission } from '../../../../lib/authz/index.js';
import { getWeChatOpenid } from '../../../../services/WeChatService.js';
import { maskPartialValue } from '../../../../api/utils/sanitize.js';
import { loginRateLimitMiddleware } from '../../middleware/rateLimit.js';
import {
  ensureSalespersonAnchorForUnifiedUser,
  salesOriginGuardMiddleware,
} from '../../middleware/sales-auth.js';
import { ForbiddenError, UnauthorizedError } from '../../errors.js';
import {
  SALES_REFRESH_COOKIE,
  checkAndRespondLockout,
  handleLoginFailure,
  clearFailures,
  issueSalesSession,
  rotateSalesSession,
  clearSalesSessionCookies,
  verifySalesTurnstileIfRequired,
  getClientIp,
  getUserAgent,
} from '../../_shared/auth-helpers.js';
import { scheduleAuditEvent, setAuditFailureRecorded } from '../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../_shared/audit-route-contract.js';
import { runBestEffortSideEffect } from '../../_shared/route-helpers.js';
import {
  buildSalesAuditActor,
  isTrustedCookieMutationRequest,
} from './_shared/audit-actor.js';

const app = new Hono();

function createSalespersonRepository(env) {
  return new SalespersonRepository(env.DB, {
    passwordPepper: env.PASSWORD_PEPPER || env.JWT_SECRET,
    legacyPasswordPepper: env.JWT_SECRET,
  });
}

function scheduleSessionPrune(c) {
  const promise = new SalesSessionRepository(c.env.DB).pruneExpired().catch(() => {});
  try {
    c.executionCtx?.waitUntil(promise);
  } catch {
    // 非 Workers 运行时或测试环境无 executionCtx 时忽略
  }
}

export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'POST',
    path: '/auth/login',
    domain: 'sales-auth',
    action: 'sales.auth.login',
    severity: 'high',
    targetType: 'salesperson',
  },
  {
    method: 'POST',
    path: '/login',
    domain: 'sales-auth',
    action: 'sales.auth.login',
    severity: 'high',
    targetType: 'salesperson',
  },
  {
    method: 'POST',
    path: '/auth/refresh',
    domain: 'sales-auth',
    action: 'sales.auth.refresh',
    severity: 'normal',
    targetType: 'sales_session',
  },
  {
    method: 'POST',
    path: '/auth/logout',
    domain: 'sales-auth',
    action: 'sales.auth.logout',
    severity: 'normal',
    targetType: 'sales_session',
  },
  {
    method: 'POST',
    path: '/wechat-login',
    domain: 'sales-auth',
    action: 'sales.auth.wechat_login',
    severity: 'high',
    targetType: 'salesperson',
  },
]);

function isUnifiedSchemaMissingError(err) {
  const msg = String(err?.message || '');
  return /no such (table|column)/i.test(msg);
}

function isHttpsRequest(c) {
  return String(c.req.url || '').startsWith('https://');
}

function clearUnifiedCookies(c) {
  const secure = isHttpsRequest(c);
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

function setUnifiedSessionCookies(c, issuedUnified) {
  const secure = isHttpsRequest(c);
  // 签发统一会话时同步清理历史独立销售端与旧版管理端 Cookie，防止 15 分钟刷新切回旧账号
  clearSalesSessionCookies(c);
  setCookie(c, ADMIN_AUTH_COOKIE, '', {
    path: '/',
    httpOnly: true,
    secure,
    sameSite: 'Strict',
    maxAge: 0,
  });
  setCookie(c, UNIFIED_ACCESS_COOKIE, issuedUnified.accessToken, {
    path: '/',
    httpOnly: true,
    secure,
    sameSite: 'Strict',
    maxAge: UNIFIED_ACCESS_MAX_AGE,
  });
  setCookie(c, UNIFIED_REFRESH_COOKIE, issuedUnified.refreshToken, {
    path: '/api/v1/auth',
    httpOnly: true,
    secure,
    sameSite: 'Strict',
    maxAge: UNIFIED_REFRESH_MAX_AGE,
  });
}

/**
 * 销售端账号密码登录处理器（无 URL Token、双 HttpOnly Cookie、防枚举、防重名误登）
 */
const handlePasswordLogin = async (c) => {
  const { username, password, turnstileToken } = c.req.valid('json');
  const { env } = c;
  const normalizedIdentifier = username.trim();

  // 1. 失败锁定检查
  const lockoutRes = await checkAndRespondLockout(c, normalizedIdentifier);
  if (lockoutRes) return lockoutRes;

  // 2. Turnstile 人机校验（配置时强制校验，生产缺密钥 fail-closed）
  const turnstileRes = await verifySalesTurnstileIfRequired(c, turnstileToken);
  if (turnstileRes) return turnstileRes;

  // 3. 优先尝试统一身份认证（支持 /admin/members 创建的统一销售账号、多门店与用户名登录）
  if (env?.DB && typeof env.DB.prepare === 'function') {
    const authService = new AuthSessionService(env);
    let unifiedAccountExists = false;
    try {
      const unifiedUser = await authService.authenticateByPassword(normalizedIdentifier, password);
      if (unifiedUser) {
        const canSales = await evaluateActionPermission({
          user: unifiedUser,
          permission: 'portal:sales',
        });
        if (!canSales) {
          scheduleAuditEvent(c, {
            domain: 'sales-auth',
            action: 'sales.auth.login',
            result: 'denied',
            severity: 'high',
            targetType: 'salesperson',
            targetId: unifiedUser.id,
            target_label: unifiedUser.name,
            summary: `${unifiedUser.name} denied sales portal login`,
            metadata: { reason: 'forbidden_portal_sales' },
            ...buildSalesAuditActor(c, {
              id: unifiedUser.id,
              userId: unifiedUser.id,
              name: unifiedUser.name,
              isUnifiedUser: true,
            }),
          });
          setAuditFailureRecorded(c);
          return c.json({ success: false, error: MSG.AUTH.FORBIDDEN }, 403);
        }
        await clearFailures(c, normalizedIdentifier);
        const anchor = await ensureSalespersonAnchorForUnifiedUser(env.DB, unifiedUser);
        const issuedUnified = await authService.issueSession(unifiedUser, {
          clientSurface: 'sales_web',
          userAgent: getUserAgent(c),
          ipAddress: getClientIp(c),
        });
        setUnifiedSessionCookies(c, issuedUnified);
        await runBestEffortSideEffect('sales-auth.recordUnifiedLogin', () =>
          authService.recordLoginBestEffort(unifiedUser.id, getClientIp(c), getUserAgent(c))
        );
        scheduleAuditEvent(c, {
          domain: 'sales-auth',
          action: 'sales.auth.login',
          result: 'success',
          severity: 'high',
          targetType: 'salesperson',
          targetId: anchor.id,
          target_label: unifiedUser.name,
          summary: `${unifiedUser.name} logged in (unified)`,
          metadata: {
            loginType: 'password_unified',
            userId: unifiedUser.id,
            sessionId: issuedUnified.session.id,
          },
          ...buildSalesAuditActor(c, {
            id: anchor.id,
            userId: unifiedUser.id,
            name: unifiedUser.name,
            isUnifiedUser: true,
          }),
        });
        return c.json({
          success: true,
          data: {
            id: anchor.id,
            name: unifiedUser.name,
            store: anchor.store || unifiedUser.store || null,
            storeId: anchor.storeId || unifiedUser.primaryStoreId || null,
            phone: anchor.phone || unifiedUser.phone || null,
            canAccessAdmin: Boolean(unifiedUser.capabilities?.canAccessAdmin ?? unifiedUser.canAccessAdmin),
            mustChangePassword: Boolean(unifiedUser.mustChangePassword),
            salesStores: unifiedUser.salesStores || [],
            sessionId: issuedUnified.session.id,
            expiresIn: issuedUnified.expiresIn,
          },
        });
      }
      unifiedAccountExists = await authService.hasUnifiedUserForIdentifier(normalizedIdentifier);
    } catch (err) {
      if (err instanceof UnauthorizedError || err?.statusCode === 401) {
        unifiedAccountExists = await authService.hasUnifiedUserForIdentifier(normalizedIdentifier);
      } else if (err instanceof ForbiddenError || err?.statusCode === 403) {
        const maskedTarget = maskPartialValue(normalizedIdentifier);
        scheduleAuditEvent(c, {
          domain: 'sales-auth',
          action: 'sales.auth.login',
          result: 'denied',
          severity: 'high',
          targetType: 'salesperson',
          targetId: maskedTarget,
          target_label: maskedTarget,
          summary: `Disabled unified account login attempt for ${maskedTarget}`,
          metadata: { reason: 'account_disabled' },
        });
        setAuditFailureRecorded(c);
        return c.json({ success: false, error: err.message || MSG.SALESPERSON.DISABLED }, 403);
      } else if (!isUnifiedSchemaMissingError(err)) {
        throw err;
      }
      // 仅在缺少统一用户表（旧 mock 测试库）或账号未归属统一 users 表时回退至传统 SalespersonRepository 路径
    }
    if (unifiedAccountExists) {
      // 账号已归属统一 users 表但口令不匹配，严禁回退旧 salespersons 表以免命中历史残留口令哈希
      return handleLoginFailure(c, normalizedIdentifier);
    }
  }

  // 4. 回退精确查找历史独立销售人员（优先手机号，重名拒绝模糊命中）
  const repo = createSalespersonRepository(env);
  const { salesperson, ambiguous } = await repo.findByLoginIdentifier(normalizedIdentifier);

  if (ambiguous) {
    return c.json(
      {
        success: false,
        error: '检测到同名账号，请使用绑定的手机号登录',
      },
      400
    );
  }

  if (!salesperson) {
    return handleLoginFailure(c, normalizedIdentifier);
  }

  // 已迁入统一 users 表的销售员严禁经旧 salespersons.password_hash 登录（防止按显示名命中历史残留旧密码）
  if (env?.DB && typeof env.DB.prepare === 'function') {
    let linkRow = null;
    try {
      linkRow = await env.DB.prepare('SELECT user_id FROM salespersons WHERE id = ? LIMIT 1')
        .bind(salesperson.id)
        .first();
    } catch (err) {
      if (!isUnifiedSchemaMissingError(err)) throw err;
    }
    if (linkRow?.user_id) {
      return handleLoginFailure(c, normalizedIdentifier);
    }
  }

  const passwordMatches = await repo.verifyAndMigratePassword(
    salesperson.id,
    password,
    salesperson.password_hash
  );

  if (!passwordMatches) {
    return handleLoginFailure(c, normalizedIdentifier);
  }

  await clearFailures(c, normalizedIdentifier);

  // 4. 签发 15 分钟 Access JWT + 14 天可轮换 Refresh Session（纯 HttpOnly Cookie）
  const issued = await issueSalesSession(c, salesperson);

  const ip = getClientIp(c);
  const userAgent = getUserAgent(c);
  await runBestEffortSideEffect('sales-auth.recordLogin', () =>
    repo.recordLogin(salesperson.id, ip, userAgent)
  );
  scheduleSessionPrune(c);

  scheduleAuditEvent(c, {
    domain: 'sales-auth',
    action: 'sales.auth.login',
    result: 'success',
    severity: 'high',
    targetType: 'salesperson',
    targetId: salesperson.id,
    target_label: salesperson.name,
    summary: `${salesperson.name} logged in`,
    metadata: {
      loginType: 'password',
      sessionId: issued.session.id,
      deviceLabel: issued.session.deviceLabel,
    },
    ...buildSalesAuditActor(c, salesperson),
  });

  // Web 响应体不再明文回传 JWT 或静态 accessToken，杜绝 XSS 窃取面
  return c.json({
    success: true,
    data: {
      id: salesperson.id,
      name: salesperson.name,
      store: salesperson.store,
      phone: salesperson.phone,
      sessionId: issued.session.id,
      expiresIn: issued.expiresIn,
    },
  });
};

app.post('/auth/login', loginRateLimitMiddleware, zValidator('json', SalesLoginSchema), handlePasswordLogin);
app.post('/login', loginRateLimitMiddleware, zValidator('json', SalesLoginSchema), handlePasswordLogin);

function readExplicitBearerHeaderToken(request) {
  const authHeader = String(request?.headers?.get?.('Authorization') || '').trim();
  if (!authHeader.startsWith('Bearer ')) return null;
  const raw = authHeader
    .slice(7)
    .trim()
    .replace(/^"(.*)"$/, '$1')
    .trim();
  return raw || null;
}

/**
 * POST /auth/refresh - 轮换 Refresh Token 并签发新短效 Access Cookie（含盗用重放家族熔断）
 */
app.post('/auth/refresh', salesOriginGuardMiddleware, async (c) => {
  // 严格防御伪造 Authorization / X-API-Key 绕过前置 CSRF 后消费浏览器 sales_refresh Cookie
  if (!isTrustedCookieMutationRequest(c)) {
    return c.json({ success: false, error: MSG.AUTH.FORBIDDEN }, 403);
  }

  const rawRefreshToken = extractRequestToken(c.req.raw, {
    cookieName: SALES_REFRESH_COOKIE,
    includeBearer: false,
  });

  if (!rawRefreshToken) {
    clearSalesSessionCookies(c);
    return c.json({ success: false, error: MSG.AUTH.EXPIRED }, 401);
  }

  const rotated = await rotateSalesSession(c, rawRefreshToken);
  if (!rotated.ok) {
    // 5 秒同源并发刷新宽限窗命中：不熔断家族、不清理浏览器 Cookie，返回 409 供客户端退避重试
    if (rotated.reason === 'concurrent_refresh') {
      return c.json(
        {
          success: false,
          code: 'CONCURRENT_REFRESH',
          retryable: true,
          error: '会话正在并发刷新，请稍后重试',
        },
        409
      );
    }

    const isReuse = rotated.reason === 'reuse_detected';
    scheduleAuditEvent(c, {
      domain: 'sales-auth',
      action: isReuse ? 'sales.auth.refresh_reuse_detected' : 'sales.auth.refresh',
      result: 'denied',
      severity: isReuse ? 'critical' : 'normal',
      targetType: 'sales_session',
      targetId: rotated.sessionId || rotated.salespersonId || 'unknown',
      target_label: rotated.familyId || rotated.salespersonId || 'refresh',
      summary: isReuse
        ? `Detected refresh token reuse; revoked session family ${rotated.familyId}`
        : `Rejected sales refresh (${rotated.reason})`,
      metadata: {
        reason: rotated.reason,
        familyId: rotated.familyId || null,
        salespersonId: rotated.salespersonId || null,
      },
      ...(rotated.salespersonId
        ? buildSalesAuditActor(c, { id: rotated.salespersonId, name: rotated.salespersonId })
        : {}),
    });
    setAuditFailureRecorded(c);
    return c.json({ success: false, error: MSG.AUTH.EXPIRED }, 401);
  }

  // 已迁入统一 users 表的销售员严禁继续续签历史独立 sales_sessions（防止绕过统一账户停用/改密/强制改密）
  if (c.env?.DB && typeof c.env.DB.prepare === 'function' && rotated.salesperson?.id) {
    let linkRow = null;
    try {
      linkRow = await c.env.DB.prepare('SELECT user_id FROM salespersons WHERE id = ? LIMIT 1')
        .bind(rotated.salesperson.id)
        .first();
    } catch (err) {
      if (!isUnifiedSchemaMissingError(err)) throw err;
    }
    if (linkRow?.user_id) {
      try {
        await new SalesSessionRepository(c.env.DB).revokeFamily(
          rotated.session.familyId,
          'migrated_to_unified'
        );
      } catch {
        // best-effort 清理旧会话家族
      }
      clearSalesSessionCookies(c);
      scheduleAuditEvent(c, {
        domain: 'sales-auth',
        action: 'sales.auth.refresh',
        result: 'denied',
        severity: 'normal',
        targetType: 'sales_session',
        targetId: rotated.session.id,
        target_label: rotated.salesperson.name,
        summary: `Rejected legacy sales refresh for migrated unified user ${linkRow.user_id}`,
        metadata: {
          reason: 'migrated_to_unified',
          salespersonId: rotated.salesperson.id,
          userId: linkRow.user_id,
        },
        ...buildSalesAuditActor(c, rotated.salesperson),
      });
      setAuditFailureRecorded(c);
      return c.json({ success: false, error: MSG.AUTH.EXPIRED }, 401);
    }
  }

  scheduleAuditEvent(c, {
    domain: 'sales-auth',
    action: 'sales.auth.refresh',
    result: 'success',
    severity: 'normal',
    targetType: 'sales_session',
    targetId: rotated.session.id,
    target_label: rotated.salesperson.name,
    summary: `${rotated.salesperson.name} rotated sales session`,
    metadata: {
      salespersonId: rotated.salesperson.id,
      familyId: rotated.session.familyId,
    },
    ...buildSalesAuditActor(c, rotated.salesperson),
  });

  return c.json({
    success: true,
    data: {
      ...rotated.salesperson,
      sessionId: rotated.session.id,
      expiresIn: rotated.expiresIn,
    },
  });
});

/**
 * POST /auth/logout - 退出当前设备会话并清理全部认证 Cookie
 */
app.post('/auth/logout', salesOriginGuardMiddleware, async (c) => {
  const { env } = c;
  const sessionRepo = new SalesSessionRepository(env.DB);
  let targetSalespersonId = null;
  let targetSessionId = null;
  let targetLabel = 'salesperson';
  let targetIsUnified = false;

  const canUseCookies = isTrustedCookieMutationRequest(c);
  const explicitBearer = readExplicitBearerHeaderToken(c.req.raw);

  // 1. 若携带显式 Bearer Token（如小程序 unified JWT 或独立 salesperson JWT），优先精准吊销该令牌所属会话
  if (explicitBearer && env?.JWT_SECRET) {
    try {
      const bPayload = await verifyJWT(explicitBearer, env, { ignoreExpiration: true });
      if (bPayload?.type === 'salesperson' && bPayload.sid && bPayload.id) {
        targetSalespersonId = bPayload.id;
        targetSessionId = bPayload.sid;
        targetLabel = bPayload.name || bPayload.id;
        await sessionRepo.revokeById(bPayload.sid, bPayload.id, 'logout');
      } else if (
        (bPayload?.type === 'user' || bPayload?.type === 'admin') &&
        bPayload.sid &&
        (bPayload.id || bPayload.sub) &&
        env?.DB &&
        typeof env.DB.prepare === 'function'
      ) {
        const uId = bPayload.id || bPayload.sub;
        await new UserSessionRepository(env.DB).revokeById(bPayload.sid, uId, 'sales_logout');
        targetSalespersonId = uId;
        targetSessionId = bPayload.sid;
        targetLabel = bPayload.name || uId;
        targetIsUnified = true;
      }
    } catch {
      // Bearer 无效时仅在可信同源请求下才允许回退处理 Cookie
    }
  }

  // 若请求属于不可信跨站来源（借助伪造 Authorization / X-API-Key 绕过前置 CSRF），
  // 且未提供有效 Bearer 会话，严禁消费或清除受害者浏览器 Cookie
  if (!canUseCookies && !targetSessionId) {
    return c.json({ success: false, error: MSG.AUTH.FORBIDDEN }, 403);
  }

  if (canUseCookies) {
    // 2. 同源请求：解析 sales_token / sales_refresh Cookie 吊销独立销售会话
    if (!targetSessionId) {
      const cookieAccessJwt = extractRequestToken(c.req.raw, {
        cookieName: 'sales_token',
        preferBearer: false,
        includeBearer: false,
      });
      if (cookieAccessJwt && env?.JWT_SECRET) {
        try {
          const payload = await verifyJWT(cookieAccessJwt, env, { ignoreExpiration: true });
          if (payload?.type === 'salesperson' && payload.sid && payload.id) {
            targetSalespersonId = payload.id;
            targetSessionId = payload.sid;
            targetLabel = payload.name || payload.id;
            await sessionRepo.revokeById(payload.sid, payload.id, 'logout');
          }
        } catch {
          // 签名非法时回退使用 Refresh Cookie 吊销
        }
      }
    }

    if (!targetSessionId) {
      const rawRefreshToken = extractRequestToken(c.req.raw, {
        cookieName: SALES_REFRESH_COOKIE,
        includeBearer: false,
      });
      if (rawRefreshToken) {
        try {
          const hash = await hashSalesRefreshToken(
            rawRefreshToken,
            env?.PASSWORD_PEPPER || env?.JWT_SECRET || ''
          );
          const session = await sessionRepo.findByRefreshHash(hash);
          if (session) {
            targetSalespersonId = session.salesperson_id;
            targetSessionId = session.id;
            targetLabel = session.salesperson_id;
            await sessionRepo.revokeById(session.id, session.salesperson_id, 'logout');
          }
        } catch {
          // 清理 Cookie 始终放行
        }
      }
    }

    // 3. 同步吊销统一身份会话（kk_access / kk_refresh）并清理全部 Cookie，防止退出后刷新复活
    if (env?.DB && typeof env.DB.prepare === 'function') {
      const unifiedAccess = getCookie(c, UNIFIED_ACCESS_COOKIE);
      const unifiedRefresh = getCookie(c, UNIFIED_REFRESH_COOKIE);
      let revokedUnified = false;
      if (unifiedAccess && env?.JWT_SECRET) {
        try {
          const uPayload = await verifyJWT(unifiedAccess, env, { ignoreExpiration: true });
          if (uPayload?.sid && (uPayload.id || uPayload.sub)) {
            await new UserSessionRepository(env.DB).revokeById(
              uPayload.sid,
              uPayload.id || uPayload.sub,
              'sales_logout'
            );
            revokedUnified = true;
            targetSalespersonId = targetSalespersonId || uPayload.id || uPayload.sub;
            targetSessionId = targetSessionId || uPayload.sid;
            targetLabel = targetLabel === 'salesperson' ? uPayload.name || uPayload.id : targetLabel;
            targetIsUnified = true;
          }
        } catch {
          // 签名非法时回退使用 kk_refresh 吊销
        }
      }
      if (!revokedUnified && unifiedRefresh) {
        try {
          const pepper = env?.PASSWORD_PEPPER || env?.JWT_SECRET || '';
          const uHash = await hashUserRefreshToken(unifiedRefresh, pepper);
          const uRepo = new UserSessionRepository(env.DB);
          const uSession = await uRepo.findByRefreshHash(uHash);
          if (uSession) {
            await uRepo.revokeById(uSession.id, uSession.user_id, 'sales_logout');
            targetSalespersonId = targetSalespersonId || uSession.user_id;
            targetSessionId = targetSessionId || uSession.id;
            targetIsUnified = true;
          }
        } catch {
          // 清理 Cookie 始终放行
        }
      }
    }

    clearSalesSessionCookies(c);
    clearUnifiedCookies(c);
  }

  if (targetSessionId || targetSalespersonId) {
    scheduleAuditEvent(c, {
      domain: 'sales-auth',
      action: 'sales.auth.logout',
      result: 'success',
      severity: 'normal',
      targetType: 'sales_session',
      targetId: targetSessionId || targetSalespersonId,
      target_label: targetLabel,
      summary: `${targetLabel} logged out sales session`,
      metadata: { salespersonId: targetSalespersonId, sessionId: targetSessionId },
      ...(targetSalespersonId
        ? buildSalesAuditActor(c, {
            id: targetSalespersonId,
            userId: targetIsUnified ? targetSalespersonId : undefined,
            name: targetLabel,
            isUnifiedUser: targetIsUnified,
          })
        : {}),
    });
  }

  return c.json({ success: true, message: '已安全退出登录' });
});

/**
 * POST /wechat-login - 微信一键登录（同样签发有状态双令牌会话）
 */
app.post(
  '/wechat-login',
  loginRateLimitMiddleware,
  zValidator('json', WechatLoginSchema),
  async (c) => {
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

    // 优先尝试统一身份微信登录（同步 users.wechat_openid 与统一双令牌会话）
    if (env?.DB && typeof env.DB.prepare === 'function') {
      try {
        const authService = new AuthSessionService(env);
        const unifiedUser = await authService.authenticateByWechatOpenid(openid);
        if (unifiedUser) {
          const canSales = await evaluateActionPermission({
            user: unifiedUser,
            permission: 'portal:sales',
          });
          if (!canSales) {
            throw new ForbiddenError(MSG.AUTH.FORBIDDEN);
          }
          const anchor = await ensureSalespersonAnchorForUnifiedUser(env.DB, unifiedUser);
          const issuedUnified = await authService.issueSession(unifiedUser, {
            clientSurface: 'sales_wechat',
            userAgent: getUserAgent(c),
            ipAddress: getClientIp(c),
          });
          setUnifiedSessionCookies(c, issuedUnified);
          await runBestEffortSideEffect('sales-auth.wechatUnifiedRecordLogin', () =>
            authService.recordLoginBestEffort(unifiedUser.id, getClientIp(c), getUserAgent(c))
          );
          scheduleAuditEvent(c, {
            domain: 'sales-auth',
            action: 'sales.auth.wechat_login',
            result: 'success',
            severity: 'high',
            targetType: 'salesperson',
            targetId: anchor.id,
            target_label: unifiedUser.name,
            summary: `${unifiedUser.name} logged in with WeChat (unified)`,
            metadata: {
              sessionId: issuedUnified.session.id,
              userId: unifiedUser.id,
              loginType: 'wechat_unified',
            },
            ...buildSalesAuditActor(c, {
              id: anchor.id,
              userId: unifiedUser.id,
              name: unifiedUser.name,
              isUnifiedUser: true,
            }),
          });
          return c.json({
            success: true,
            data: {
              token: issuedUnified.accessToken,
              user: {
                id: anchor.id,
                name: unifiedUser.name,
                store: anchor.store || unifiedUser.store || null,
                storeId: anchor.storeId || unifiedUser.primaryStoreId || null,
                phone: anchor.phone || unifiedUser.phone || null,
                canAccessAdmin: Boolean(unifiedUser.capabilities?.canAccessAdmin ?? unifiedUser.canAccessAdmin),
                mustChangePassword: Boolean(unifiedUser.mustChangePassword),
                salesStores: unifiedUser.salesStores || [],
              },
              sessionId: issuedUnified.session.id,
              expiresIn: issuedUnified.expiresIn,
            },
          });
        }
      } catch (err) {
        if (err instanceof ForbiddenError || err?.statusCode === 403) {
          throw err;
        }
        if (!isUnifiedSchemaMissingError(err)) {
          throw err;
        }
      }
    }

    const repo = createSalespersonRepository(env);
    const salesperson = await repo.findByWechatOpenid(openid);

    if (!salesperson) {
      return c.json({ success: true, data: { needBind: true, openid } });
    }

    // 若该销售员已迁入统一 users 表，仅允许经 users.wechat_openid 认证，阻断旧表残留 openid 越权登录
    if (env?.DB && typeof env.DB.prepare === 'function') {
      let linkRow = null;
      try {
        linkRow = await env.DB.prepare('SELECT user_id FROM salespersons WHERE id = ? LIMIT 1')
          .bind(salesperson.id)
          .first();
      } catch (err) {
        if (!isUnifiedSchemaMissingError(err)) throw err;
      }
      if (linkRow?.user_id) {
        return c.json({ success: true, data: { needBind: true, openid } });
      }
    }

    if (!salesperson.is_active) {
      throw new ForbiddenError(MSG.SALESPERSON.DISABLED);
    }

    const issued = await issueSalesSession(c, salesperson);
    const ip = getClientIp(c);
    const userAgent = getUserAgent(c);
    await runBestEffortSideEffect('sales-auth.wechatRecordLogin', () =>
      repo.recordLogin(salesperson.id, ip, userAgent)
    );
    scheduleSessionPrune(c);

    scheduleAuditEvent(c, {
      domain: 'sales-auth',
      action: 'sales.auth.wechat_login',
      result: 'success',
      severity: 'high',
      targetType: 'salesperson',
      targetId: salesperson.id,
      target_label: salesperson.name,
      summary: `${salesperson.name} logged in with WeChat`,
      metadata: { sessionId: issued.session.id },
      ...buildSalesAuditActor(c, salesperson),
    });

    return c.json({
      success: true,
      data: {
        token: issued.accessToken,
        user: {
          id: salesperson.id,
          name: salesperson.name,
          store: salesperson.store,
          phone: salesperson.phone,
        },
        sessionId: issued.session.id,
        expiresIn: issued.expiresIn,
      },
    });
  }
);

export default app;
