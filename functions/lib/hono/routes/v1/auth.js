import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { LoginSchema, TokenSchema } from '../../schemas/user.js';
import {
  generateJWT,
  verifyJWT,
  extractAdminAuthToken,
  isAdminUserContext,
  ADMIN_AUTH_COOKIE,
  verifyTurnstile,
  MSG,
} from '../../../../_shared/utils.js';
import { revokeAdminTokenJti, verifyAdminSessionState } from '../../../../api/utils/auth.js';
import { normalizeUserContext } from '../../_shared/auth-context.js';
import { loginRateLimitMiddleware } from '../../middleware/rateLimit.js';
import {
  checkAndRespondLockout,
  handleLoginFailure,
  clearFailures,
  authenticateAdminUser,
} from '../../_shared/auth-helpers.js';
import { scheduleAuditEvent } from '../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../_shared/audit-route-contract.js';

const app = new Hono();
function isProductionEnv(env = {}) {
  return String(env.ENVIRONMENT || env.NODE_ENV || '').toLowerCase() === 'production';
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
]);

async function verifyAdminTurnstileIfRequired(c, turnstileToken) {
  const { env } = c;
  const turnstileSecret = String(env.TURNSTILE_SECRET_KEY || '').trim();
  if (isProductionEnv(env) && !turnstileSecret) {
    return c.json({ success: false, error: MSG.AUTH.VERIFY_ERROR }, 503);
  }
  if (turnstileSecret) {
    if (!turnstileToken) {
      return c.json({ success: false, error: MSG.AUTH.VERIFY_FAILED }, 400);
    }
    const isValid = await verifyTurnstile(turnstileToken, turnstileSecret, {
      remoteIp: c.req.header('CF-Connecting-IP') || null,
      expectedHostname: c.req.header('Host') || null,
    });
    if (!isValid) {
      return c.json({ success: false, error: MSG.AUTH.VERIFY_FAILED }, 400);
    }
  }
  return null;
}

/**
 * POST /api/v1/auth/login - 用户登录
 */
app.post('/login', loginRateLimitMiddleware, zValidator('json', LoginSchema), async (c) => {
  const { username, password, turnstileToken } = c.req.valid('json');
  const { env } = c;

  // 检查是否被锁定
  const lockoutRes = await checkAndRespondLockout(c, username);
  if (lockoutRes) return lockoutRes;

  // Turnstile 验证（生产环境缺失服务端密钥时失败关闭）
  const turnstileRes = await verifyAdminTurnstileIfRequired(c, turnstileToken);
  if (turnstileRes) return turnstileRes;

  // 验证凭据
  if (!env.BASIC_USER || !env.BASIC_PASS) {
    return c.json({ success: false, error: MSG.AUTH.UNCONFIGURED }, 503);
  }

  // SOTA: 使用提取的认证函数，消除重复逻辑
  const authenticatedUser = await authenticateAdminUser(env, username, password);

  if (!authenticatedUser) {
    return handleLoginFailure(c, username);
  }

  // 登录成功，清除失败记录
  await clearFailures(c, username);

  // 生成 JWT
  const user = authenticatedUser;
  const expiresIn = 7 * 24 * 60 * 60; // 7 天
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

  // 设置 Cookie（本地开发时不使用 Secure）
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
 * POST /api/v1/auth/token - 生成 API Token
 */
app.post('/token', loginRateLimitMiddleware, zValidator('json', TokenSchema), async (c) => {
  const { username, password, expiresIn, turnstileToken } = c.req.valid('json');
  const { env } = c;

  // 检查是否被锁定
  const lockoutRes = await checkAndRespondLockout(c, username);
  if (lockoutRes) return lockoutRes;

  // Turnstile 防护（与 /login 保持一致：生产缺密钥 fail-closed，配置密钥时强制校验）
  const turnstileRes = await verifyAdminTurnstileIfRequired(c, turnstileToken);
  if (turnstileRes) return turnstileRes;

  // SOTA: 使用提取的认证函数，消除重复逻辑
  const authenticatedUser = await authenticateAdminUser(env, username, password);

  if (!authenticatedUser) {
    return handleLoginFailure(c, username);
  }

  // 登录成功，清除失败记录
  await clearFailures(c, username);

  const user = authenticatedUser;
  const token = await generateJWT(user, env, expiresIn);
  scheduleAuditEvent(c, {
    domain: 'v1-auth',
    action: 'admin.auth.token',
    result: 'success',
    severity: 'high',
    targetType: 'user',
    targetId: user.id,
    target_label: user.name,
    summary: `${user.name} generated API token`,
  });

  return c.json({
    success: true,
    data: {
      token,
      tokenType: 'Bearer',
      expiresIn,
      user: { id: user.id, name: user.name },
    },
  });
});

/**
 * POST /api/v1/auth/logout - 登出
 */
app.post('/logout', async (c) => {
  const isSecure = c.req.url.startsWith('https://');
  const cookie = `${ADMIN_AUTH_COOKIE}=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax${isSecure ? '; Secure' : ''}`;
  let user = c.get('user');
  // /logout 属于公开路由（保证过期会话也能清 Cookie），在清 Cookie 前先核验会话仍处于活跃态，
  // 防止攻击者重放已吊销旧 JWT 反复递增 token_version 踢下新会话（DoS）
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
  if (user) {
    // H-03：服务端即时吊销当前会话——DB 用户带 token_version CAS 递增（防旧令牌并发重放踢人），
    // 环境变量内置 admin 在 KV 写入 jti 吊销标记，防止登出后旧 7 天 JWT 继续通行
    if (user.type === 'user' && typeof c.env?.DB?.prepare === 'function') {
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

  return c.json(
    {
      success: true,
      message: 'Logged out successfully',
    },
    200,
    {
      'Set-Cookie': cookie,
    }
  );
});

/**
 * GET /api/v1/auth/check - 检查认证状态
 */
app.get('/check', async (c) => {
  const { env } = c;

  const isAuthConfigured = !!(env.BASIC_USER && env.BASIC_PASS);

  return c.json({
    success: true,
    data: {
      authEnabled: isAuthConfigured,
      message: isAuthConfigured ? 'Authentication is enabled' : MSG.AUTH.UNCONFIGURED,
    },
  });
});

/**
 * GET /api/v1/auth/me - 获取当前用户信息
 */
app.get('/me', async (c) => {
  const rawUser = c.get('user');

  if (!rawUser) {
    return c.json({ success: false, error: MSG.AUTH.REQUIRED }, 401);
  }
  const user = normalizeUserContext(rawUser);

  return c.json({
    success: true,
    data: {
      id: user.id,
      name: user.name,
      type: user.type,
      role: user.role,
      permissions: user.permissions,
    },
  });
});

export default app;
