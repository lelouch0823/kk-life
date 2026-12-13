import { sentryPagesPlugin } from '@sentry/cloudflare';
import {
  resolveEdgePageAuth,
  ADMIN_AUTH_COOKIE,
  UNIFIED_ACCESS_COOKIE,
} from './api/utils/auth.js';
import { deriveUserCapabilities } from './lib/hono/_shared/data-scope.js';

function isProtectedAdminPath(pathname) {
  return pathname === '/admin' || pathname.startsWith('/admin/') || pathname === '/admin.html';
}

function applyBaselineSecurityHeaders(response, request, pathname) {
  if (!response) return response;
  const headers = new Headers(response.headers);

  if (!headers.has('X-Content-Type-Options')) {
    headers.set('X-Content-Type-Options', 'nosniff');
  }
  if (!headers.has('Referrer-Policy')) {
    headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  }
  if (!headers.has('Strict-Transport-Security')) {
    headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  if (!headers.has('X-Request-Id')) {
    const incomingId =
      request?.headers?.get?.('X-Request-Id') ||
      request?.headers?.get?.('X-Trace-Id') ||
      crypto.randomUUID();
    headers.set('X-Request-Id', incomingId);
  }

  // 所有 4xx/5xx 响应及缺少显式 Cache-Control 的 /api/* 响应默认禁止缓存
  if (
    response.status >= 400 ||
    (pathname.startsWith('/api/') && !headers.has('Cache-Control'))
  ) {
    headers.set('Cache-Control', 'private, no-store, max-age=0');
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Edge Middleware - 组合 Sentry 监控 + 统一身份页面守卫 + 基础安全头兜底
 */
export const onRequest = [
  // 1. Sentry Monitoring with optimized config
  sentryPagesPlugin((context) => ({
    dsn: context.env.SENTRY_DSN,
    tracesSampleRate: Number(context.env.SENTRY_TRACES_SAMPLE_RATE || 0.05),
    environment: context.env.ENVIRONMENT || 'unknown',
    attachStacktrace: true,
  })),

  // 2. 统一身份验证、门户智能分流与安全头兜底
  async (context) => {
    const { request, next, env } = context;
    const url = new URL(request.url);
    const pathname = url.pathname;

    // API 路由由 Hono / 保留 Pages 函数处理，仅补充兜底安全头
    if (pathname.startsWith('/api/')) {
      const response = await next();
      return applyBaselineSecurityHeaders(response, request, pathname);
    }

    // 精确路径段匹配管理后台页面（不误匹配 /admin-help、/administrator 等非后台路径）
    if (!isProtectedAdminPath(pathname)) {
      const response = await next();
      return applyBaselineSecurityHeaders(response, request, pathname);
    }

    // 验证统一 Access JWT (kk_access) 或历史 ADMIN_AUTH
    const auth = await resolveEdgePageAuth(request, env);
    if (!auth.authenticated || !auth.user) {
      // 同时清除已失效的 ADMIN_AUTH 与 kk_access（保留 Path=/api/v1/auth 的 kk_refresh 供 /login 无感刷新）
      const redirectParam = encodeURIComponent(`${pathname}${url.search || ''}`);
      const secureFlag = url.protocol === 'https:' ? '; Secure' : '';
      const headers = new Headers({
        Location: `${url.origin}/login?redirect=${redirectParam}&from=edge`,
        'Cache-Control': 'private, no-store, max-age=0',
      });
      headers.append(
        'Set-Cookie',
        `${ADMIN_AUTH_COOKIE}=; Path=/; Max-Age=0; HttpOnly${secureFlag}; SameSite=Strict`
      );
      headers.append(
        'Set-Cookie',
        `${UNIFIED_ACCESS_COOKIE}=; Path=/; Max-Age=0; HttpOnly${secureFlag}; SameSite=Lax`
      );
      return applyBaselineSecurityHeaders(
        new Response(null, {
          status: 302,
          headers,
        }),
        request,
        pathname
      );
    }

    // 首次登录或被重置密码时强制进入改密页（不清 Cookie）
    if (auth.user.mustChangePassword) {
      return applyBaselineSecurityHeaders(
        new Response(null, {
          status: 302,
          headers: {
            Location: `${url.origin}/change-password`,
            'Cache-Control': 'private, no-store, max-age=0',
          },
        }),
        request,
        pathname
      );
    }

    // 门户分流：纯销售顾问访问 /admin* 时温和重定向至 /sales（绝不清 Cookie）
    const cap = deriveUserCapabilities(auth.user);
    if (!cap.canAccessAdmin) {
      return applyBaselineSecurityHeaders(
        new Response(null, {
          status: 302,
          headers: {
            Location: `${url.origin}${cap.canAccessSales ? '/sales' : '/login'}`,
            'Cache-Control': 'private, no-store, max-age=0',
          },
        }),
        request,
        pathname
      );
    }

    const response = await next();
    return applyBaselineSecurityHeaders(response, request, pathname);
  },
];
