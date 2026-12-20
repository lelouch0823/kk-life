import { isRemoteProtectedEnv } from '../../../api/utils/secret-guard.js';
import { safeWaitUntil } from '../../async/wait-until.js';
import {
  LOGIN_LOCKOUT_CONFIG,
  checkLockout,
  recordLockoutFailure,
  clearLockoutFailures,
} from '../../../services/LoginLockoutService.js';

function getRateLimitKv(env = {}) {
  return env?.RATE_LIMIT_KV || env?.KV || null;
}

function isLoopbackHostname(hostname = '') {
  const normalized = String(hostname || '')
    .trim()
    .toLowerCase();
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1' || normalized === '[::1]';
}

export function resolveRequestIp(req) {
  const forwardedIp = req?.header?.('X-Forwarded-For') || '';
  const cfIp = req?.header?.('CF-Connecting-IP') || '';

  try {
    const url = new URL(req?.url || '');
    if (isLoopbackHostname(url.hostname) && forwardedIp) {
      return forwardedIp.split(',')[0].trim();
    }
  } catch {
    // fall through to header priority fallback
  }

  return cfIp || forwardedIp.split(',')[0].trim() || 'unknown';
}

function shouldBypassGlobalRateLimit(c) {
  const bypassHeader = c.req.header('X-Test-Bypass-RateLimit');
  if (String(bypassHeader || '').trim() !== '1') return false;

  // 远端受保护环境（production / preview）一律严禁通过请求头旁路限流
  if (isRemoteProtectedEnv(c.env)) return false;

  try {
    const url = new URL(c.req.url);
    return isLoopbackHostname(url.hostname);
  } catch {
    return false;
  }
}

/**
 * 模块级内存滑动窗口计数器（CORE-08 / Workers 跨请求 Promise 安全）：
 * - 每条记录仅保存纯数值字段 `{ count, windowEndAt, lastSync, lastReadSync, readLeaseUntil }`，
 *   严禁在模块级存放跨请求 Promise（Cloudflare Workers `handle_cross_request_promise_resolution`
 *   在 `compatibility_date >= 2024-10-14` 下禁止跨请求 await 另一请求的 I/O Promise）；
 * - 清理逻辑严格按 `now >= entry.windowEndAt` 驱逐过期窗口，绝不误清活跃被限流窗口；
 * - 同一冷键并发到达时通过短时数值租约 `readLeaseUntil` 抑制惊群读 KV，首请求中断亦会在租约到期后自愈；
 * - 满表降级直连 KV 统一包裹 `try/catch`，KV 抖动绝不导致 500。
 * @type {Map<string, { count: number, windowEndAt: number, lastSync: number, lastReadSync: number, readLeaseUntil: number }>}
 */
const memoryCounters = new Map();
const SYNC_INTERVAL_MS = 10_000;
const KV_READ_LEASE_MS = 2_000;
const MAX_MEMORY_ENTRIES = 5000;
const MIN_KV_EXPIRATION_TTL_SECONDS = 60;

/**
 * 仅清理已过期的窗口条目（严格 `now >= entry.windowEndAt`），绝不误删仍在活跃窗口内的限流计数。
 */
export function cleanupExpiredEntries(now = Date.now()) {
  for (const [key, entry] of memoryCounters) {
    if (!entry || now >= entry.windowEndAt) {
      memoryCounters.delete(key);
    }
  }
}

async function mergeKvCountWithLease(kv, key, entry, now) {
  // 已有其他请求在短租约内发起过 KV 读取时直接复用本地内存计数，避免跨请求共享/await Promise
  if (now < entry.readLeaseUntil) {
    return;
  }

  entry.readLeaseUntil = now + KV_READ_LEASE_MS;
  try {
    const kvCount = Number.parseInt((await kv.get(key)) || '0', 10);
    if (Number.isFinite(kvCount) && kvCount > entry.count) {
      entry.count = kvCount;
    }
    entry.lastReadSync = Date.now();
  } catch (err) {
    console.error('[RateLimit] KV read error:', err?.message || err);
  } finally {
    entry.readLeaseUntil = 0;
  }
}

/**
 * 统一内存+KV 滑动窗口限流内核。
 */
async function applyRateLimit(c, next, { windowMs, maxRequests, keyPrefix, includeHeaders = false, detailed429 = false }) {
  const kv = getRateLimitKv(c.env);
  const ip = resolveRequestIp(c.req);
  const now = Date.now();
  const windowKey = Math.floor(now / windowMs);
  const windowEndAt = (windowKey + 1) * windowMs;
  const key = `${keyPrefix}:${ip}:${windowKey}`;
  const kvTtlSeconds = Math.max(MIN_KV_EXPIRATION_TTL_SECONDS, Math.ceil(windowMs / 1000) * 2);

  // 1. 内存快速检查
  let entry = memoryCounters.get(key);
  if (entry && now >= entry.windowEndAt) {
    memoryCounters.delete(key);
    entry = null;
  }

  if (!entry) {
    if (memoryCounters.size >= MAX_MEMORY_ENTRIES) {
      cleanupExpiredEntries(now);
      if (memoryCounters.size >= MAX_MEMORY_ENTRIES) {
        console.warn(`[RateLimit] Memory map full (${memoryCounters.size}), falling back to KV`);
        if (kv) {
          try {
            const kvCount = Number.parseInt((await kv.get(key)) || '0', 10) || 0;
            if (kvCount >= maxRequests) {
              const retryAfter = Math.max(1, Math.ceil((windowEndAt - now) / 1000));
              return detailed429
                ? c.json({ success: false, error: 'Rate limit exceeded', retryAfter }, 429, {
                    'Retry-After': String(retryAfter),
                  })
                : c.json({ success: false, error: 'Rate limit exceeded' }, 429);
            }
            await kv.put(key, String(kvCount + 1), { expirationTtl: kvTtlSeconds });
          } catch (err) {
            console.error('[RateLimit] KV fallback error:', err?.message || err);
          }
        }
        return next();
      }
    }
    entry = { count: 0, windowEndAt, lastSync: 0, lastReadSync: 0, readLeaseUntil: 0 };
    memoryCounters.set(key, entry);
  }

  // 2. 惰性清理过期窗口（仅清 now >= windowEndAt）
  if (memoryCounters.size > 1000) {
    cleanupExpiredEntries(now);
  }

  // 3. 跨 isolate 合并（基于数值短租约抑止惊群读 KV，严禁跨请求共享 Promise）
  const needsKVMerge = kv && (entry.lastReadSync === 0 || now - entry.lastReadSync > SYNC_INTERVAL_MS);
  if (needsKVMerge) {
    await mergeKvCountWithLease(kv, key, entry, now);
  }

  // 4. 检查限制
  if (entry.count >= maxRequests) {
    const retryAfter = Math.max(1, Math.ceil((windowEndAt - now) / 1000));
    if (detailed429) {
      return c.json(
        {
          success: false,
          error: 'Rate limit exceeded. Please try again later.',
          retryAfter,
        },
        429,
        {
          'Retry-After': String(retryAfter),
          'X-RateLimit-Limit': String(maxRequests),
          'X-RateLimit-Remaining': '0',
          'X-RateLimit-Reset': String(Math.ceil(now / 1000) + retryAfter),
        }
      );
    }
    return c.json({ success: false, error: 'Rate limit exceeded' }, 429);
  }

  // 5. 内存递增（立即可见）
  entry.count += 1;

  // 6. 定期异步同步到 KV（双层 waitUntil 兜底）
  if (kv && now - entry.lastSync > SYNC_INTERVAL_MS) {
    entry.lastSync = now;
    safeWaitUntil(
      c,
      () => kv.put(key, String(entry.count), { expirationTtl: kvTtlSeconds }),
      'rate-limit-kv-sync'
    );
  }

  if (includeHeaders) {
    c.header('X-RateLimit-Limit', String(maxRequests));
    c.header('X-RateLimit-Remaining', String(Math.max(0, maxRequests - entry.count)));
  }

  return next();
}

/**
 * 全局滑动窗口限流中间件（100 req / min / IP）
 */
export async function rateLimitMiddleware(c, next) {
  if (shouldBypassGlobalRateLimit(c)) {
    return next();
  }

  return applyRateLimit(c, next, {
    windowMs: 60_000,
    maxRequests: 100,
    keyPrefix: 'ratelimit',
    includeHeaders: true,
    detailed429: true,
  });
}

/**
 * 自定义限流规则工厂
 * @param {Object} options - 配置选项
 */
export function rateLimit(options = {}) {
  const { window = 60_000, max = 100, keyPrefix = 'ratelimit' } = options;

  return async (c, next) =>
    applyRateLimit(c, next, {
      windowMs: window,
      maxRequests: max,
      keyPrefix,
      includeHeaders: false,
      detailed429: false,
    });
}

export { LOGIN_LOCKOUT_CONFIG };

function isOptionsBag(candidate) {
  return Boolean(
    candidate &&
      typeof candidate === 'object' &&
      typeof candidate.waitUntil !== 'function' &&
      ('db' in candidate || 'kv' in candidate || 'env' in candidate || 'now' in candidate)
  );
}

function buildLegacyLockoutParams(kvOrEnv, ip, identifier, executionCtxOrOptions = null, options = {}) {
  if (
    kvOrEnv &&
    typeof kvOrEnv === 'object' &&
    ip === undefined &&
    identifier === undefined &&
    ('identifier' in kvOrEnv || 'ip' in kvOrEnv)
  ) {
    return kvOrEnv;
  }

  let executionCtx = executionCtxOrOptions;
  let opts = options;
  if (isOptionsBag(executionCtxOrOptions) && (!options || Object.keys(options).length === 0)) {
    opts = executionCtxOrOptions;
    executionCtx = null;
  }

  let env = opts?.env || null;
  let db = opts?.db || null;
  let kv = opts?.kv || null;

  if (kvOrEnv && typeof kvOrEnv === 'object') {
    if (typeof kvOrEnv.prepare === 'function' && typeof kvOrEnv.get !== 'function') {
      db = db || kvOrEnv;
    } else if ('DB' in kvOrEnv || 'KV' in kvOrEnv || 'RATE_LIMIT_KV' in kvOrEnv) {
      env = env || kvOrEnv;
    } else if (typeof kvOrEnv.get === 'function') {
      kv = kv || kvOrEnv;
    }
  }

  return { env, db, kv, ip, identifier, executionCtx, now: opts?.now };
}

/**
 * @deprecated 请直接使用 `functions/services/LoginLockoutService.js` 的强对象参数 API `checkLockout({ env, ip, identifier })`
 */
export async function checkLoginLockout(kvOrEnv, ip, username, options = {}) {
  return checkLockout(buildLegacyLockoutParams(kvOrEnv, ip, username, null, options));
}

/**
 * @deprecated 请直接使用 `functions/services/LoginLockoutService.js` 的强对象参数 API `recordLockoutFailure({ env, ip, identifier, executionCtx })`
 */
export async function recordLoginFailure(kvOrEnv, ip, username, executionCtx = null, options = {}) {
  return recordLockoutFailure(buildLegacyLockoutParams(kvOrEnv, ip, username, executionCtx, options));
}

/**
 * @deprecated 请直接使用 `functions/services/LoginLockoutService.js` 的强对象参数 API `clearLockoutFailures({ env, ip, identifier, executionCtx })`
 */
export async function clearLoginFailures(kvOrEnv, ip, username, executionCtx = null, options = {}) {
  return clearLockoutFailures(buildLegacyLockoutParams(kvOrEnv, ip, username, executionCtx, options));
}

/**
 * 登录端点专用严格限流中间件（10 req / min / IP）
 */
export function loginRateLimitMiddleware(c, next) {
  return rateLimit({
    window: 60_000,
    max: 10,
    keyPrefix: 'login_rate',
  })(c, next);
}

/**
 * 刷新令牌端点专用限流中间件（30 req / min / IP）
 */
export function refreshRateLimitMiddleware(c, next) {
  return rateLimit({
    window: 60_000,
    max: 30,
    keyPrefix: 'refresh_rate',
  })(c, next);
}

/**
 * 格式化剩余时间为友好文本
 */
export function formatRetryAfter(seconds) {
  if (seconds <= 0) return '现在';

  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;

  if (minutes >= 60) {
    const hours = Math.floor(minutes / 60);
    const remainingMinutes = minutes % 60;
    if (remainingMinutes > 0) {
      return `${hours}小时${remainingMinutes}分钟`;
    }
    return `${hours}小时`;
  }

  if (minutes > 0) {
    if (remainingSeconds > 0) {
      return `${minutes}分${remainingSeconds}秒`;
    }
    return `${minutes}分钟`;
  }

  return `${seconds}秒`;
}

/**
 * 测试辅助：清理/检查模块级内存计数器
 */
export function _resetMemoryCountersForTest() {
  memoryCounters.clear();
}

export function _getMemoryCountersForTest() {
  return memoryCounters;
}
