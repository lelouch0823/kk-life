/**
 * Turnstile 验证 API
 * POST /api/turnstile/verify - 验证 Turnstile token
 */
import { success, error } from '../utils/response.js';
import { MSG } from '../utils/messages.js';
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
 * 限流（S-L4）：配置了 KV 时用 KV 计数（跨 isolate 共享预算），
 * 未配置 KV 时回退进程内 Map（单 isolate 有效）。
 * KV 计数为近似限流（并发计数可能少记），对验证端点足够。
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

function createTimeoutSignal(timeoutMs) {
  const safeTimeout = Math.max(1, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(safeTimeout);
  }
  const controller = new AbortController();
  setTimeout(() => controller.abort(), safeTimeout);
  return controller.signal;
}

export async function onRequestPost(context) {
  const { request, env } = context;

  if (!(await checkRateLimit(request, env))) {
    return error('Too many verification attempts', 429);
  }

  if (isTurnstileExplicitlyDisabled(env)) {
    return success(null, MSG.AUTH.VERIFY_SKIPPED);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return error('Invalid JSON body', 400);
  }

  try {
    const { token } = body || {};

    if (!token) return error(MSG.AUTH.MISSING_TOKEN, 400);

    // Get secret key from environment
    const secretKey = env.TURNSTILE_SECRET_KEY;
    if (!secretKey) {
      if (isTurnstileOptional(env)) {
        console.warn('TURNSTILE_SECRET_KEY not configured, skipping verification');
        return success(null, MSG.AUTH.VERIFY_SKIPPED);
      }
      console.error('TURNSTILE_SECRET_KEY not configured; failing verification closed');
      return error(MSG.AUTH.VERIFY_ERROR, 503);
    }

    // Verify with Cloudflare Turnstile API
    const formData = new FormData();
    formData.append('secret', secretKey);
    formData.append('response', token);
    formData.append('remoteip', request.headers.get('CF-Connecting-IP') || '');

    const verifyResponse = await fetch(
      'https://challenges.cloudflare.com/turnstile/v0/siteverify',
      {
        method: 'POST',
        body: formData,
        signal: createTimeoutSignal(env.TURNSTILE_TIMEOUT_MS),
      }
    );

    const result = await verifyResponse.json();

    if (result.success) {
      return success(null, MSG.AUTH.VERIFY_SUCCESS);
    } else {
      console.error('Turnstile verification failed:', result['error-codes']);
      return error(MSG.AUTH.VERIFY_FAILED, 403);
    }
  } catch (err) {
    console.error('Turnstile verification error:', err);
    return error(MSG.AUTH.VERIFY_ERROR, 503);
  }
}

/**
 * GET /api/turnstile/verify - 获取 Turnstile 配置
 * 用于前端获取 Site Key，避免硬编码
 * 已登录管理员自动跳过 Turnstile
 */
export async function onRequestGet(context) {
  const { env, request } = context;
  const scope = new URL(request.url).searchParams.get('scope');
  const isLoginScope = scope === 'login';

  // 检查是否为已认证管理员：isAdminAuthenticated 会显式校验令牌类型，
  // 仅凭签名通过不足以判定——salesperson/public_file_access 等令牌
  // 同样由 JWT_SECRET 签发，不能据此关闭 widget 下发。
  // 登录页（scope=login，如 /sales 与 /login）后端登录接口始终强制校验 Turnstile，
  // 即使同浏览器已带 ADMIN_AUTH Cookie 也不可跳过，避免管理员测试销售登录时误拒。
  // 未携带管理端认证 Cookie（kk_access / ADMIN_AUTH）且无 Bearer 头时直接跳过鉴权，减少匿名登录页开销。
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
  const configEnabled = !isTurnstileExplicitlyDisabled(env) && !!siteKey && !!env.TURNSTILE_SECRET_KEY;
  // 非登录页（如公开空间预览）管理员跳过 Turnstile；登录页按后端配置强制下发
  const enabled = isLoginScope ? configEnabled : configEnabled && !isAdmin;

  return success({
    enabled,
    siteKey: enabled ? siteKey : null,
    isAdmin,
  });
}
