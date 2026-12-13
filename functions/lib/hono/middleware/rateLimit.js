import { isRemoteProtectedEnv } from '../../../api/utils/secret-guard.js';
import { safeWaitUntil } from '../../async/wait-until.js';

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

async function runWithExecutionCtxWaitUntil(executionCtx, promise, label = 'login-lockout') {
  const guarded = Promise.resolve(promise).catch((err) => {
    console.error(`[${label}] background write error:`, err?.message || err);
  });
  if (executionCtx && typeof executionCtx.waitUntil === 'function') {
    safeWaitUntil(executionCtx, guarded, label);
    return;
  }
  await guarded;
}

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

/**
 * 登录防爆破锁定配置
 * 规则：5 次失败后锁定 15 分钟，基于 IP + 归一化用户名组合
 */
export const LOGIN_LOCKOUT_CONFIG = {
  maxAttempts: 5,
  lockoutDuration: 15 * 60, // 秒
  windowDuration: 15 * 60, // 秒
};

function normalizeLockoutUsername(username) {
  return String(username || '')
    .trim()
    .toLowerCase();
}

function buildLockoutKey(ip, username) {
  return `login_lockout:${ip}:${normalizeLockoutUsername(username) || 'unknown'}`;
}

function isMissingLoginLockoutsTableError(err) {
  const msg = String(err?.message || err || '');
  return /no such table:\s*login_lockouts|unexpected sql/i.test(msg);
}

/**
 * 从调用参数中解析 D1 数据库与 KV 实例：
 * - 支持直接传 `kv`（向后兼容旧单测）
 * - 支持直接传 `env`（自动提取 `env.DB` 与 `env.RATE_LIMIT_KV || env.KV`）
 * - 支持显式 `options.db`（D1 原子锁定优先）
 */
function resolveLockoutStores(kvOrEnv, options = {}) {
  let db = options?.db || null;
  let kv = null;

  if (kvOrEnv && typeof kvOrEnv === 'object') {
    if (typeof kvOrEnv.prepare === 'function' && typeof kvOrEnv.get !== 'function') {
      db = db || kvOrEnv;
    } else if ('DB' in kvOrEnv || 'KV' in kvOrEnv || 'RATE_LIMIT_KV' in kvOrEnv) {
      db = db || kvOrEnv.DB || null;
      kv = getRateLimitKv(kvOrEnv);
    } else if (typeof kvOrEnv.get === 'function') {
      kv = kvOrEnv;
    }
  }

  return {
    db: db && typeof db.prepare === 'function' ? db : null,
    kv: kv && typeof kv.get === 'function' ? kv : null,
  };
}

/**
 * 检查登录是否被锁定（优先 D1 `login_lockouts` 强一致读，无 DB 或缺表时回退 KV）
 */
export async function checkLoginLockout(kvOrEnv, ip, username, options = {}) {
  const { db, kv } = resolveLockoutStores(kvOrEnv, options);
  const key = buildLockoutKey(ip, username);
  const now = Date.now();

  if (db) {
    try {
      const row = await db
        .prepare(
          'SELECT attempts, window_expires_at, locked_until FROM login_lockouts WHERE lock_key = ? LIMIT 1'
        )
        .bind(key)
        .first();

      if (!row) {
        return { locked: false, remaining: LOGIN_LOCKOUT_CONFIG.maxAttempts, retryAfter: 0 };
      }

      const lockedUntil = Number(row.locked_until || 0);
      const windowExpiresAt = Number(row.window_expires_at || 0);
      const attempts = Number(row.attempts || 0);

      if (lockedUntil > now) {
        return {
          locked: true,
          remaining: 0,
          retryAfter: Math.max(1, Math.ceil((lockedUntil - now) / 1000)),
        };
      }

      if ((lockedUntil > 0 && now >= lockedUntil) || (windowExpiresAt > 0 && now >= windowExpiresAt)) {
        return { locked: false, remaining: LOGIN_LOCKOUT_CONFIG.maxAttempts, retryAfter: 0 };
      }

      return {
        locked: false,
        remaining: Math.max(0, LOGIN_LOCKOUT_CONFIG.maxAttempts - attempts),
        retryAfter: 0,
      };
    } catch (err) {
      if (!isMissingLoginLockoutsTableError(err) || !kv) {
        console.error('[LoginLockout] D1 check error:', err?.message || err);
        if (!kv) return { locked: false, unavailable: true, remaining: 0, retryAfter: 0 };
      }
    }
  }

  if (!kv) return { locked: false, unavailable: true, remaining: 0, retryAfter: 0 };

  try {
    const data = await kv.get(key, { type: 'json' });
    if (!data) {
      return { locked: false, remaining: LOGIN_LOCKOUT_CONFIG.maxAttempts, retryAfter: 0 };
    }

    const { attempts, lockedUntil } = data;
    if (lockedUntil && now < lockedUntil) {
      const retryAfter = Math.ceil((lockedUntil - now) / 1000);
      return { locked: true, remaining: 0, retryAfter };
    }
    if (lockedUntil && now >= lockedUntil) {
      return { locked: false, remaining: LOGIN_LOCKOUT_CONFIG.maxAttempts, retryAfter: 0 };
    }

    const remaining = Math.max(0, LOGIN_LOCKOUT_CONFIG.maxAttempts - attempts);
    return { locked: false, remaining, retryAfter: 0 };
  } catch (err) {
    console.error('[LoginLockout] Check error:', err?.message || err);
    return { locked: false, unavailable: true, remaining: 0, retryAfter: 0 };
  }
}

/**
 * 原子记录登录失败（CORE-08）：
 * 优先走 D1 `login_lockouts` 单条原子 `INSERT ... ON CONFLICT DO UPDATE ... RETURNING`，
 * 彻底消除 Cloudflare KV 最终一致并发 TOCTOU 爆破绕过。
 */
export async function recordLoginFailure(kvOrEnv, ip, username, executionCtx = null, options = {}) {
  const { db, kv } = resolveLockoutStores(kvOrEnv, options);
  const key = buildLockoutKey(ip, username);
  const now = Date.now();
  const windowMs = LOGIN_LOCKOUT_CONFIG.windowDuration * 1000;
  const lockoutMs = LOGIN_LOCKOUT_CONFIG.lockoutDuration * 1000;
  const maxAttempts = LOGIN_LOCKOUT_CONFIG.maxAttempts;

  if (db) {
    const nextWindowExpiresAt = now + windowMs;
    const nextLockedUntil = now + lockoutMs;
    try {
      const row = await db
        .prepare(
          `INSERT INTO login_lockouts (lock_key, attempts, window_expires_at, locked_until, updated_at)
           VALUES (?, 1, ?, ?, ?)
           ON CONFLICT(lock_key) DO UPDATE SET
             attempts = CASE
               WHEN login_lockouts.locked_until > ? THEN login_lockouts.attempts
               WHEN login_lockouts.locked_until > 0 AND login_lockouts.locked_until <= ? THEN 1
               WHEN login_lockouts.window_expires_at <= ? THEN 1
               ELSE login_lockouts.attempts + 1
             END,
             window_expires_at = CASE
               WHEN login_lockouts.locked_until > ? THEN login_lockouts.window_expires_at
               WHEN (login_lockouts.locked_until > 0 AND login_lockouts.locked_until <= ?)
                 OR login_lockouts.window_expires_at <= ? THEN ?
               ELSE login_lockouts.window_expires_at
             END,
             locked_until = CASE
               WHEN login_lockouts.locked_until > ? THEN login_lockouts.locked_until
               WHEN (CASE
                       WHEN login_lockouts.locked_until > 0 AND login_lockouts.locked_until <= ? THEN 1
                       WHEN login_lockouts.window_expires_at <= ? THEN 1
                       ELSE login_lockouts.attempts + 1
                     END) >= ? THEN ?
               ELSE 0
             END,
             updated_at = ?
           RETURNING attempts, locked_until`
        )
        .bind(
          key,
          nextWindowExpiresAt,
          maxAttempts <= 1 ? nextLockedUntil : 0,
          now,
          now,
          now,
          now,
          now,
          now,
          now,
          nextWindowExpiresAt,
          now,
          now,
          now,
          maxAttempts,
          nextLockedUntil,
          now
        )
        .first();

      const attempts = Number(row?.attempts || 1);
      const lockedUntil = Number(row?.locked_until || 0);
      if (lockedUntil > now) {
        return {
          locked: true,
          remaining: 0,
          retryAfter: Math.max(1, Math.ceil((lockedUntil - now) / 1000)),
        };
      }
      return {
        locked: false,
        remaining: Math.max(0, maxAttempts - attempts),
        retryAfter: 0,
      };
    } catch (err) {
      if (!isMissingLoginLockoutsTableError(err) || !kv) {
        console.error('[LoginLockout] D1 record error:', err?.message || err);
        if (!kv) return { locked: false, unavailable: true, remaining: 0, retryAfter: 0 };
      }
    }
  }

  if (!kv) return { locked: false, unavailable: true, remaining: 0, retryAfter: 0 };

  try {
    const data = await kv.get(key, { type: 'json' });
    let attempts = 1;
    let lockedUntil = null;

    if (data) {
      if (data.lockedUntil && now >= data.lockedUntil) {
        attempts = 1;
      } else {
        attempts = (data.attempts || 0) + 1;
      }
    }

    if (attempts >= maxAttempts) {
      lockedUntil = now + lockoutMs;
    }

    const newData = { attempts, lockedUntil, lastAttempt: now };
    const savePromise = kv.put(key, JSON.stringify(newData), {
      expirationTtl: LOGIN_LOCKOUT_CONFIG.windowDuration + 60,
    });
    await runWithExecutionCtxWaitUntil(executionCtx, savePromise, 'login-lockout');

    if (lockedUntil) {
      return {
        locked: true,
        remaining: 0,
        retryAfter: LOGIN_LOCKOUT_CONFIG.lockoutDuration,
      };
    }

    return {
      locked: false,
      remaining: Math.max(0, maxAttempts - attempts),
      retryAfter: 0,
    };
  } catch (err) {
    console.error('[LoginLockout] Record error:', err?.message || err);
    return { locked: false, unavailable: true, remaining: 0, retryAfter: 0 };
  }
}

/**
 * 清除登录失败记录（登录成功时调用）
 */
export async function clearLoginFailures(kvOrEnv, ip, username, executionCtx = null, options = {}) {
  const { db, kv } = resolveLockoutStores(kvOrEnv, options);
  const key = buildLockoutKey(ip, username);

  if (db) {
    try {
      await db.prepare('DELETE FROM login_lockouts WHERE lock_key = ?').bind(key).run();
    } catch (err) {
      if (!isMissingLoginLockoutsTableError(err)) {
        console.error('[LoginLockout] D1 clear error:', err?.message || err);
      }
    }
  }

  if (kv) {
    try {
      const deletePromise = kv.delete(key);
      await runWithExecutionCtxWaitUntil(executionCtx, deletePromise, 'login-lockout-clear');
    } catch (err) {
      console.error('[LoginLockout] Clear error:', err?.message || err);
    }
  }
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
