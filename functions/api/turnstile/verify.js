/**
 * Turnstile 验证 API
 * POST /api/turnstile/verify - 验证 Turnstile token
 * GET /api/turnstile/verify - 获取前端 Turnstile 配置
 */
import { success, error } from '../utils/response.js';
import { MSG } from '../utils/messages.js';
import { verifyTurnstile } from '../utils/auth.js';
import { isRemoteProtectedEnv, isTurnstileExplicitlyDisabled } from '../utils/secret-guard.js';

const rateLimitBuckets = new Map();
const MAX_RATE_LIMIT_BUCKETS = 5000;
const MIN_KV_EXPIRATION_TTL_SECONDS = 60;
const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_RATE_LIMIT_MAX = 20;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;

function cleanupExpiredRateLimitBuckets(now) {
  for (const [key, bucket] of rateLimitBuckets.entries()) {
    if (!bucket || bucket.resetAt <= now) {
      rateLimitBuckets.delete(key);
    }
  }
}

export function __resetTurnstileRateLimitForTest() {
  rateLimitBuckets.clear();
}

function isTurnstileOptional(env = {}) {
  return !isRemoteProtectedEnv(env) && !env.TURNSTILE_SITE_KEY;
}

function getClientIp(request) {
  return (
    request.headers.get('CF-Connecting-IP') ||
    request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ||
    'unknown'
  );
}

/**
 * 限流（S-L4）：优先 KV 跨 isolate 预算，未配 KV 时回退有界内存桶。
 */
async function checkRateLimit(request, env = {}) {
  const maxAttempts = Math.max(1, Number(env.TURNSTILE_RATE_LIMIT_MAX) || DEFAULT_RATE_LIMIT_MAX);
  const windowMs = Math.max(
    1000,
    Number(env.TURNSTILE_RATE_LIMIT_WINDOW_MS) || DEFAULT_RATE_LIMIT_WINDOW_MS
  );
  const now = Date.now();
  const ip = getClientIp(request);

  if (env?.KV) {
    const windowStart = Math.floor(now / windowMs) * windowMs;
    const kvKey = `turnstile:rl:${ip}:${windowStart}`;
    try {
      const current = Number((await env.KV.get(kvKey)) || 0);
      if (current >= maxAttempts) return false;
      await env.KV.put(kvKey, String(current + 1), {
        expirationTtl: Math.max(MIN_KV_EXPIRATION_TTL_SECONDS, Math.ceil(windowMs / 1000) + 1),
      });
      return true;
    } catch (err) {
      console.error('Turnstile KV rate limit failed, falling back to memory:', err);
    }
  }

  if (rateLimitBuckets.size > 1000) {
    cleanupExpiredRateLimitBuckets(now);
  }

  const bucket = rateLimitBuckets.get(ip);
  if (!bucket || bucket.resetAt <= now) {
    if (!bucket && rateLimitBuckets.size >= MAX_RATE_LIMIT_BUCKETS) {
      cleanupExpiredRateLimitBuckets(now);
      if (rateLimitBuckets.size >= MAX_RATE_LIMIT_BUCKETS) {
        const oldestIp = rateLimitBuckets.keys().next().value;
        if (oldestIp !== undefined) {
          rateLimitBuckets.delete(oldestIp);
        }
      }
    }
    rateLimitBuckets.set(ip, { count: 1, resetAt: now + windowMs });
    return true;
  }

  bucket.count += 1;
  return bucket.count <= maxAttempts;
}

function resolveExpectedHostname(request) {
  const hostHeader = request.headers.get('Host');
  if (hostHeader) return hostHeader;
  try {
    return new URL(request.url).host;
  } catch {
    return null;
  }
}

export async function onRequestPost(context) {
  const { request, env = {} } = context;

  // 1. 先解析 JSON，畸形载荷直接 400 不消耗限流配额（契约对齐 quality-guidelines.md）
  let body;
  try {
    body = await request.json();
  } catch {
    return error('Invalid JSON body', 400);
  }

  // 2. 限流校验
  if (!(await checkRateLimit(request, env))) {
    return error('Too many verification attempts', 429);
  }

  if (isTurnstileExplicitlyDisabled(env)) {
    return success(null, MSG.AUTH.VERIFY_SKIPPED);
  }

  try {
    const { token } = body || {};
    if (!token || typeof token !== 'string') {
      return error(MSG.AUTH.MISSING_TOKEN, 400);
    }

    const secretKey = env.TURNSTILE_SECRET_KEY;
    if (!secretKey) {
      if (isTurnstileOptional(env)) {
        console.warn('TURNSTILE_SECRET_KEY not configured, skipping verification');
        return success(null, MSG.AUTH.VERIFY_SKIPPED);
      }
      console.error('TURNSTILE_SECRET_KEY not configured; failing verification closed');
      return error(MSG.AUTH.VERIFY_ERROR, 503);
    }

    // 统一复用 verifyTurnstile（强制 safeExternalFetch redirect:'manual' + hostname 绑定防跨站重放）
    const verified = await verifyTurnstile(token, secretKey, {
      remoteIp: request.headers.get('CF-Connecting-IP') || null,
      expectedHostname: resolveExpectedHostname(request),
      timeoutMs: Math.max(1, Number(env.TURNSTILE_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS),
      throwOnNetworkError: true,
    });

    if (verified) {
      return success(null, MSG.AUTH.VERIFY_SUCCESS);
    }
    return error(MSG.AUTH.VERIFY_FAILED, 403);
  } catch (err) {
    console.error('Turnstile verification error:', err);
    return error(MSG.AUTH.VERIFY_ERROR, 503);
  }
}

/**
 * GET /api/turnstile/verify - 获取 Turnstile 配置
 */
export async function onRequestGet(context) {
  const { env = {}, request } = context;
  const scope = new URL(request.url).searchParams.get('scope');
  const isLoginScope = scope === 'login';

  const cookieHeader = request.headers.get('Cookie') || '';
  const authHeader = request.headers.get('Authorization') || '';
  const hasAdminCredential =
    !isLoginScope &&
    (cookieHeader.includes('kk_access=') ||
      cookieHeader.includes('ADMIN_AUTH=') ||
      authHeader.startsWith('Bearer '));

  let isAdmin = false;
  if (hasAdminCredential) {
    try {
      const { isAdminAuthenticated } = await import('../utils/auth.js');
      isAdmin = await isAdminAuthenticated(request, env);
    } catch {
      // 未登录或 token 无效
    }
  }

  const siteKey = env.TURNSTILE_SITE_KEY || '';
  const configEnabled =
    !isTurnstileExplicitlyDisabled(env) && !!siteKey && !!env.TURNSTILE_SECRET_KEY;
  const enabled = isLoginScope ? configEnabled : configEnabled && !isAdmin;

  return success(
    {
      enabled,
      siteKey: enabled ? siteKey : null,
      isAdmin,
    },
    'Success',
    200,
    {
      Vary: 'Cookie, Authorization',
      'Cache-Control': 'private, no-store, max-age=0',
    }
  );
}
