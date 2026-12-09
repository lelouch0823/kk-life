import { MSG } from '../../../_shared/utils.js';
import { authenticateSalesperson } from '../../../api/utils/salesperson-auth.js';

const SAFE_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

const resolveAuthStatus = (message) => {
  if (message === MSG.SALESPERSON.NOT_FOUND) return 401;
  if (message === MSG.SALESPERSON.DISABLED || message === MSG.AUTH.FORBIDDEN) return 403;
  if (
    message === MSG.AUTH.REQUIRED ||
    message === MSG.AUTH.EXPIRED ||
    message === MSG.AUTH.JWT_REQUIRED ||
    message === MSG.AUTH.JWT_SECRET_MISSING ||
    message === MSG.AUTH.JWT_INVALID ||
    message === MSG.AUTH.JWT_EXPIRED ||
    (typeof message === 'string' && message.startsWith(`${MSG.AUTH.JWT_FAILED}:`))
  ) {
    return 401;
  }
  return null;
};

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

function parseAllowedOrigins(env = {}) {
  return String(env?.CORS_ORIGINS || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * 本地开发 Vite 代理场景兼容：
 * 当 Vite（localhost:3000）使用 changeOrigin 代理到 Wrangler（127.0.0.1:8080）时，
 * 请求双端均处于本机回环地址且非生产环境，允许通过；任何外部站点或生产环境异源一律 403。
 */
function isLocalLoopbackDevOriginPair(requestUrl, originUrl, env = {}) {
  if (String(env?.ENVIRONMENT || '').toLowerCase() === 'production') {
    return false;
  }
  return (
    LOOPBACK_HOSTS.has(String(requestUrl.hostname || '').toLowerCase()) &&
    LOOPBACK_HOSTS.has(String(originUrl.hostname || '').toLowerCase())
  );
}

/**
 * 销售端写请求 CSRF 同源守卫：
 * 仅作用于基于 Cookie 的状态变更请求（POST/PUT/PATCH/DELETE）；
 * 校验 Origin 或 Sec-Fetch-Site，阻断跨站伪造写请求。
 */
export const salesOriginGuardMiddleware = async (c, next) => {
  const method = String(c.req.method || 'GET').toUpperCase();
  if (SAFE_HTTP_METHODS.has(method)) {
    return next();
  }

  // 非 Cookie 场景（显式 Authorization Bearer，如小程序/脚本）不受浏览器 Cookie CSRF 影响
  const authHeader = c.req.header('Authorization') || '';
  if (authHeader.startsWith('Bearer ')) {
    return next();
  }

  const secFetchSite = String(c.req.header('Sec-Fetch-Site') || '').toLowerCase();
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'same-site' && secFetchSite !== 'none') {
    return c.json({ success: false, error: MSG.AUTH.FORBIDDEN }, 403);
  }

  const origin = c.req.header('Origin');
  if (origin) {
    try {
      const requestUrl = new URL(c.req.url);
      const originUrl = new URL(origin);
      const requestOrigin = requestUrl.origin;
      const allowedOrigins = parseAllowedOrigins(c.env);
      if (
        origin !== requestOrigin &&
        !allowedOrigins.includes(origin) &&
        !isLocalLoopbackDevOriginPair(requestUrl, originUrl, c.env)
      ) {
        return c.json({ success: false, error: MSG.AUTH.FORBIDDEN }, 403);
      }
    } catch {
      return c.json({ success: false, error: MSG.AUTH.FORBIDDEN }, 403);
    }
  }

  return next();
};

/**
 * 销售人员有状态会话鉴权中间件（彻底摆脱路径 :token）
 *
 * 职责：
 * 1. 验证短效 Access JWT（HttpOnly Cookie 或 Bearer）
 * 2. 核验 D1 中销售员启用态、token_version 与活跃 sales_sessions 记录
 * 3. 将销售人员与当前 sessionId 存入 context
 */
export const salesAuthMiddleware = async (c, next) => {
  let salesperson = null;
  try {
    salesperson = await authenticateSalesperson(c.req.raw, c.env);
  } catch (err) {
    const errorMessage =
      typeof err?.message === 'string' && err.message ? err.message : MSG.AUTH.EXPIRED;
    const status = resolveAuthStatus(errorMessage);
    if (status) {
      return c.json({ success: false, error: errorMessage }, status);
    }
    console.error('salesAuthMiddleware unexpected error');
    return c.json({ success: false, error: MSG.COMMON.OP_FAILED }, 500);
  }

  c.set('salesperson', salesperson);
  await next();
};
