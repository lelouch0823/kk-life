/**
 * 统一登录与公开分享口令防爆破锁定服务（Single Source of Truth）
 *
 * 设计不变量：
 * 1. 强对象参数契约 `{ env, db, kv, ip, identifier, executionCtx }`，彻底杜绝位置参数错位；
 * 2. D1 主存储单写单读不变量：只要解析到可用 `DB`，读/写/清零全部收敛在 D1 `login_lockouts`
 *    原子表执行，严禁出现“读 D1、写 KV”的读写分裂；
 * 3. Fail-Closed 容错：仅当未绑定 `DB` 或 `login_lockouts` 表尚未存在（旧测试桩/未迁移库）时
 *    允许回退至 KV；若 D1 发生瞬态运行错误则直接返回 `{ unavailable: true }`，禁止回退 KV 绕过锁。
 *
 * @module services/LoginLockoutService
 */

import { safeWaitUntil } from '../lib/async/wait-until.js';

export const LOGIN_LOCKOUT_CONFIG = Object.freeze({
  maxAttempts: 5,
  lockoutDuration: 15 * 60, // 秒
  windowDuration: 15 * 60, // 秒
});

function getRateLimitKv(env = null) {
  if (!env || typeof env !== 'object') return null;
  return env.RATE_LIMIT_KV || env.KV || null;
}

export function normalizeLockoutIdentifier(identifier) {
  return (
    String(identifier || '')
      .trim()
      .toLowerCase() || 'unknown'
  );
}

export function normalizeLockoutIp(ip) {
  return String(ip || '').trim() || 'unknown';
}

export function buildLockoutKey(ip, identifier) {
  return `login_lockout:${normalizeLockoutIp(ip)}:${normalizeLockoutIdentifier(identifier)}`;
}

function isMissingLoginLockoutsTableError(err) {
  const msg = String(err?.message || err || '');
  return /no such table:\s*login_lockouts|unexpected sql/i.test(msg);
}

function assertLockoutParams(params, argCount, fnName) {
  if (
    argCount > 1 ||
    !params ||
    typeof params !== 'object' ||
    Array.isArray(params) ||
    typeof params.get === 'function' ||
    typeof params.prepare === 'function' ||
    !Object.prototype.hasOwnProperty.call(params, 'identifier')
  ) {
    throw new TypeError(`${fnName} expects a single options object { env, ip, identifier, executionCtx }`);
  }
}

function resolveLockoutStores({ env = null, db = null, kv = null } = {}) {
  const envDb = env && typeof env === 'object' ? env.DB || null : null;
  const envKv = getRateLimitKv(env);

  const candidateDb = db || envDb || null;
  const candidateKv = kv || envKv || null;

  return {
    db: candidateDb && typeof candidateDb.prepare === 'function' ? candidateDb : null,
    kv: candidateKv && typeof candidateKv.get === 'function' ? candidateKv : null,
  };
}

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
 * 检查 (ip, identifier) 当前是否处于锁定状态。
 *
 * @param {Object} params
 * @param {Object} [params.env]
 * @param {Object} [params.db]
 * @param {Object} [params.kv]
 * @param {string} params.ip
 * @param {string} params.identifier
 * @param {number} [params.now]
 * @returns {Promise<{ locked: boolean, remaining: number, retryAfter: number, unavailable?: boolean }>}
 */
export async function checkLockout(params, ...extraArgs) {
  assertLockoutParams(params, 1 + extraArgs.length, 'checkLockout');
  const { env = null, db: explicitDb = null, kv: explicitKv = null, ip, identifier, now = Date.now() } = params;
  const { db, kv } = resolveLockoutStores({ env, db: explicitDb, kv: explicitKv });
  const key = buildLockoutKey(ip, identifier);
  const maxAttempts = LOGIN_LOCKOUT_CONFIG.maxAttempts;

  if (db) {
    try {
      const row = await db
        .prepare(
          'SELECT attempts, window_expires_at, locked_until FROM login_lockouts WHERE lock_key = ? LIMIT 1'
        )
        .bind(key)
        .first();

      if (!row) {
        return { locked: false, remaining: maxAttempts, retryAfter: 0 };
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
        return { locked: false, remaining: maxAttempts, retryAfter: 0 };
      }

      return {
        locked: false,
        remaining: Math.max(0, maxAttempts - attempts),
        retryAfter: 0,
      };
    } catch (err) {
      if (!isMissingLoginLockoutsTableError(err)) {
        console.error('[LoginLockout] D1 check error:', err?.message || err);
        return { locked: false, unavailable: true, remaining: 0, retryAfter: 0 };
      }
      if (!kv) {
        console.error('[LoginLockout] D1 table missing and KV unavailable:', err?.message || err);
        return { locked: false, unavailable: true, remaining: 0, retryAfter: 0 };
      }
    }
  }

  if (!kv) {
    return { locked: false, unavailable: true, remaining: 0, retryAfter: 0 };
  }

  try {
    const data = await kv.get(key, { type: 'json' });
    if (!data) {
      return { locked: false, remaining: maxAttempts, retryAfter: 0 };
    }

    const { attempts = 0, lockedUntil = null, windowExpiresAt = null } = data;
    if (lockedUntil && now < lockedUntil) {
      const retryAfter = Math.max(1, Math.ceil((lockedUntil - now) / 1000));
      return { locked: true, remaining: 0, retryAfter };
    }
    if ((lockedUntil && now >= lockedUntil) || (windowExpiresAt && now >= windowExpiresAt)) {
      return { locked: false, remaining: maxAttempts, retryAfter: 0 };
    }

    const remaining = Math.max(0, maxAttempts - Number(attempts || 0));
    return { locked: false, remaining, retryAfter: 0 };
  } catch (err) {
    console.error('[LoginLockout] KV check error:', err?.message || err);
    return { locked: false, unavailable: true, remaining: 0, retryAfter: 0 };
  }
}

/**
 * 原子记录一次认证/口令失败。
 *
 * @param {Object} params
 * @param {Object} [params.env]
 * @param {Object} [params.db]
 * @param {Object} [params.kv]
 * @param {string} params.ip
 * @param {string} params.identifier
 * @param {Object|null} [params.executionCtx]
 * @param {number} [params.now]
 * @returns {Promise<{ locked: boolean, remaining: number, retryAfter: number, unavailable?: boolean }>}
 */
export async function recordLockoutFailure(params, ...extraArgs) {
  assertLockoutParams(params, 1 + extraArgs.length, 'recordLockoutFailure');
  const {
    env = null,
    db: explicitDb = null,
    kv: explicitKv = null,
    ip,
    identifier,
    executionCtx = null,
    now = Date.now(),
  } = params;
  const { db, kv } = resolveLockoutStores({ env, db: explicitDb, kv: explicitKv });
  const key = buildLockoutKey(ip, identifier);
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
      if (!isMissingLoginLockoutsTableError(err)) {
        console.error('[LoginLockout] D1 record error:', err?.message || err);
        return { locked: false, unavailable: true, remaining: 0, retryAfter: 0 };
      }
      if (!kv) {
        console.error('[LoginLockout] D1 table missing and KV unavailable:', err?.message || err);
        return { locked: false, unavailable: true, remaining: 0, retryAfter: 0 };
      }
    }
  }

  if (!kv) {
    return { locked: false, unavailable: true, remaining: 0, retryAfter: 0 };
  }

  try {
    const data = await kv.get(key, { type: 'json' });
    let attempts = 1;
    let lockedUntil = null;
    let windowExpiresAt = now + windowMs;

    if (data) {
      if (data.lockedUntil && now < data.lockedUntil) {
        return {
          locked: true,
          remaining: 0,
          retryAfter: Math.max(1, Math.ceil((data.lockedUntil - now) / 1000)),
        };
      }
      if (
        (data.lockedUntil && now >= data.lockedUntil) ||
        (data.windowExpiresAt && now >= data.windowExpiresAt)
      ) {
        attempts = 1;
        windowExpiresAt = now + windowMs;
      } else {
        attempts = Number(data.attempts || 0) + 1;
        windowExpiresAt = Number(data.windowExpiresAt || 0) || now + windowMs;
      }
    }

    if (attempts >= maxAttempts) {
      lockedUntil = now + lockoutMs;
    }

    const newData = { attempts, lockedUntil, windowExpiresAt, lastAttempt: now };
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
    console.error('[LoginLockout] KV record error:', err?.message || err);
    return { locked: false, unavailable: true, remaining: 0, retryAfter: 0 };
  }
}

/**
 * 清除失败计数与锁定状态（认证/验证成功时调用）。
 *
 * @param {Object} params
 * @param {Object} [params.env]
 * @param {Object} [params.db]
 * @param {Object} [params.kv]
 * @param {string} params.ip
 * @param {string} params.identifier
 * @param {Object|null} [params.executionCtx]
 */
export async function clearLockoutFailures(params, ...extraArgs) {
  assertLockoutParams(params, 1 + extraArgs.length, 'clearLockoutFailures');
  const {
    env = null,
    db: explicitDb = null,
    kv: explicitKv = null,
    ip,
    identifier,
    executionCtx = null,
  } = params;
  const { db, kv } = resolveLockoutStores({ env, db: explicitDb, kv: explicitKv });
  const key = buildLockoutKey(ip, identifier);

  if (db) {
    try {
      await db.prepare('DELETE FROM login_lockouts WHERE lock_key = ?').bind(key).run();
      return;
    } catch (err) {
      if (!isMissingLoginLockoutsTableError(err)) {
        console.error('[LoginLockout] D1 clear error:', err?.message || err);
        return;
      }
    }
  }

  if (kv && typeof kv.delete === 'function') {
    try {
      const deletePromise = kv.delete(key);
      await runWithExecutionCtxWaitUntil(executionCtx, deletePromise, 'login-lockout-clear');
    } catch (err) {
      console.error('[LoginLockout] KV clear error:', err?.message || err);
    }
  }
}

export class LoginLockoutService {
  constructor({ env = null, db = null, kv = null, executionCtx = null } = {}) {
    this.env = env;
    this.db = db;
    this.kv = kv;
    this.executionCtx = executionCtx;
  }

  check({ ip, identifier, now } = {}) {
    return checkLockout({
      env: this.env,
      db: this.db,
      kv: this.kv,
      ip,
      identifier,
      now,
    });
  }

  recordFailure({ ip, identifier, executionCtx = this.executionCtx, now } = {}) {
    return recordLockoutFailure({
      env: this.env,
      db: this.db,
      kv: this.kv,
      ip,
      identifier,
      executionCtx,
      now,
    });
  }

  clear({ ip, identifier, executionCtx = this.executionCtx } = {}) {
    return clearLockoutFailures({
      env: this.env,
      db: this.db,
      kv: this.kv,
      ip,
      identifier,
      executionCtx,
    });
  }
}
