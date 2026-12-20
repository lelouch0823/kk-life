/**
 * 公开分享密码防护（gallery / space 共享）
 *
 * 两层防护：
 * 1. 按 (IP, 分享token) 的失败锁定 —— checkLoginLockout / recordLoginFailure
 * 2. 按 IP 的滑动窗口预算 —— 防 IPv6 轮换为每个来源换取全新锁定桶的绕过手法
 *
 * 该模块服务于 Pages Functions 文件路由（/api/gallery/:token、/api/space/:token），
 * 位于 Hono 中间件链之外，因此在此显式实现限流而非依赖 app.js 的全局限流。
 */
import {
  checkLockout,
  recordLockoutFailure,
  clearLockoutFailures,
} from '../../services/LoginLockoutService.js';
import { error, jsonResponse } from './response.js';
import { MSG } from './messages.js';

// 单 IP 每分钟可尝试的分享密码次数上限（跨所有分享令牌累计）
const SHARE_IP_WINDOW_MS = 60_000;
const SHARE_IP_MAX_ATTEMPTS = 20;
// 单 IP 每分钟对公开分享 GET 读端点的限流上限（防令牌枚举与匿名读放大）
const SHARE_READ_WINDOW_MS = 60_000;
const SHARE_READ_MAX_REQUESTS = 120;

function getRateLimitKv(env = {}) {
  return env.RATE_LIMIT_KV || env.KV || null;
}

export function getPublicClientIp(request) {
  const cfIp = request?.headers?.get('CF-Connecting-IP');
  if (cfIp && cfIp.trim()) return cfIp.trim();
  const xff = request?.headers?.get('X-Forwarded-For');
  if (xff && xff.trim()) {
    const first = xff.split(',')[0]?.trim();
    if (first) return first;
  }
  return 'unknown';
}

async function consumePerIpBudget(kv, prefix, ip, windowMs, maxAttempts) {
  // 缺失 IP 头时统一落入共享 'unknown' 桶，绝不跳过限流（CAT-08）
  if (!kv || typeof kv.get !== 'function') {
    return { limited: false };
  }
  const normalizedIp = ip || 'unknown';
  const windowKey = Math.floor(Date.now() / windowMs);
  const key = `${prefix}:${normalizedIp}:${windowKey}`;
  let count = 0;
  try {
    count = parseInt((await kv.get(key)) || '0', 10);
    if (!Number.isFinite(count) || count < 0) count = 0;
  } catch {
    return { limited: false };
  }
  if (count >= maxAttempts) {
    return { limited: true };
  }
  try {
    if (typeof kv.put === 'function') {
      await kv.put(key, String(count + 1), { expirationTtl: 120 });
    }
  } catch {
    // 忽略写入失败
  }
  return { limited: false };
}

/**
 * 公开分享 GET 读端点轻量级 IP 限流（防无鉴权令牌枚举与 D1 读/写放大）
 * @returns {Promise<Response|null>}
 */
export async function authorizePublicReadAttempt(env, request, scope = 'share') {
  const kv = getRateLimitKv(env);
  const ip = getPublicClientIp(request);
  const budget = await consumePerIpBudget(
    kv,
    `share_read:${scope}`,
    ip,
    SHARE_READ_WINDOW_MS,
    SHARE_READ_MAX_REQUESTS
  );
  if (budget.limited) {
    return error('Too many requests, please try again later', 429);
  }
  return null;
}

function buildLockedResponse(retryAfter) {
  const safeRetryAfter = Math.max(1, Number(retryAfter || 0) || 1);
  return jsonResponse(
    {
      success: false,
      error: MSG.AUTH.TOO_MANY_ATTEMPTS || 'Too many attempts',
      retryAfter: safeRetryAfter,
    },
    429,
    { 'Retry-After': String(safeRetryAfter) }
  );
}

/**
 * 校验一次分享密码尝试是否被允许（按 IP 预算 + 按 (IP, token) 锁定）
 * @returns {Promise<Response|null>} 被限流时返回 429/503 响应，否则返回 null
 */
export async function authorizePublicPasswordAttempt(env, request, identifier) {
  const kv = getRateLimitKv(env);
  const ip = getPublicClientIp(request);

  const budget = await consumePerIpBudget(
    kv,
    'share_pw',
    ip,
    SHARE_IP_WINDOW_MS,
    SHARE_IP_MAX_ATTEMPTS
  );
  if (budget.limited) {
    return error('Too many password attempts from this IP', 429);
  }

  const status = await checkLockout({ env, ip, identifier });
  if (status.unavailable) {
    return error('Public share protection unavailable', 503);
  }
  if (status.locked) {
    return buildLockedResponse(status.retryAfter);
  }
  return null;
}

/**
 * 记录一次分享密码验证失败（进入按 (IP, token) 锁定状态机）
 * @returns {Promise<Response|null>} KV 与 D1 均不可用时返回 503（fail-closed），触发锁定时返回 429，否则 null
 */
export async function recordPublicPasswordFailure(env, request, identifier, executionCtx = null) {
  const status = await recordLockoutFailure({
    env,
    ip: getPublicClientIp(request),
    identifier,
    executionCtx,
  });
  if (status.unavailable) {
    return error('Public share protection unavailable', 503);
  }
  if (status.locked) {
    return buildLockedResponse(status.retryAfter);
  }
  return null;
}

/**
 * 分享密码验证成功后清除失败记录
 */
export async function clearPublicPasswordFailures(env, request, identifier, executionCtx = null) {
  if (!getRateLimitKv(env) && !env?.DB) return;
  await clearLockoutFailures({
    env,
    ip: getPublicClientIp(request),
    identifier,
    executionCtx,
  });
}
