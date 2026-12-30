import { setCookie } from 'hono/cookie';
import {
  verifyJWT,
  verifyApiKey,
  extractAdminAuthToken,
  extractRequestToken,
  ADMIN_AUTH_COOKIE,
  MSG,
} from '../../../_shared/utils.js';
import { UNIFIED_ACCESS_COOKIE, verifyAdminSessionState } from '../../../api/utils/auth.js';
import { evaluateScopedPermission, evaluateUserPermission } from '../../authz/index.js';
import { isLegacyJwtContext } from '../_shared/auth-context.js';
import { resolveDataScope } from '../_shared/data-scope.js';
import {
  getAuditScheduler,
  getRequestAuditContext,
  inferAuditDomainFromPath,
  inferAuditTargetFromPath,
  recordAuditEvent,
  shouldAuditRequest,
} from '../_shared/audit-helpers.js';

/**
 * 公开路由列表（无需认证）
 */
export const publicRoutes = [
  '/api/v1/auth/login',
  '/api/v1/auth/refresh',
  '/api/v1/auth/check',
  '/api/v1/auth/logout',
  '/api/v1/auth/token',
  '/api/v1/auth/wechat-login',
  '/api/sales/auth/login',
  '/api/sales/auth/refresh',
  '/api/sales/auth/logout',
  '/api/sales/login',
  '/api/sales/wechat-login',
  '/api/manage/oauth/token',
  '/api/manage/oauth/revoke',
  '/api/manage/oauth/userinfo',
];

// 处于 must_change_password 强制改密态时仅允许访问的白名单接口
const PASSWORD_CHANGE_ALLOWED_PATHS = new Set([
  '/api/v1/auth/me',
  '/api/v1/auth/change-password',
  '/api/v1/auth/logout',
  '/api/v1/auth/logout-all',
  '/api/v1/auth/refresh',
  '/api/v1/auth/check',
]);

// Routes that are intentionally public by prefix, with path-boundary matching.
const publicRoutePrefixes = ['/api/v1/health', '/api/v1/api-docs', '/api/gallery', '/api/space'];

function isPublicRoute(path) {
  if (publicRoutes.includes(path)) return true;
  if (/^\/api\/manage\/erp-sync\/connections\/[^/]+\/webhook$/.test(path)) return true;
  return publicRoutePrefixes.some((route) => path === route || path.startsWith(`${route}/`));
}

function readExplicitBearerToken(request) {
  const authHeader = request?.headers?.get?.('Authorization') || '';
  if (!authHeader.startsWith('Bearer ')) return null;
  const raw = authHeader
    .slice(7)
    .trim()
    .replace(/^"(.+)"$/, '$1');
  return raw || null;
}

/**
 * JWT / API Key / 统一会话认证中间件
 *
 * 严格凭据优先级（CORE-05，与 csrfOriginGuardMiddleware 构成安全闭环）：
 *   Authorization: Bearer > X-API-Key > Cookie
 * - 携带非空 X-API-Key（且无 Bearer）时强制只走 API Key 校验，绝不回退读取 Cookie JWT，
 *   彻底封堵“伪造 X-API-Key 绕过 CSRF 后消费浏览器 Cookie”攻击面。
 * - API Key 同样受 /api/manage/*（portal:admin）与 /api/sales/*（portal:sales）门户隔离约束，
 *   零权限 DEFAULT_API_KEY 不可穿透管理端或销售端接口。
 */
export async function authMiddleware(c, next) {
  const path = c.req.path;
  const method = c.req.method;

  if (isPublicRoute(path)) {
    return next();
  }

  const shouldAudit = shouldAuditRequest(method, path);
  const recordUnauthorizedAttempt = (reason) => {
    if (!shouldAudit || !c.env?.DB) return;
    const auditContext = getRequestAuditContext(c);
    const scheduler = getAuditScheduler(c);
    const domain = inferAuditDomainFromPath(path);
    const targetId = inferAuditTargetFromPath(path);
    scheduler(
      recordAuditEvent(c.env.DB, {
        ...auditContext,
        userId: auditContext.actor_id,
        domain,
        action: `${domain}.${method.toLowerCase()}.unauthorized`,
        result: 'denied',
        severity: 'high',
        targetType: domain,
        targetId,
        summary: `Unauthorized ${method} attempt on ${path}`,
        metadata: { path, method, reason },
        ip: auditContext.ip_address,
        user_agent: auditContext.user_agent,
      })
    );
  };

  const isSalesRoute = path.startsWith('/api/sales/');
  const isManageRoute = path.startsWith('/api/manage/');

  const explicitBearer = readExplicitBearerToken(c.req.raw);
  const explicitApiKey = String(c.req.header('X-API-Key') || '').trim();

  // 1. 显式 X-API-Key（且无 Bearer）：强制 API Key 认证，绝不回退 Cookie JWT
  if (!explicitBearer && explicitApiKey) {
    try {
      const user = await verifyApiKey(explicitApiKey, c.env);
      const dataScope = resolveDataScope(user);
      c.set('user', user);
      c.set('dataScope', dataScope);
      c.set('authSource', 'api_key');

      // 门户隔离（API Key 一等主体治理）
      if (isManageRoute) {
        const hasAdminPortal =
          (await checkPermission(c, user, 'portal:admin')) ||
          (await checkPermission(c, user, 'admin:full'));
        if (!hasAdminPortal) {
          recordUnauthorizedAttempt('forbidden_api_key_portal_admin');
          return c.json({ success: false, error: MSG.AUTH.FORBIDDEN }, 403);
        }
      }

      if (isSalesRoute) {
        const hasSalesPortal =
          (await checkPermission(c, user, 'portal:sales')) ||
          (await checkPermission(c, user, 'admin:full'));
        if (!hasSalesPortal) {
          recordUnauthorizedAttempt('forbidden_api_key_portal_sales');
          return c.json({ success: false, error: MSG.AUTH.FORBIDDEN }, 403);
        }
      }

      return next();
    } catch (err) {
      console.error('API Key Verification Failed:', err);
      recordUnauthorizedAttempt('invalid_api_key');
      return c.json(
        {
          success: false,
          error: MSG.AUTH.INVALID_TOKEN,
        },
        401
      );
    }
  }

  // 2. Bearer 优先，否则从 Cookie 提取 JWT
  const token = explicitBearer
    ? explicitBearer
    : isSalesRoute
      ? extractRequestToken(c.req.raw, {
          cookieNames: [UNIFIED_ACCESS_COOKIE, 'sales_token'],
          preferBearer: false,
          includeBearer: false,
        })
      : extractAdminAuthToken(c.req.raw, {
          preferBearer: false,
          includeBearer: false,
        });

  if (!token) {
    recordUnauthorizedAttempt('missing_token');
    return c.json(
      {
        success: false,
        error: MSG.AUTH.REQUIRED,
      },
      401
    );
  }

  c.set('authSource', explicitBearer ? 'bearer' : 'cookie');

  // 3. 验证 JWT
  try {
    const payload = await verifyJWT(token, c.env);
    if (isLegacyJwtContext(payload)) {
      recordUnauthorizedAttempt('legacy_jwt_context');
      return c.json(
        {
          success: false,
          error: MSG.AUTH.EXPIRED,
        },
        401
      );
    }

    const tokenType = payload.type || 'jwt';

    // 统一身份（admin / user）核验服务端活跃态与强制改密守卫
    if (tokenType === 'admin' || tokenType === 'user') {
      const sessionState = await verifyAdminSessionState(payload, c.env);
      if (!sessionState.active) {
        recordUnauthorizedAttempt(sessionState.reason || 'revoked_jwt');
        if (
          sessionState.reason === 'legacy_env_admin_token_rejected' &&
          c.get('authSource') === 'cookie'
        ) {
          const isSecure = c.req.url.startsWith('https://');
          setCookie(c, ADMIN_AUTH_COOKIE, '', {
            httpOnly: true,
            secure: isSecure,
            sameSite: 'Lax',
            maxAge: 0,
            path: '/',
          });
        }
        return c.json({ success: false, error: MSG.AUTH.EXPIRED }, 401);
      }
      const effectiveUser = sessionState.user || payload;
      const dataScope = resolveDataScope(effectiveUser);
      c.set('user', effectiveUser);
      c.set('dataScope', dataScope);

      // 强制改密拦截：首次登录/被重置密码时仅放行 /api/v1/auth/{me,change-password,logout*}
      const mustChange = Boolean(effectiveUser.mustChangePassword || payload.mcp === 1);
      if (mustChange && !PASSWORD_CHANGE_ALLOWED_PATHS.has(path)) {
        return c.json(
          {
            success: false,
            code: 'PASSWORD_CHANGE_REQUIRED',
            error: '首次登录或密码已被重置，请先修改密码',
          },
          403
        );
      }

      // 门户隔离（防御纵深）：
      if (isManageRoute) {
        const canEnterAdmin = await checkPermission(c, effectiveUser, 'portal:admin');
        if (!canEnterAdmin) {
          recordUnauthorizedAttempt('forbidden_portal_admin');
          return c.json({ success: false, error: MSG.AUTH.FORBIDDEN }, 403);
        }
      }

      if (isSalesRoute) {
        if (tokenType !== 'user') {
          recordUnauthorizedAttempt('forbidden_token_type');
          return c.json({ success: false, error: MSG.AUTH.FORBIDDEN }, 403);
        }
        const canEnterSales = await checkPermission(c, effectiveUser, 'portal:sales');
        if (!canEnterSales) {
          recordUnauthorizedAttempt('forbidden_portal_sales');
          return c.json({ success: false, error: MSG.AUTH.FORBIDDEN }, 403);
        }
      }

      return next();
    }

    // 非统一令牌仅保留过渡期 salesperson JWT 访问 /api/sales/*（由后续 salesAuthMiddleware 校验活跃态）
    if (isSalesRoute && tokenType === 'salesperson') {
      c.set('user', payload);
      c.set('dataScope', resolveDataScope(payload));
      return next();
    }

    recordUnauthorizedAttempt('forbidden_token_type');
    return c.json({ success: false, error: MSG.AUTH.FORBIDDEN }, 403);
  } catch (err) {
    console.error('JWT Verification Failed:', err);
    recordUnauthorizedAttempt('invalid_jwt');
    return c.json(
      {
        success: false,
        error: MSG.AUTH.EXPIRED,
      },
      401
    );
  }
}

/**
 * 权限检查中间件工厂
 * @param {string} permission - 所需权限
 */
export function requirePermission(permission) {
  return async (c, next) => {
    const user = c.get('user');
    const method = c.req.method;
    const shouldAudit = shouldAuditRequest(method, c.req.path);
    const auditContext = getRequestAuditContext(c);
    const scheduler = getAuditScheduler(c);
    const domain = inferAuditDomainFromPath(c.req.path);
    const targetId = inferAuditTargetFromPath(c.req.path);

    if (!user) {
      if (shouldAudit && c.env?.DB) {
        scheduler(
          recordAuditEvent(c.env.DB, {
            ...auditContext,
            userId: auditContext.actor_id,
            domain,
            action: `${domain}.${method.toLowerCase()}.unauthorized`,
            result: 'denied',
            severity: 'high',
            targetType: domain,
            targetId,
            summary: `Unauthorized ${method} attempt on ${c.req.path}`,
            metadata: { permission, path: c.req.path, method },
            ip: auditContext.ip_address,
            user_agent: auditContext.user_agent,
          })
        );
      }
      return c.json({ success: false, error: 'Unauthorized' }, 401);
    }

    const allowed = await checkPermission(c, user, permission);

    if (allowed) {
      return next();
    }

    if (shouldAudit && c.env?.DB) {
      scheduler(
        recordAuditEvent(c.env.DB, {
          ...auditContext,
          userId: auditContext.actor_id,
          domain,
          action: `${domain}.${method.toLowerCase()}.denied`,
          result: 'denied',
          severity: 'high',
          targetType: domain,
          targetId,
          summary: `${auditContext.actor_name} was denied ${method} on ${c.req.path}`,
          metadata: { permission, path: c.req.path, method },
          ip: auditContext.ip_address,
          user_agent: auditContext.user_agent,
        })
      );
    }

    return c.json(
      {
        success: false,
        error: `${MSG.AUTH.FORBIDDEN}: ${permission}`,
      },
      403
    );
  };
}

/**
 * 任一权限放行中间件工厂（仍逐个通过 OPA checkPermission 校验，不做粗粒度角色硬编码）
 * @param {string[]} permissions - 候选权限集合（满足任一即可）
 */
export function requireAnyPermission(permissions = []) {
  const candidates = Array.isArray(permissions)
    ? permissions.filter((item) => typeof item === 'string' && item.length > 0)
    : [];

  return async (c, next) => {
    const user = c.get('user');
    const method = c.req.method;
    const shouldAudit = shouldAuditRequest(method, c.req.path);
    const auditContext = getRequestAuditContext(c);
    const scheduler = getAuditScheduler(c);
    const domain = inferAuditDomainFromPath(c.req.path);
    const targetId = inferAuditTargetFromPath(c.req.path);

    if (!user || candidates.length === 0) {
      return c.json({ success: false, error: 'Unauthorized' }, 401);
    }

    const results = await Promise.all(
      candidates.map((permission) => checkPermission(c, user, permission))
    );
    if (results.some(Boolean)) {
      return next();
    }

    if (shouldAudit && c.env?.DB) {
      scheduler(
        recordAuditEvent(c.env.DB, {
          ...auditContext,
          userId: auditContext.actor_id,
          domain,
          action: `${domain}.${method.toLowerCase()}.denied`,
          result: 'denied',
          severity: 'high',
          targetType: domain,
          targetId,
          summary: `${auditContext.actor_name} was denied ${method} on ${c.req.path}`,
          metadata: { permissions: candidates, path: c.req.path, method },
          ip: auditContext.ip_address,
          user_agent: auditContext.user_agent,
        })
      );
    }

    return c.json(
      {
        success: false,
        error: `${MSG.AUTH.FORBIDDEN}: ${candidates.join(' | ')}`,
      },
      403
    );
  };
}

export async function checkPermission(c, user, permission, resource = null) {
  if (resource) {
    return evaluateScopedPermission({
      user,
      permission,
      storeId: resource.storeId ?? resource.store_id ?? null,
      targetRoles: resource.targetRoles ?? resource.target_roles ?? null,
      resourceType: resource.resourceType ?? resource.type ?? 'api_route',
      path: c.req.path,
      method: c.req.method,
    });
  }
  return evaluateUserPermission({
    user,
    permission,
    path: c.req.path,
    method: c.req.method,
  });
}
