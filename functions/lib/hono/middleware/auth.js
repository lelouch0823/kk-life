import {
  verifyJWT,
  verifyApiKey,
  extractAdminAuthToken,
  extractRequestToken,
  MSG,
} from '../../../_shared/utils.js';
import {
  UNIFIED_ACCESS_COOKIE,
  verifyAdminSessionState,
} from '../../../api/utils/auth.js';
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

/**
 * JWT / 统一会话认证中间件
 */
export async function authMiddleware(c, next) {
  const path = c.req.path;
  const method = c.req.method;

  // 跳过公开路由
  if (isPublicRoute(path)) {
    return next();
  }

  // 审计上下文延迟初始化：仅在认证失败时才计算，公开路由和成功认证均跳过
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

  // 获取 Token（优先 Authorization Bearer，其次统一 Cookie kk_access，最后历史过渡 Cookie）
  const isSalesRoute = path.startsWith('/api/sales/');
  let token = isSalesRoute
    ? extractRequestToken(c.req.raw, {
        cookieNames: [UNIFIED_ACCESS_COOKIE, 'sales_token'],
        preferBearer: true,
      })
    : extractAdminAuthToken(c.req.raw, { preferBearer: true });

  // 检查 API Key
  if (!token) {
    const apiKey = c.req.header('X-API-Key');
    if (apiKey) {
      try {
        // 验证 API Key (支持 D1 和 DEFAULT_API_KEY)
        const user = await verifyApiKey(apiKey, c.env);
        c.set('user', user);
        c.set('dataScope', resolveDataScope(user));
        return next();
      } catch (err) {
        console.error('API Key Verification Failed:', err);
        recordUnauthorizedAttempt('invalid_api_key');
        // S-L1：对外固定文案，内部错误细节只进日志，避免辅助侦察
        return c.json(
          {
            success: false,
            error: MSG.AUTH.INVALID_TOKEN,
          },
          401
        );
      }
    }
  }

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

  // 验证 JWT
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
      // 1. /api/manage/* 必须具备 portal:admin（纯 sales 账号零管理后台入口）
      if (path.startsWith('/api/manage/')) {
        const canEnterAdmin = await checkPermission(c, effectiveUser, 'portal:admin');
        if (!canEnterAdmin) {
          recordUnauthorizedAttempt('forbidden_portal_admin');
          return c.json({ success: false, error: MSG.AUTH.FORBIDDEN }, 403);
        }
      }

      // 2. /api/sales/* 仅允许统一落库身份（type === 'user'）且具备 portal:sales；
      // 历史环境变量孤立令牌（type === 'admin'）禁止跨入销售端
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

    // 非统一令牌（历史 salesperson / api_key / jwt）按命名空间做防御纵深隔离
    if (path.startsWith('/api/manage/') || path.startsWith('/api/v1/')) {
      const adminTokenTypes = ['admin', 'user', 'api_key', 'jwt'];
      if (!adminTokenTypes.includes(tokenType)) {
        recordUnauthorizedAttempt('forbidden_token_type');
        return c.json({ success: false, error: MSG.AUTH.FORBIDDEN }, 403);
      }
    } else if (isSalesRoute && tokenType !== 'salesperson') {
      recordUnauthorizedAttempt('forbidden_token_type');
      return c.json({ success: false, error: MSG.AUTH.FORBIDDEN }, 403);
    }

    c.set('user', payload);
    c.set('dataScope', resolveDataScope(payload));
    return next();
  } catch (err) {
    console.error('JWT Verification Failed:', err);
    recordUnauthorizedAttempt('invalid_jwt');
    // S-L1：不回显内部校验错误原文（区分过期/无效/缺 secret 等状态）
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
