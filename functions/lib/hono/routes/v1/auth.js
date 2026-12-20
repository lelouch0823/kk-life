import { Hono } from 'hono';
import { setCookie, getCookie } from 'hono/cookie';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { LoginSchema, TokenSchema } from '../../schemas/user.js';
import { ChangeOwnPasswordSchema } from '../../schemas/member.js';
import {
  generateJWT,
  verifyJWT,
  extractAdminAuthToken,
  isAdminUserContext,
  ADMIN_AUTH_COOKIE,
  MSG,
} from '../../../../_shared/utils.js';
import { revokeAdminTokenJti, verifyAdminSessionState } from '../../../../api/utils/auth.js';
import { normalizeUserContext } from '../../_shared/auth-context.js';
import { deriveUserCapabilities } from '../../_shared/data-scope.js';
import {
  loginRateLimitMiddleware,
  refreshRateLimitMiddleware,
  resolveRequestIp,
} from '../../middleware/rateLimit.js';
import {
  checkAndRespondLockout,
  handleLoginFailure,
  clearFailures,
  authenticateAdminUser,
  deriveDeviceLabel,
  verifyTurnstileIfRequired,
} from '../../_shared/auth-helpers.js';
import { scheduleAuditEvent } from '../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../_shared/audit-route-contract.js';
import { runBestEffortSideEffect } from '../../_shared/route-helpers.js';
import { safeWaitUntil } from '../../../async/wait-until.js';
import { isUniqueConstraintError } from '../../../db/errors.js';
import {
  AuthSessionService,
  UNIFIED_ACCESS_COOKIE,
  UNIFIED_REFRESH_COOKIE,
  UNIFIED_ACCESS_MAX_AGE,
  UNIFIED_REFRESH_MAX_AGE,
} from '../../../../services/AuthSessionService.js';
import { revokeAllUserCredentials } from '../../../../services/CredentialRevocationService.js';
import { MemberService } from '../../../../services/MemberService.js';
import {
  UserSessionRepository,
  generateUserRefreshToken,
  hashUserRefreshToken,
} from '../../../../repositories/UserSessionRepository.js';
import { hashSalesRefreshToken } from '../../../../repositories/SalesSessionRepository.js';
import { getWeChatOpenid } from '../../../../services/WeChatService.js';
import { BadRequestError, ForbiddenError, UnauthorizedError } from '../../errors.js';

const app = new Hono();

const ADMIN_LOCKOUT_AUDIT_CONTEXT = Object.freeze({
  domain: 'v1-auth',
  actionPrefix: 'admin.auth',
  targetType: 'user',
});

const RefreshBodySchema = z
  .object({
    refreshToken: z.string().min(10).max(512).optional(),
    clientSurface: z.enum(['web', 'miniprogram', 'wechat']).optional(),
  })
  .optional();

const WechatCodeSchema = z.object({
  code: z.string().trim().min(1, '微信授权码不能为空').max(256),
  clientSurface: z.enum(['web', 'miniprogram', 'wechat']).optional(),
});

function isMiniProgramClient(c, bodyClientSurface) {
  const headerClientSurface = String(c.req.header('X-Client-Surface') || '')
    .trim()
    .toLowerCase();
  return headerClientSurface === 'miniprogram' || bodyClientSurface === 'miniprogram';
}

function getClientMeta(c) {
  const userAgent = c.req.header('User-Agent') || '';
  const ipAddress = resolveRequestIp(c.req);
  const clientSurface = /MicroMessenger/i.test(userAgent) ? 'wechat' : 'web';
  return {
    userAgent,
    ipAddress,
    clientSurface,
    deviceLabel: deriveDeviceLabel(userAgent),
  };
}

function hasUnifiedDbRuntime(env) {
  return Boolean(
    env?.DB &&
      typeof env.DB.prepare === 'function' &&
      typeof env.DB.batch === 'function' &&
      !(env.DB.storage instanceof Map)
  );
}

function setUnifiedSessionCookies(c, { accessToken, refreshToken }) {
  const isSecure = c.req.url.startsWith('https://');
  setCookie(c, UNIFIED_ACCESS_COOKIE, accessToken, {
    httpOnly: true,
    secure: isSecure,
    sameSite: 'Lax',
    maxAge: UNIFIED_ACCESS_MAX_AGE,
    path: '/',
  });
  if (refreshToken) {
    setCookie(c, UNIFIED_REFRESH_COOKIE, refreshToken, {
      httpOnly: true,
      secure: isSecure,
      sameSite: 'Strict',
      maxAge: UNIFIED_REFRESH_MAX_AGE,
      path: '/api/v1/auth',
    });
  }
  // 清理历史双端旧 Cookie，完成单会话统一收敛
  setCookie(c, ADMIN_AUTH_COOKIE, '', {
    httpOnly: true,
    secure: isSecure,
    sameSite: 'Lax',
    maxAge: 0,
    path: '/',
  });
  setCookie(c, 'sales_token', '', {
    httpOnly: true,
    secure: isSecure,
    sameSite: 'Lax',
    maxAge: 0,
    path: '/',
  });
  setCookie(c, 'sales_refresh', '', {
    httpOnly: true,
    secure: isSecure,
    sameSite: 'Strict',
    maxAge: 0,
    path: '/api/sales/auth',
  });
}

function clearAllAuthCookies(c) {
  const isSecure = c.req.url.startsWith('https://');
  setCookie(c, UNIFIED_ACCESS_COOKIE, '', {
    httpOnly: true,
    secure: isSecure,
    sameSite: 'Lax',
    maxAge: 0,
    path: '/',
  });
  setCookie(c, UNIFIED_REFRESH_COOKIE, '', {
    httpOnly: true,
    secure: isSecure,
    sameSite: 'Strict',
    maxAge: 0,
    path: '/api/v1/auth',
  });
  setCookie(c, ADMIN_AUTH_COOKIE, '', {
    httpOnly: true,
    secure: isSecure,
    sameSite: 'Lax',
    maxAge: 0,
    path: '/',
  });
  setCookie(c, 'sales_token', '', {
    httpOnly: true,
    secure: isSecure,
    sameSite: 'Lax',
    maxAge: 0,
    path: '/',
  });
  setCookie(c, 'sales_refresh', '', {
    httpOnly: true,
    secure: isSecure,
    sameSite: 'Strict',
    maxAge: 0,
    path: '/api/sales/auth',
  });
}

function scheduleSessionPrune(c) {
  if (!hasUnifiedDbRuntime(c.env)) return;
  safeWaitUntil(c, () => new UserSessionRepository(c.env.DB).pruneExpired(), 'session-prune');
}

export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'POST',
    path: '/login',
    domain: 'v1-auth',
    action: 'admin.auth.login',
    severity: 'high',
    targetType: 'user',
  },
  {
    method: 'POST',
    path: '/refresh',
    domain: 'v1-auth',
    action: 'auth.session.refresh',
    severity: 'normal',
    targetType: 'user_session',
  },
  {
    method: 'POST',
    path: '/token',
    domain: 'v1-auth',
    action: 'admin.auth.token',
    severity: 'high',
    targetType: 'user',
  },
  {
    method: 'POST',
    path: '/logout',
    domain: 'v1-auth',
    action: 'admin.auth.logout',
    severity: 'normal',
    targetType: 'user',
  },
  {
    method: 'POST',
    path: '/logout-all',
    domain: 'v1-auth',
    action: 'auth.logout_all',
    severity: 'high',
    targetType: 'user',
  },
  {
    method: 'POST',
    path: '/change-password',
    domain: 'v1-auth',
    action: 'auth.password.change',
    severity: 'high',
    targetType: 'user',
  },
  {
    method: 'DELETE',
    path: '/sessions/:sid',
    domain: 'v1-auth',
    action: 'auth.session.revoke',
    severity: 'normal',
    targetType: 'user_session',
  },
  {
    method: 'POST',
    path: '/wechat-login',
    domain: 'v1-auth',
    action: 'auth.wechat_login',
    severity: 'high',
    targetType: 'user',
  },
  {
    method: 'POST',
    path: '/bind-wechat',
    domain: 'v1-auth',
    action: 'auth.bind_wechat',
    severity: 'high',
    targetType: 'user',
  },
]);

function buildUnifiedAuthPayload(userProfile, { sessionId = null, expiresIn = UNIFIED_ACCESS_MAX_AGE } = {}) {
  return {
    user: {
      id: userProfile.id,
      username: userProfile.username || null,
      name: userProfile.name,
      email: userProfile.email || null,
      phone: userProfile.phone || null,
      primaryStoreId: userProfile.primaryStoreId || null,
      store: userProfile.store || null,
      role: userProfile.role,
      roles: userProfile.roles || (userProfile.role ? [userProfile.role] : []),
      assignments: userProfile.assignments || [],
      permissions: userProfile.permissions || [],
      type: userProfile.type || 'user',
      isOwner: Boolean(userProfile.isOwner),
      mustChangePassword: Boolean(userProfile.mustChangePassword),
    },
    capabilities: userProfile.capabilities,
    assignments: userProfile.assignments || [],
    managedStores: userProfile.managedStores || [],
    salesStores: userProfile.salesStores || [],
    defaultHome: userProfile.defaultHome || '/admin/dashboard',
    mustChangePassword: Boolean(userProfile.mustChangePassword),
    sessionId: sessionId || userProfile.sessionId || null,
    expiresIn,
  };
}

/**
 * POST /api/v1/auth/login - 全站统一登录（管理员/店长/销售/审计/观察者单一入口）
 */
app.post('/login', loginRateLimitMiddleware, zValidator('json', LoginSchema), async (c) => {
  const body = c.req.valid('json');
  const identifier = (body.identifier || body.username || '').trim();
  const { password, turnstileToken } = body;
  const { env } = c;

  // 1. 检查是否被锁定（管理端使用 v1-auth 域审计 + 标识脱敏）
  const lockoutRes = await checkAndRespondLockout(c, identifier, ADMIN_LOCKOUT_AUDIT_CONTEXT);
  if (lockoutRes) return lockoutRes;

  // 2. Turnstile 验证（远端受保护环境 production/preview 缺失服务端密钥时失败关闭）
  const turnstileRes = await verifyTurnstileIfRequired(c, turnstileToken);
  if (turnstileRes) return turnstileRes;

  // 3. 统一双令牌会话认证（具备完整 D1 运行时）
  if (hasUnifiedDbRuntime(env)) {
    const authService = new AuthSessionService(env);
    let userProfile = null;
    try {
      userProfile = await authService.authenticateByPassword(identifier, password);
    } catch (err) {
      if (err instanceof UnauthorizedError || err?.statusCode === 401) {
        return handleLoginFailure(c, identifier, MSG.AUTH.INVALID_CREDENTIALS, ADMIN_LOCKOUT_AUDIT_CONTEXT);
      }
      if (err instanceof ForbiddenError || err?.statusCode === 403) {
        return c.json({ success: false, error: err.message }, 403);
      }
      throw err;
    }

    if (!userProfile) {
      return handleLoginFailure(c, identifier, MSG.AUTH.INVALID_CREDENTIALS, ADMIN_LOCKOUT_AUDIT_CONTEXT);
    }

    await clearFailures(c, identifier);

    const isMiniProgram = isMiniProgramClient(c, body.clientSurface);
    const clientMeta = getClientMeta(c);
    const issued = await authService.issueSession(userProfile, {
      ...clientMeta,
      ...(isMiniProgram ? { clientSurface: 'miniprogram' } : {}),
    });

    await runBestEffortSideEffect('auth.recordLogin', () =>
      authService.recordLoginBestEffort(userProfile.id, clientMeta.ipAddress, clientMeta.deviceLabel)
    );
    scheduleSessionPrune(c);

    scheduleAuditEvent(c, {
      domain: 'v1-auth',
      action: 'admin.auth.login',
      result: 'success',
      severity: 'high',
      targetType: 'user',
      targetId: userProfile.id,
      target_label: userProfile.name,
      summary: `${userProfile.name} logged in via unified auth`,
      metadata: {
        roles: userProfile.roles,
        sessionId: issued.session.id,
        deviceLabel: clientMeta.deviceLabel,
      },
    });

    setUnifiedSessionCookies(c, {
      accessToken: issued.accessToken,
      refreshToken: issued.refreshToken,
    });

    return c.json({
      success: true,
      data: {
        ...buildUnifiedAuthPayload(issued.user, {
          sessionId: issued.session.id,
          expiresIn: issued.expiresIn,
        }),
        ...(isMiniProgram
          ? {
              accessToken: issued.accessToken,
              refreshToken: issued.refreshToken,
            }
          : {}),
      },
    });
  }

  // 4. 轻量无真实 DB 的单元测试回退路径（保持向后兼容）
  if (!env.BASIC_USER || !env.BASIC_PASS) {
    return c.json({ success: false, error: MSG.AUTH.UNCONFIGURED }, 503);
  }

  const authenticatedUser = await authenticateAdminUser(env, identifier, password);
  if (!authenticatedUser) {
    return handleLoginFailure(c, identifier, MSG.AUTH.INVALID_CREDENTIALS, ADMIN_LOCKOUT_AUDIT_CONTEXT);
  }

  await clearFailures(c, identifier);

  const user = authenticatedUser;
  const expiresIn = 7 * 24 * 60 * 60;
  const token = await generateJWT(user, env, expiresIn);
  scheduleAuditEvent(c, {
    domain: 'v1-auth',
    action: 'admin.auth.login',
    result: 'success',
    severity: 'high',
    targetType: 'user',
    targetId: user.id,
    target_label: user.name,
    summary: `${user.name} logged in`,
  });

  const isSecure = c.req.url.startsWith('https://');
  const cookie = `${ADMIN_AUTH_COOKIE}=${token}; HttpOnly; Path=/; Max-Age=${expiresIn}; SameSite=Lax${isSecure ? '; Secure' : ''}`;

  return c.json(
    {
      success: true,
      data: { user, expiresIn },
    },
    200,
    {
      'Set-Cookie': cookie,
    }
  );
});

/**
 * POST /api/v1/auth/refresh - 原子轮换双令牌会话（挂载独立限流 + 5 秒并发宽限窗 + 越界重放整家族熔断）
 */
app.post('/refresh', refreshRateLimitMiddleware, async (c) => {
  if (!hasUnifiedDbRuntime(c.env)) {
    throw new UnauthorizedError(MSG.AUTH.EXPIRED);
  }

  let bodyToken = null;
  let bodyClientSurface = undefined;
  try {
    const raw = await c.req.json();
    const parsed = RefreshBodySchema.safeParse(raw);
    if (parsed.success && parsed.data) {
      if (parsed.data.refreshToken) {
        bodyToken = parsed.data.refreshToken;
      }
      bodyClientSurface = parsed.data.clientSurface;
    }
  } catch {
    // 空 body 属于浏览器 Cookie 刷新常规路径
  }

  const isMiniProgram = isMiniProgramClient(c, bodyClientSurface);
  const cookieRefresh = getCookie(c, UNIFIED_REFRESH_COOKIE);
  const refreshToken = cookieRefresh || bodyToken;
  if (!refreshToken) {
    clearAllAuthCookies(c);
    return c.json({ success: false, error: MSG.AUTH.EXPIRED }, 401);
  }

  // 安全红线：仅当请求非浏览器 HttpOnly Cookie 认证（纯 body refreshToken）且声明为小程序时，才允许按小程序双令牌模式轮换并返回明文令牌
  const isMiniProgramBodyRefresh = Boolean(isMiniProgram && !cookieRefresh && bodyToken);

  const authService = new AuthSessionService(c.env);
  const clientMeta = getClientMeta(c);
  const result = await authService.rotateSession(refreshToken, {
    ...clientMeta,
    ...(isMiniProgramBodyRefresh ? { clientSurface: 'miniprogram' } : {}),
  });

  if (!result.ok) {
    // 同源 5 秒并发刷新宽限窗命中：不熔断家族、不清理浏览器 Cookie，返回 409 可重试提示
    if (result.reason === 'concurrent_refresh') {
      return c.json(
        {
          success: false,
          code: 'CONCURRENT_REFRESH',
          retryable: true,
          error: '会话正在刷新中，请稍后重试',
        },
        409
      );
    }
    clearAllAuthCookies(c);
    if (result.reason === 'reuse_detected') {
      scheduleAuditEvent(c, {
        domain: 'v1-auth',
        action: 'auth.session.refresh',
        result: 'denied',
        severity: 'critical',
        targetType: 'user_session',
        targetId: result.sessionId || result.familyId || 'unknown',
        summary: `Detected refresh token reuse for user ${result.userId}; family revoked`,
        metadata: {
          reason: result.reason,
          familyId: result.familyId,
          userId: result.userId,
        },
      });
    }
    return c.json({ success: false, error: MSG.AUTH.EXPIRED }, 401);
  }

  setUnifiedSessionCookies(c, {
    accessToken: result.accessToken,
    refreshToken: result.refreshToken,
  });

  scheduleAuditEvent(c, {
    domain: 'v1-auth',
    action: 'auth.session.refresh',
    result: 'success',
    severity: 'normal',
    targetType: 'user_session',
    targetId: result.session.id,
    target_label: result.user.name,
    summary: `${result.user.name} rotated auth session`,
  });

  const sessionSurface = result.session?.clientSurface ?? result.session?.client_surface;
  const sessionAllowsBodyTokens = !sessionSurface || sessionSurface === 'miniprogram';
  const exposeBodyTokens = isMiniProgramBodyRefresh && sessionAllowsBodyTokens;

  return c.json({
    success: true,
    data: {
      ...buildUnifiedAuthPayload(result.user, {
        sessionId: result.session.id,
        expiresIn: result.expiresIn,
      }),
      ...(exposeBodyTokens
        ? {
            accessToken: result.accessToken,
            refreshToken: result.refreshToken,
          }
        : {}),
    },
  });
});

/**
 * POST /api/v1/auth/token - 生成 API Token（保留脚本/CLI 兼容）
 */
app.post('/token', loginRateLimitMiddleware, zValidator('json', TokenSchema), async (c) => {
  const { username, password, expiresIn, turnstileToken } = c.req.valid('json');
  const { env } = c;

  const lockoutRes = await checkAndRespondLockout(c, username, ADMIN_LOCKOUT_AUDIT_CONTEXT);
  if (lockoutRes) return lockoutRes;

  const turnstileRes = await verifyTurnstileIfRequired(c, turnstileToken);
  if (turnstileRes) return turnstileRes;

  let authenticatedUser = null;
  const unifiedDb = hasUnifiedDbRuntime(env);
  if (unifiedDb) {
    const authService = new AuthSessionService(env);
    try {
      authenticatedUser = await authService.authenticateByPassword(username, password);
    } catch (err) {
      if (err instanceof UnauthorizedError || err?.statusCode === 401) {
        return handleLoginFailure(c, username, MSG.AUTH.INVALID_CREDENTIALS, ADMIN_LOCKOUT_AUDIT_CONTEXT);
      }
      if (err instanceof ForbiddenError || err?.statusCode === 403) {
        return c.json({ success: false, error: err.message }, 403);
      }
      throw err;
    }
  } else {
    authenticatedUser = await authenticateAdminUser(env, username, password);
  }

  if (!authenticatedUser) {
    return handleLoginFailure(c, username, MSG.AUTH.INVALID_CREDENTIALS, ADMIN_LOCKOUT_AUDIT_CONTEXT);
  }

  await clearFailures(c, username);

  const user = authenticatedUser;
  if (user.mustChangePassword) {
    return c.json(
      {
        success: false,
        code: 'PASSWORD_CHANGE_REQUIRED',
        error: '首次登录或密码已被重置，请先修改密码后再签发访问令牌',
      },
      403
    );
  }

  // CORE-07：统一落库 user_sessions（client_surface='api_token'）并签发带 sid 的可单设备吊销 JWT
  let sessionId = null;
  if (unifiedDb && user.type === 'user') {
    const clientMeta = getClientMeta(c);
    const pepper = env?.PASSWORD_PEPPER || env?.JWT_SECRET || '';
    const sessionRepo = new UserSessionRepository(env.DB);
    const createdSession = await sessionRepo.create({
      userId: user.id,
      refreshTokenHash: await hashUserRefreshToken(generateUserRefreshToken(), pepper),
      tokenVersion: user.tokenVersion ?? user.tv ?? user.token_version ?? 1,
      clientSurface: 'api_token',
      deviceLabel: `API Token · ${clientMeta.deviceLabel}`,
      userAgent: clientMeta.userAgent,
      ipAddress: clientMeta.ipAddress,
      expiresAt: Date.now() + Number(expiresIn) * 1000,
    });
    sessionId = createdSession.id;
  }

  const token = await generateJWT(
    {
      ...user,
      ...(sessionId ? { sid: sessionId } : {}),
      tv: user.tokenVersion ?? user.tv ?? user.token_version ?? 1,
      ver: user.tokenVersion ?? user.tv ?? user.token_version ?? 1,
    },
    env,
    expiresIn
  );
  scheduleAuditEvent(c, {
    domain: 'v1-auth',
    action: 'admin.auth.token',
    result: 'success',
    severity: 'high',
    targetType: 'user',
    targetId: user.id,
    target_label: user.name,
    summary: `${user.name} generated API token`,
    metadata: sessionId ? { sessionId, clientSurface: 'api_token' } : {},
  });

  return c.json({
    success: true,
    data: {
      token,
      tokenType: 'Bearer',
      expiresIn,
      ...(sessionId ? { sessionId } : {}),
      user: { id: user.id, name: user.name },
    },
  });
});

/**
 * POST /api/v1/auth/logout - 登出当前设备（仅吊销当前会话，不影响其他设备）
 */
app.post('/logout', async (c) => {
  let user = c.get('user');
  if (!user && c.env?.JWT_SECRET) {
    const token = extractAdminAuthToken(c.req.raw, { preferBearer: true });
    if (token) {
      try {
        const payload = await verifyJWT(token, c.env);
        if (isAdminUserContext(payload)) {
          const sessionState = await verifyAdminSessionState(payload, c.env);
          if (sessionState.active) {
            user = sessionState.user || payload;
            c.set('user', user);
          }
        }
      } catch {
        // 令牌无效或已过期时仍允许清理 Cookie
      }
    }
  }

  let revokedViaRefresh = false;
  if (!user && hasUnifiedDbRuntime(c.env)) {
    // Access JWT 已过期（>15m）或缺失时，回退通过 kk_refresh Cookie 或 body refreshToken 哈希反查并吊销 D1 会话
    let bodyRefresh = null;
    try {
      const raw = await c.req.json();
      const parsed = RefreshBodySchema.safeParse(raw);
      if (parsed.success && parsed.data?.refreshToken) {
        bodyRefresh = parsed.data.refreshToken;
      }
    } catch {
      // 无 JSON body 属于常规登出路径
    }
    const rawRefresh = getCookie(c, UNIFIED_REFRESH_COOKIE) || bodyRefresh;
    if (rawRefresh) {
      try {
        const pepper = c.env?.PASSWORD_PEPPER || c.env?.JWT_SECRET || '';
        const sessionRepo = new UserSessionRepository(c.env.DB);
        const primaryHash = await hashUserRefreshToken(rawRefresh, pepper);
        let session = await sessionRepo.findByRefreshHash(primaryHash);
        if (!session && pepper) {
          const legacySalesHash = await hashSalesRefreshToken(rawRefresh, pepper);
          session = await sessionRepo.findByRefreshHash(legacySalesHash);
        }
        if (session) {
          await sessionRepo.revokeById(session.id, session.user_id, 'user_logout');
          revokedViaRefresh = true;
          scheduleAuditEvent(c, {
            domain: 'v1-auth',
            action: 'admin.auth.logout',
            result: 'success',
            severity: 'normal',
            targetType: 'user',
            targetId: session.user_id,
            target_label: session.user_id,
            summary: `User ${session.user_id} logged out via refresh session`,
          });
        }
      } catch (err) {
        console.error('[Auth] Failed to revoke refresh session on logout:', err?.message || err);
      }
    }
  }

  if (user && !revokedViaRefresh) {
    const sessionId = user.sessionId || user.sid || null;
    if (sessionId && hasUnifiedDbRuntime(c.env)) {
      try {
        await new UserSessionRepository(c.env.DB).revokeById(sessionId, user.id, 'user_logout');
      } catch (err) {
        console.error('[Auth] Failed to revoke unified session on logout:', err?.message || err);
      }
    } else if (user.type === 'user' && typeof c.env?.DB?.prepare === 'function') {
      try {
        const expectedTv = Number(user.tv ?? 1) || 1;
        const stmt = c.env.DB.prepare(
          'UPDATE users SET token_version = COALESCE(token_version, 1) + 1, updated_at = ? WHERE id = ? AND COALESCE(token_version, 1) = ?'
        );
        await stmt?.bind?.(Date.now(), user.id, expectedTv)?.run?.();
      } catch (err) {
        console.error('[Auth] Failed to bump user token_version on logout:', err?.message || err);
      }
    }

    try {
      await revokeAdminTokenJti(user, c.env);
    } catch (err) {
      console.error('[Auth] Failed to record KV token revocation on logout:', err?.message || err);
    }

    scheduleAuditEvent(c, {
      domain: 'v1-auth',
      action: 'admin.auth.logout',
      result: 'success',
      severity: 'normal',
      targetType: 'user',
      targetId: user.id,
      target_label: user.name,
      summary: `${user.name} logged out`,
    });
  }

  clearAllAuthCookies(c);
  return c.json({
    success: true,
    message: 'Logged out successfully',
  });
});

/**
 * POST /api/v1/auth/logout-all - 全设备退出登录
 */
app.post('/logout-all', async (c) => {
  const user = c.get('user');
  if (!user) {
    return c.json({ success: false, error: MSG.AUTH.REQUIRED }, 401);
  }

  if (hasUnifiedDbRuntime(c.env)) {
    await revokeAllUserCredentials(c.env.DB, {
      userId: user.id,
      reason: 'user_logout_all',
      nowMs: Date.now(),
    });
  }
  await revokeAdminTokenJti(user, c.env).catch(() => {});

  scheduleAuditEvent(c, {
    domain: 'v1-auth',
    action: 'auth.logout_all',
    result: 'success',
    severity: 'high',
    targetType: 'user',
    targetId: user.id,
    target_label: user.name,
    summary: `${user.name} logged out all devices`,
  });

  clearAllAuthCookies(c);
  return c.json({ success: true, message: '已退出全部登录设备' });
});

/**
 * POST /api/v1/auth/change-password - 自助改密（保留当前设备会话，自动吊销其他设备并重签无 mcp 标记的 kk_access）
 */
app.post('/change-password', zValidator('json', ChangeOwnPasswordSchema), async (c) => {
  const user = c.get('user');
  if (!user || user.type !== 'user') {
    return c.json({ success: false, error: MSG.AUTH.REQUIRED }, 401);
  }
  if (!hasUnifiedDbRuntime(c.env)) {
    throw new BadRequestError('当前运行环境不支持自助改密');
  }

  const { currentPassword, newPassword, clientSurface: bodyClientSurface } = c.req.valid('json');
  const isMiniProgram = isMiniProgramClient(c, bodyClientSurface);
  const currentSessionId = user.sessionId || user.sid || null;
  const memberService = new MemberService(c.env.DB, {
    passwordPepper: c.env.PASSWORD_PEPPER || c.env.JWT_SECRET,
    legacyPasswordPepper: c.env.JWT_SECRET,
  });

  const { tokenVersion } = await memberService.changeOwnPassword(user.id, {
    currentPassword,
    newPassword,
    currentSessionId,
  });

  // 为当前设备重签去除 mcp 标记的新 Access Token（保证改密后无需重登）
  let refreshedAccess = null;
  if (currentSessionId) {
    const authService = new AuthSessionService(c.env);
    refreshedAccess = await authService.signAccessJwt(
      {
        ...user,
        tokenVersion,
        mustChangePassword: false,
      },
      currentSessionId
    );
    setUnifiedSessionCookies(c, { accessToken: refreshedAccess });
  }

  scheduleAuditEvent(c, {
    domain: 'v1-auth',
    action: 'auth.password.change',
    result: 'success',
    severity: 'high',
    targetType: 'user',
    targetId: user.id,
    target_label: user.name,
    summary: `${user.name} changed own password`,
  });

  const authSource = c.get('authSource');
  const exposeBodyAccessToken = Boolean(
    isMiniProgram && authSource !== 'cookie' && refreshedAccess
  );

  return c.json({
    success: true,
    message: '密码修改成功，其他设备已自动下线',
    ...(exposeBodyAccessToken
      ? {
          data: {
            accessToken: refreshedAccess,
            expiresIn: UNIFIED_ACCESS_MAX_AGE,
          },
        }
      : {}),
  });
});

/**
 * GET /api/v1/auth/sessions - 查看本人活跃设备列表
 */
app.get('/sessions', async (c) => {
  const user = c.get('user');
  if (!user) {
    return c.json({ success: false, error: MSG.AUTH.REQUIRED }, 401);
  }
  if (!hasUnifiedDbRuntime(c.env)) {
    return c.json({ success: true, data: [] });
  }

  const sessions = await new UserSessionRepository(c.env.DB).listActiveByUser(user.id);
  const currentSid = user.sessionId || user.sid || null;
  return c.json({
    success: true,
    data: sessions.map((s) => ({
      id: s.id,
      clientSurface: s.clientSurface ?? s.client_surface ?? 'web',
      deviceLabel: s.deviceLabel ?? s.device_label ?? null,
      ipAddress: s.ipAddress ?? s.ip_address ?? null,
      lastUsedAt: s.lastUsedAt ?? s.last_used_at ?? null,
      createdAt: s.createdAt ?? s.created_at ?? null,
      expiresAt: s.expiresAt ?? s.expires_at ?? null,
      isCurrent: Boolean(currentSid && currentSid === s.id),
    })),
  });
});

/**
 * DELETE /api/v1/auth/sessions/:sid - 本人踢下线指定设备
 */
app.delete('/sessions/:sid', async (c) => {
  const user = c.get('user');
  if (!user) {
    return c.json({ success: false, error: MSG.AUTH.REQUIRED }, 401);
  }
  const sid = c.req.param('sid');
  const revoked = await new UserSessionRepository(c.env.DB).revokeById(
    sid,
    user.id,
    'user_revoke_session'
  );
  if (!revoked) {
    return c.json({ success: false, error: '会话不存在或已下线' }, 404);
  }

  scheduleAuditEvent(c, {
    domain: 'v1-auth',
    action: 'auth.session.revoke',
    result: 'success',
    severity: 'normal',
    targetType: 'user_session',
    targetId: sid,
    target_label: user.name,
    summary: `${user.name} revoked own session ${sid}`,
  });

  if (sid === (user.sessionId || user.sid)) {
    clearAllAuthCookies(c);
  }

  return c.json({ success: true, message: '设备已下线' });
});

/**
 * POST /api/v1/auth/wechat-login - 统一微信登录
 */
app.post('/wechat-login', loginRateLimitMiddleware, zValidator('json', WechatCodeSchema), async (c) => {
  if (!hasUnifiedDbRuntime(c.env)) {
    return c.json({ success: false, error: MSG.AUTH.UNCONFIGURED }, 503);
  }

  const { code, clientSurface: bodyClientSurface } = c.req.valid('json');
  const isMiniProgram = isMiniProgramClient(c, bodyClientSurface);
  let openid = null;
  try {
    const wxData = await getWeChatOpenid(c.env, code);
    openid = wxData?.openid || null;
  } catch (err) {
    if (err?.message === '微信登录未配置' || err?.code === 'WECHAT_NOT_CONFIGURED') {
      return c.json({ success: false, error: '微信登录未配置' }, 503);
    }
    throw err;
  }
  if (!openid) {
    return c.json({ success: false, error: '微信登录校验失败' }, 401);
  }

  const userRow = await c.env.DB.prepare(
    `SELECT id, username, name, email, phone, primary_store_id, store,
            role, permissions, is_active, must_change_password,
            COALESCE(is_owner, 0) AS is_owner,
            COALESCE(token_version, 1) AS token_version
     FROM users
     WHERE wechat_openid = ?
     LIMIT 1`
  )
    .bind(openid)
    .first();

  if (!userRow) {
    return c.json(
      { success: false, code: 'WECHAT_NOT_BOUND', error: '当前微信尚未绑定任何成员账号' },
      401
    );
  }
  if (!userRow.is_active) {
    return c.json({ success: false, error: '账户已被禁用，请联系管理员' }, 403);
  }

  const authService = new AuthSessionService(c.env);
  const userProfile = await authService._hydrateUserProfile(userRow);
  const clientMeta = getClientMeta(c);
  const issued = await authService.issueSession(userProfile, {
    ...clientMeta,
    clientSurface: isMiniProgram ? 'miniprogram' : 'wechat',
  });

  await runBestEffortSideEffect('auth.recordLogin', () =>
    authService.recordLoginBestEffort(userProfile.id, clientMeta.ipAddress, clientMeta.deviceLabel)
  );

  scheduleAuditEvent(c, {
    domain: 'v1-auth',
    action: 'auth.wechat_login',
    result: 'success',
    severity: 'high',
    targetType: 'user',
    targetId: userProfile.id,
    target_label: userProfile.name,
    summary: `${userProfile.name} logged in via WeChat`,
  });

  setUnifiedSessionCookies(c, {
    accessToken: issued.accessToken,
    refreshToken: issued.refreshToken,
  });

  // 蓝图 1.3 兼容与安全契约：仅小程序显式声明时才在 JSON body 返回令牌，Web 默认仅下发 HttpOnly Cookie
  return c.json({
    success: true,
    data: {
      ...buildUnifiedAuthPayload(issued.user, {
        sessionId: issued.session.id,
        expiresIn: issued.expiresIn,
      }),
      ...(isMiniProgram
        ? {
            accessToken: issued.accessToken,
            refreshToken: issued.refreshToken,
          }
        : {}),
    },
  });
});

/**
 * POST /api/v1/auth/bind-wechat - 绑定当前账号至微信 OpenID（原子防覆盖 + 唯一冲突 409）
 */
app.post('/bind-wechat', zValidator('json', WechatCodeSchema), async (c) => {
  const user = c.get('user');
  if (!user || user.type !== 'user') {
    return c.json({ success: false, error: MSG.AUTH.REQUIRED }, 401);
  }

  const { code } = c.req.valid('json');
  let openid = null;
  try {
    const wxData = await getWeChatOpenid(c.env, code);
    openid = wxData?.openid || null;
  } catch (err) {
    if (err?.message === '微信登录未配置' || err?.code === 'WECHAT_NOT_CONFIGURED') {
      return c.json({ success: false, error: '微信登录未配置' }, 503);
    }
    throw err;
  }
  if (!openid) {
    return c.json({ success: false, error: '微信授权校验失败' }, 400);
  }

  const occupied = await c.env.DB.prepare(
    'SELECT id FROM users WHERE wechat_openid = ? AND id != ? LIMIT 1'
  )
    .bind(openid, user.id)
    .first();
  if (occupied) {
    return c.json({ success: false, error: '该微信号已绑定其他账号' }, 409);
  }

  let updateRes;
  try {
    updateRes = await c.env.DB.prepare(
      `UPDATE users
       SET wechat_openid = ?, updated_at = ?
       WHERE id = ?
         AND (wechat_openid IS NULL OR wechat_openid = '')`
    )
      .bind(openid, Date.now(), user.id)
      .run();
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      return c.json({ success: false, error: '该微信号已绑定其他账号' }, 409);
    }
    throw err;
  }

  if (Number(updateRes?.meta?.changes || 0) !== 1) {
    const selfRow = await c.env.DB.prepare('SELECT wechat_openid FROM users WHERE id = ? LIMIT 1')
      .bind(user.id)
      .first();
    if (selfRow?.wechat_openid === openid) {
      return c.json({ success: true, message: '当前账号已绑定该微信号' });
    }
    if (selfRow?.wechat_openid) {
      return c.json({ success: false, error: '当前账号已绑定其他微信号，请先解绑后再重新绑定' }, 409);
    }
    return c.json({ success: false, error: '账号不存在' }, 404);
  }

  scheduleAuditEvent(c, {
    domain: 'v1-auth',
    action: 'auth.bind_wechat',
    result: 'success',
    severity: 'high',
    targetType: 'user',
    targetId: user.id,
    target_label: user.name,
    summary: `${user.name} bound WeChat account`,
  });

  return c.json({ success: true, message: '微信绑定成功' });
});

/**
 * GET /api/v1/auth/check - 检查认证状态
 */
app.get('/check', async (c) => {
  const { env } = c;
  let hasDbAdmin = false;
  if (hasUnifiedDbRuntime(env)) {
    try {
      const row = await env.DB.prepare('SELECT 1 FROM users WHERE is_active = 1 LIMIT 1').first();
      hasDbAdmin = Boolean(row);
    } catch {
      hasDbAdmin = false;
    }
  }
  const isAuthConfigured = hasDbAdmin || !!(env.BASIC_USER && env.BASIC_PASS);

  return c.json({
    success: true,
    data: {
      authEnabled: isAuthConfigured,
      message: isAuthConfigured ? 'Authentication is enabled' : MSG.AUTH.UNCONFIGURED,
    },
  });
});

/**
 * GET /api/v1/auth/me - 获取当前用户完整身份、角色作用域、门户能力与可切门店
 */
app.get('/me', async (c) => {
  const rawUser = c.get('user');

  if (!rawUser) {
    return c.json({ success: false, error: MSG.AUTH.REQUIRED }, 401);
  }

  const user = normalizeUserContext(rawUser);
  const cap = deriveUserCapabilities(user);
  const assignments = Array.isArray(rawUser.assignments) ? rawUser.assignments : cap.assignments;

  const managedStores = Array.isArray(rawUser.managedStores)
    ? rawUser.managedStores
    : assignments
        .filter((a) => a.role === 'store_manager' && a.scope_type === 'store')
        .map((a) => ({ id: a.scope_id, name: a.storeName || a.scope_id, code: a.storeCode || null }));

  const salesStores = Array.isArray(rawUser.salesStores)
    ? rawUser.salesStores
    : assignments
        .filter((a) => a.role === 'sales' && a.scope_type === 'store')
        .map((a) => ({ id: a.scope_id, name: a.storeName || a.scope_id, code: a.storeCode || null }));

  return c.json({
    success: true,
    data: {
      id: user.id,
      username: rawUser.username || null,
      name: user.name,
      email: rawUser.email || null,
      phone: rawUser.phone || null,
      primaryStoreId: rawUser.primaryStoreId || null,
      store: rawUser.store || null,
      type: user.type,
      role: user.role,
      roles: cap.roles,
      assignments,
      permissions: user.permissions,
      isOwner: cap.isOwner,
      capabilities: {
        canAccessAdmin: cap.canAccessAdmin,
        canAccessSales: cap.canAccessSales,
        hasSalesRole: cap.hasSalesRole,
        isOwner: cap.isOwner,
        isGlobalAdmin: cap.isGlobalAdmin,
        isGlobalManager: cap.isGlobalManager,
        isBuyer: cap.isBuyer,
        isStoreManager: cap.isStoreManager,
        canViewCost: cap.canViewCost,
      },
      managedStores,
      salesStores,
      defaultHome: cap.defaultHome,
      mustChangePassword: Boolean(rawUser.mustChangePassword),
      sessionId: rawUser.sessionId || rawUser.sid || null,
    },
  });
});

export default app;
