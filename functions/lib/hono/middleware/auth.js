import {
  verifyJWT,
  verifyApiKey,
  extractAdminAuthToken,
  extractRequestToken,
  MSG,
} from '../../../_shared/utils.js';
import { verifyAdminSessionState } from '../../../api/utils/auth.js';
import { evaluateUserPermission } from '../../authz/index.js';
import { isLegacyJwtContext } from '../_shared/auth-context.js';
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
  '/api/v1/auth/check',
  '/api/v1/auth/logout',
  '/api/v1/auth/token',
  '/api/sales/auth/login',
  '/api/sales/auth/refresh',
  '/api/sales/auth/logout',
  '/api/sales/login',
  '/api/sales/wechat-login',
  '/api/manage/oauth/token',
  '/api/manage/oauth/revoke',
  '/api/manage/oauth/userinfo',
];

// Routes that are intentionally public by prefix, with path-boundary matching.
const publicRoutePrefixes = ['/api/v1/health', '/api/v1/api-docs', '/api/gallery', '/api/space'];

function isPublicRoute(path) {
  if (publicRoutes.includes(path)) return true;
  if (/^\/api\/manage\/erp-sync\/connections\/[^/]+\/webhook$/.test(path)) return true;
  return publicRoutePrefixes.some((route) => path === route || path.startsWith(`${route}/`));
}

/**
 * JWT 认证中间件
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

  // 获取 Token（优先从 Authorization Header，其次从对应端 Cookie）
  const isSalesRoute = path.startsWith('/api/sales/');
  let token = isSalesRoute
    ? extractRequestToken(c.req.raw, { cookieName: 'sales_token', preferBearer: true })
    : extractAdminAuthToken(c.req.raw, { preferBearer: true });

  // 检查 API Key
  if (!token) {
    const apiKey = c.req.header('X-API-Key');
    if (apiKey) {
      try {
        // 验证 API Key (支持 D1 和 DEFAULT_API_KEY)
        const user = await verifyApiKey(apiKey, c.env);
        c.set('user', user);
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
    // 防御纵深：管理端与 V1 端点仅接受管理类令牌。
    // 同一 JWT_SECRET 也会签发销售端（salesperson）与公开分享（public_file_access）令牌，
    // 仅靠 OPA 权限校验兜底，一旦某个 manage 端点漏配 requirePermission 即成越权入口。
    // type 缺失视为遗留 'jwt'（由 isLegacyJwtContext 决定去留）。
    if (path.startsWith('/api/manage/') || path.startsWith('/api/v1/')) {
      const tokenType = payload.type || 'jwt';
      const adminTokenTypes = ['admin', 'user', 'api_key', 'jwt'];
      if (!adminTokenTypes.includes(tokenType)) {
        recordUnauthorizedAttempt('forbidden_token_type');
        return c.json({ success: false, error: MSG.AUTH.FORBIDDEN }, 403);
      }
      if (tokenType === 'admin' || tokenType === 'user') {
        const sessionState = await verifyAdminSessionState(payload, c.env);
        if (!sessionState.active) {
          recordUnauthorizedAttempt(sessionState.reason || 'revoked_jwt');
          return c.json({ success: false, error: MSG.AUTH.EXPIRED }, 401);
        }
        c.set('user', sessionState.user || payload);
        return next();
      }
    } else if (isSalesRoute && payload.type !== 'salesperson') {
      recordUnauthorizedAttempt('forbidden_token_type');
      return c.json({ success: false, error: MSG.AUTH.FORBIDDEN }, 403);
    }
    c.set('user', payload);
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

export async function checkPermission(c, user, permission) {
  return evaluateUserPermission({
    user,
    permission,
    path: c.req.path,
    method: c.req.method,
  });
}
