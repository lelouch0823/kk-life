import { sentryPagesPlugin } from '@sentry/cloudflare';
import { resolveEdgePageAuth, ADMIN_AUTH_COOKIE } from './api/utils/auth.js';
import { deriveUserCapabilities } from './lib/hono/_shared/data-scope.js';

/**
 * Edge Middleware - 组合 Sentry 监控 + 统一身份页面守卫
 */
export const onRequest = [
  // 1. Sentry Monitoring with optimized config
  sentryPagesPlugin((context) => ({
    dsn: context.env.SENTRY_DSN,
    tracesSampleRate: Number(context.env.SENTRY_TRACES_SAMPLE_RATE || 0.05), // Default 5% sampling
    // 未配置 ENVIRONMENT 时使用 'unknown'，避免误报为生产环境
    environment: context.env.ENVIRONMENT || 'unknown',
    attachStacktrace: true,
  })),

  // 2. 统一身份验证与门户智能分流
  async (context) => {
    const { request, next, env } = context;
    const url = new URL(request.url);
    const pathname = url.pathname;

    // API 路由由 Hono 处理，跳过此中间件
    if (pathname.startsWith('/api/')) {
      return next();
    }

    // 只保护 admin 相关页面（使用精确路径匹配）
    const isAdminPath = pathname.startsWith('/admin') || pathname === '/admin.html';
    if (!isAdminPath) {
      return next();
    }

    // 验证统一 Access JWT (kk_access) 或历史 ADMIN_AUTH
    const auth = await resolveEdgePageAuth(request, env);
    if (!auth.authenticated || !auth.user) {
      // 保留 kk_refresh（Path=/api/v1/auth），供 /login 页面执行无感刷新后自动回跳
      const redirectParam = encodeURIComponent(`${pathname}${url.search || ''}`);
      const secureFlag = url.protocol === 'https:' ? '; Secure' : '';
      return new Response(null, {
        status: 302,
        headers: {
          Location: `${url.origin}/login?redirect=${redirectParam}&from=edge`,
          'Set-Cookie': `${ADMIN_AUTH_COOKIE}=; Path=/; Max-Age=0; HttpOnly${secureFlag}; SameSite=Strict`,
        },
      });
    }

    // 首次登录或被重置密码时强制进入改密页（不清 Cookie）
    if (auth.user.mustChangePassword) {
      return new Response(null, {
        status: 302,
        headers: {
          Location: `${url.origin}/change-password`,
        },
      });
    }

    // 门户分流：纯销售顾问访问 /admin* 时温和重定向至 /sales（绝不清 Cookie）
    const cap = deriveUserCapabilities(auth.user);
    if (!cap.canAccessAdmin) {
      return new Response(null, {
        status: 302,
        headers: {
          Location: `${url.origin}${cap.canAccessSales ? '/sales' : '/login'}`,
        },
      });
    }

    return next();
  },
];
