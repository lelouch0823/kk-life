/**
 * 认证辅助函数
 * 提取自 v1/auth.js 和 sales/auth.js 的重复逻辑
 * @module lib/hono/_shared/auth-helpers
 */

import {
  assertProductionSecret,
  isRemoteProtectedEnv,
  isTurnstileExplicitlyDisabled,
} from '../../../api/utils/secret-guard.js';
import { maskPartialValue } from '../../../api/utils/sanitize.js';
import { isWithinConcurrentRefreshGraceWindow } from '../../../services/AuthSessionService.js';

import {
  generateJWT,
  MSG,
  hashPassword,
  verifyPassword,
  performDummyPasswordVerify,
  passwordHashNeedsMigration,
  timingSafeCompare,
  verifyTurnstile,
} from '../../../_shared/utils.js';
import { parseJsonArray } from '../../../api/utils/json.js';
import {
  checkLockout,
  recordLockoutFailure,
  clearLockoutFailures,
} from '../../../services/LoginLockoutService.js';
import { formatRetryAfter, resolveRequestIp } from '../middleware/rateLimit.js';
import { setCookie } from 'hono/cookie';
import { scheduleAuditEvent } from './audit-helpers.js';
import {
  SalesSessionRepository,
  generateSalesRefreshToken,
  hashSalesRefreshToken,
} from '../../../repositories/SalesSessionRepository.js';

// ============================
// Cookie 常量（双令牌有状态会话）
// ============================
export const SALES_TOKEN_COOKIE = 'sales_token';
export const SALES_REFRESH_COOKIE = 'sales_refresh';
export const SALES_ACCESS_MAX_AGE = 15 * 60; // 15 分钟短效 Access JWT
export const SALES_REFRESH_MAX_AGE = 14 * 24 * 3600; // 14 天可轮换 Refresh Session
/** @deprecated 向后兼容旧导出名，现指向短效 Access 生命周期 */
export const SALES_COOKIE_MAX_AGE = SALES_ACCESS_MAX_AGE;

/**
 * 获取请求的 IP 地址
 * @param {Object} c - Hono context
 * @returns {string}
 */
function getClientIp(c) {
  return resolveRequestIp(c.req);
}

/**
 * 获取 KV 实例（兼容不同绑定名）
 * @param {Object} env
 * @returns {Object}
 */
function getKV(env) {
  return env.RATE_LIMIT_KV || env.KV;
}

function serviceUnavailableResponse(c, errorMessage = MSG.AUTH.VERIFY_FAILED) {
  return c.json(
    {
      success: false,
      error: errorMessage,
    },
    503
  );
}

function normalizeLockoutAuditContext(options = {}) {
  const domain = options.domain || 'sales-auth';
  const actionPrefix = options.actionPrefix || (domain === 'v1-auth' ? 'admin.auth' : 'sales.auth');
  const targetType = options.targetType || (domain === 'v1-auth' ? 'user' : 'salesperson');
  return { domain, actionPrefix, targetType };
}

/**
 * 检查登录限流，如果被锁定则返回 429 响应对象，否则返回 null
 * 优先走 D1 原子 `login_lockouts`，回退 KV；写入审计的 identifier 统一脱敏。
 *
 * @param {Object} c - Hono context
 * @param {string} identifier - 用户标识（username / phone / accessToken）
 * @param {{ domain?: string, actionPrefix?: string, targetType?: string }} [auditOptions]
 * @returns {Promise<Response|null>}
 */
export async function checkAndRespondLockout(c, identifier, auditOptions = {}) {
  const ip = getClientIp(c);
  const maskedIdentifier = maskPartialValue(String(identifier || ''));
  const { domain, actionPrefix, targetType } = normalizeLockoutAuditContext(auditOptions);

  const lockoutStatus = await checkLockout({ env: c.env, ip, identifier });
  if (lockoutStatus.unavailable) {
    return serviceUnavailableResponse(c, MSG.AUTH.VERIFY_FAILED);
  }
  if (lockoutStatus.locked) {
    scheduleAuditEvent(c, {
      domain,
      action: `${actionPrefix}.locked`,
      result: 'denied',
      severity: 'high',
      targetType,
      targetId: maskedIdentifier,
      target_label: maskedIdentifier,
      summary: `Locked login attempt for ${maskedIdentifier}`,
      metadata: { retryAfter: lockoutStatus.retryAfter },
    });
    return c.json(
      {
        success: false,
        error: MSG.AUTH.ACCOUNT_LOCKED.replace(
          '{time}',
          formatRetryAfter(lockoutStatus.retryAfter)
        ),
        retryAfter: lockoutStatus.retryAfter,
      },
      429,
      { 'Retry-After': String(lockoutStatus.retryAfter) }
    );
  }
  return null;
}

function getSafeExecutionCtx(c) {
  try {
    return c?.executionCtx || null;
  } catch {
    return null;
  }
}

export async function handleLoginFailure(
  c,
  identifier,
  errorMsg = MSG.AUTH.INVALID_CREDENTIALS,
  auditOptions = {}
) {
  const ip = getClientIp(c);
  const maskedIdentifier = maskPartialValue(String(identifier || ''));
  const { domain, actionPrefix, targetType } = normalizeLockoutAuditContext(auditOptions);

  const failureResult = await recordLockoutFailure({
    env: c.env,
    ip,
    identifier,
    executionCtx: getSafeExecutionCtx(c),
  });
  if (failureResult.unavailable) {
    return serviceUnavailableResponse(c, MSG.AUTH.VERIFY_FAILED);
  }

  if (failureResult.locked) {
    scheduleAuditEvent(c, {
      domain,
      action: `${actionPrefix}.locked`,
      result: 'failed',
      severity: 'high',
      targetType,
      targetId: maskedIdentifier,
      target_label: maskedIdentifier,
      summary: `Locked login after failures for ${maskedIdentifier}`,
      metadata: { retryAfter: failureResult.retryAfter },
    });
    return c.json(
      {
        success: false,
        error: MSG.AUTH.ACCOUNT_LOCKED.replace(
          '{time}',
          formatRetryAfter(failureResult.retryAfter)
        ),
        retryAfter: failureResult.retryAfter,
      },
      429,
      { 'Retry-After': String(failureResult.retryAfter) }
    );
  }

  scheduleAuditEvent(c, {
    domain,
    action: `${actionPrefix}.failed`,
    result: 'failed',
    severity: 'high',
    targetType,
    targetId: maskedIdentifier,
    target_label: maskedIdentifier,
    summary: `Failed login for ${maskedIdentifier}`,
    metadata: { remaining: failureResult.remaining },
  });

  return c.json({ success: false, error: errorMsg, remaining: failureResult.remaining }, 401);
}

/**
 * 清除登录失败记录
 * @param {Object} c - Hono context
 * @param {string} identifier - 用户标识
 */
export async function clearFailures(c, identifier) {
  const kv = getKV(c.env);
  const ip = getClientIp(c);
  if (!kv && !c.env?.DB) return;
  await clearLockoutFailures({
    env: c.env,
    ip,
    identifier,
    executionCtx: getSafeExecutionCtx(c),
  });
}

/**
 * 根据 User-Agent 提炼人类可读设备标识（供活跃设备管理展示）
 * @param {string} userAgent
 * @returns {string}
 */
export function deriveDeviceLabel(userAgent = '') {
  const ua = String(userAgent || '');
  let os = 'Unknown Device';
  if (/iPhone/i.test(ua)) os = 'iPhone';
  else if (/iPad/i.test(ua)) os = 'iPad';
  else if (/Android/i.test(ua)) os = 'Android';
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
  else if (/Windows/i.test(ua)) os = 'Windows';
  else if (/Linux/i.test(ua)) os = 'Linux';

  let client = 'Browser';
  if (/MicroMessenger/i.test(ua)) client = 'WeChat';
  else if (/Edg\//i.test(ua)) client = 'Edge';
  else if (/CriOS|Chrome\//i.test(ua)) client = 'Chrome';
  else if (/Firefox|FxiOS/i.test(ua)) client = 'Firefox';
  else if (/Safari\//i.test(ua)) client = 'Safari';

  return `${os} · ${client}`;
}

/**
 * 全站统一 Turnstile 人机校验（配置了 TURNSTILE_SECRET_KEY 时强制校验；远端受保护环境 production/preview 缺失密钥 fail-closed）
 * @param {Object} c - Hono context
 * @param {string} [turnstileToken]
 * @returns {Promise<Response|null>}
 */
export async function verifyTurnstileIfRequired(c, turnstileToken) {
  const { env } = c;
  if (isTurnstileExplicitlyDisabled(env)) {
    return null;
  }
  const turnstileSecret = String(env?.TURNSTILE_SECRET_KEY || '').trim();
  if (isRemoteProtectedEnv(env) && !turnstileSecret) {
    return c.json({ success: false, error: MSG.AUTH.VERIFY_ERROR }, 503);
  }
  if (turnstileSecret) {
    if (!turnstileToken) {
      return c.json({ success: false, error: MSG.AUTH.VERIFY_FAILED }, 400);
    }
    const isValid = await verifyTurnstile(turnstileToken, turnstileSecret, {
      remoteIp: c.req.header('CF-Connecting-IP') || null,
      expectedHostname: c.req.header('Host') || null,
    });
    if (!isValid) {
      return c.json({ success: false, error: MSG.AUTH.VERIFY_FAILED }, 400);
    }
  }
  return null;
}

export const verifySalesTurnstileIfRequired = verifyTurnstileIfRequired;

/**
 * 设置销售端短效 Access JWT Cookie（Path=/ 覆盖 /api/sales 与私有商品图 /file/:id）
 */
function setSalesAccessCookie(c, token) {
  const isSecure = c.req.url.startsWith('https://');
  setCookie(c, SALES_TOKEN_COOKIE, token, {
    httpOnly: true,
    secure: isSecure,
    sameSite: 'Lax',
    maxAge: SALES_ACCESS_MAX_AGE,
    path: '/',
  });
}

/**
 * 设置销售端高严格度 Refresh Cookie（SameSite=Strict 且仅限 /api/sales/auth 发送）
 */
function setSalesRefreshCookie(c, refreshToken) {
  const isSecure = c.req.url.startsWith('https://');
  setCookie(c, SALES_REFRESH_COOKIE, refreshToken, {
    httpOnly: true,
    secure: isSecure,
    sameSite: 'Strict',
    maxAge: SALES_REFRESH_MAX_AGE,
    path: '/api/sales/auth',
  });
}

/**
 * 清理全部销售端认证 Cookie（含历史 /api/sales 路径兜底）
 */
export function clearSalesSessionCookies(c) {
  const isSecure = c.req.url.startsWith('https://');
  setCookie(c, SALES_TOKEN_COOKIE, '', {
    httpOnly: true,
    secure: isSecure,
    sameSite: 'Lax',
    maxAge: 0,
    path: '/',
  });
  setCookie(c, SALES_TOKEN_COOKIE, '', {
    httpOnly: true,
    secure: isSecure,
    sameSite: 'Lax',
    maxAge: 0,
    path: '/api/sales',
  });
  setCookie(c, SALES_REFRESH_COOKIE, '', {
    httpOnly: true,
    secure: isSecure,
    sameSite: 'Strict',
    maxAge: 0,
    path: '/api/sales/auth',
  });
}

function resolveRefreshPepper(env) {
  return env?.PASSWORD_PEPPER || env?.JWT_SECRET || '';
}

/**
 * 签发全新的有状态销售端双令牌会话（Access JWT 15m + Refresh 哈希落 D1 14d）
 * @param {Object} c - Hono context
 * @param {Object} salesperson - { id, name, token_version }
 * @returns {Promise<{ accessToken: string, session: Object, expiresIn: number }>}
 */
export async function issueSalesSession(c, salesperson) {
  const { env } = c;
  const tokenVersion = Number(salesperson.token_version ?? 1) || 1;
  const ipAddress = getClientIp(c);
  const userAgent = getUserAgent(c);
  const deviceLabel = deriveDeviceLabel(userAgent);
  const rawRefreshToken = generateSalesRefreshToken();
  const refreshTokenHash = await hashSalesRefreshToken(rawRefreshToken, resolveRefreshPepper(env));
  const expiresAt = Date.now() + SALES_REFRESH_MAX_AGE * 1000;

  const sessionRepo = new SalesSessionRepository(env.DB);
  const session = await sessionRepo.create({
    salespersonId: salesperson.id,
    refreshTokenHash,
    tokenVersion,
    deviceLabel,
    userAgent,
    ipAddress,
    expiresAt,
  });

  const accessToken = await generateJWT(
    {
      id: salesperson.id,
      name: salesperson.name,
      type: 'salesperson',
      sid: session.id,
      ver: tokenVersion,
    },
    env,
    SALES_ACCESS_MAX_AGE
  );

  setSalesAccessCookie(c, accessToken);
  setSalesRefreshCookie(c, rawRefreshToken);

  return {
    accessToken,
    session,
    expiresIn: SALES_ACCESS_MAX_AGE,
  };
}

/**
 * 轮换销售端 Refresh 会话；若检测到已轮换或已吊销令牌被重放，立即按 family_id 整家族熔断
 * @param {Object} c - Hono context
 * @param {string} rawRefreshToken
 */
export async function rotateSalesSession(c, rawRefreshToken) {
  const { env } = c;
  const sessionRepo = new SalesSessionRepository(env.DB);
  const refreshTokenHash = await hashSalesRefreshToken(rawRefreshToken, resolveRefreshPepper(env));
  const existing = await sessionRepo.findByRefreshHash(refreshTokenHash);

  if (!existing) {
    clearSalesSessionCookies(c);
    return { ok: false, reason: 'not_found' };
  }

  // 重放检测 + 5 秒同源并发宽限窗（避免多标签并发刷新误杀合法会话）
  const ipAddress = getClientIp(c);
  const userAgent = getUserAgent(c);
  const deviceLabel = deriveDeviceLabel(userAgent);

  if (existing.rotated_at || existing.revoked_at) {
    if (
      isWithinConcurrentRefreshGraceWindow(existing, {
        ipAddress,
        userAgent,
        deviceLabel,
        nowMs: Date.now(),
      })
    ) {
      return {
        ok: false,
        reason: 'concurrent_refresh',
        retryable: true,
        salespersonId: existing.salesperson_id,
        familyId: existing.family_id,
        sessionId: existing.id,
        replacedBySessionId: existing.replaced_by_session_id,
      };
    }
    await sessionRepo.revokeFamily(existing.family_id, 'reuse_detected');
    clearSalesSessionCookies(c);
    return {
      ok: false,
      reason: 'reuse_detected',
      salespersonId: existing.salesperson_id,
      familyId: existing.family_id,
      sessionId: existing.id,
    };
  }

  if (Number(existing.expires_at) <= Date.now()) {
    await sessionRepo.revokeById(existing.id, existing.salesperson_id, 'expired');
    clearSalesSessionCookies(c);
    return { ok: false, reason: 'expired', salespersonId: existing.salesperson_id };
  }

  const salesperson = await env.DB.prepare(
    `SELECT id, name, store, phone, is_active, COALESCE(token_version, 1) AS token_version
     FROM salespersons
     WHERE id = ?
     LIMIT 1`
  )
    .bind(existing.salesperson_id)
    .first();

  if (!salesperson || !salesperson.is_active) {
    await sessionRepo.revokeFamily(existing.family_id, 'account_disabled');
    clearSalesSessionCookies(c);
    return { ok: false, reason: 'disabled', salespersonId: existing.salesperson_id };
  }

  const currentVersion = Number(salesperson.token_version || 1);
  if (currentVersion !== Number(existing.token_version || 1)) {
    await sessionRepo.revokeFamily(existing.family_id, 'version_mismatch');
    clearSalesSessionCookies(c);
    return { ok: false, reason: 'version_mismatch', salespersonId: salesperson.id };
  }

  const nextRawRefreshToken = generateSalesRefreshToken();
  const nextRefreshTokenHash = await hashSalesRefreshToken(
    nextRawRefreshToken,
    resolveRefreshPepper(env)
  );
  const nextExpiresAt = Date.now() + SALES_REFRESH_MAX_AGE * 1000;

  const rotation = await sessionRepo.rotate({
    previousSessionId: existing.id,
    familyId: existing.family_id,
    salespersonId: salesperson.id,
    nextRefreshTokenHash,
    tokenVersion: currentVersion,
    deviceLabel,
    userAgent,
    ipAddress,
    expiresAt: nextExpiresAt,
  });

  if (!rotation.rotated) {
    const latest = await sessionRepo.findByRefreshHash(existing.refresh_token_hash);
    if (
      isWithinConcurrentRefreshGraceWindow(latest, {
        ipAddress,
        userAgent,
        deviceLabel,
        nowMs: Date.now(),
      })
    ) {
      return {
        ok: false,
        reason: 'concurrent_refresh',
        retryable: true,
        salespersonId: salesperson.id,
        familyId: existing.family_id,
        sessionId: existing.id,
        replacedBySessionId: latest.replaced_by_session_id,
      };
    }
    await sessionRepo.revokeFamily(existing.family_id, 'reuse_detected');
    clearSalesSessionCookies(c);
    return {
      ok: false,
      reason: 'reuse_detected',
      salespersonId: salesperson.id,
      familyId: existing.family_id,
      sessionId: existing.id,
    };
  }

  const accessToken = await generateJWT(
    {
      id: salesperson.id,
      name: salesperson.name,
      type: 'salesperson',
      sid: rotation.session.id,
      ver: currentVersion,
    },
    env,
    SALES_ACCESS_MAX_AGE
  );

  setSalesAccessCookie(c, accessToken);
  setSalesRefreshCookie(c, nextRawRefreshToken);

  return {
    ok: true,
    salesperson: {
      id: salesperson.id,
      name: salesperson.name,
      store: salesperson.store,
      phone: salesperson.phone,
    },
    session: rotation.session,
    accessToken,
    expiresIn: SALES_ACCESS_MAX_AGE,
  };
}

/**
 * 兼容导出：生成销售端会话并返回短效 Access JWT
 */
export async function generateSalesToken(c, salesperson) {
  const issued = await issueSalesSession(c, salesperson);
  return issued.accessToken;
}

/**
 * 认证管理端用户 (Root Admin + DB Users)
 * 提取自 v1/auth.js 的重复认证逻辑
 * @param {Object} env - Cloudflare env
 * @param {string} username
 * @param {string} password
 * @returns {Promise<Object|null>} 用户对象或 null
 */
export async function authenticateAdminUser(env, username, password) {
  assertProductionSecret(env, 'BASIC_PASS', env.BASIC_PASS, { minLength: 10 });
  if (isRemoteProtectedEnv(env) && !env.PASSWORD_PEPPER && env.JWT_SECRET) {
    console.error('[Security] PASSWORD_PEPPER 未配置，口令哈希正在回退使用 JWT_SECRET 作为 pepper');
  }

  // 1. 检查 Root Admin（常量时间比较，防止时序侧信道探测超级用户口令）
  if (
    env.BASIC_USER &&
    env.BASIC_PASS &&
    timingSafeCompare(String(username), String(env.BASIC_USER)) &&
    timingSafeCompare(String(password), String(env.BASIC_PASS))
  ) {
    return {
      id: username,
      name: 'Administrator',
      type: 'admin',
      role: 'admin',
      permissions: ['admin:full'],
      tv: 1,
    };
  }

  // 2. 查询数据库用户（补齐 is_active 校验，兼容轻量测试表）
  let dbUser;
  try {
    dbUser = await env.DB.prepare(
      'SELECT id, password_hash, name, role, permissions, is_active, COALESCE(token_version, 1) AS token_version FROM users WHERE username = ?'
    )
      .bind(username)
      .first();
  } catch (err) {
    if (!/no such column:\s*(token_version|is_active)/i.test(String(err?.message || err || ''))) {
      throw err;
    }
    dbUser = await env.DB.prepare(
      'SELECT id, password_hash, name, role, permissions FROM users WHERE username = ?'
    )
      .bind(username)
      .first();
  }

  const pepper = env.PASSWORD_PEPPER || env.JWT_SECRET;
  if (!dbUser) {
    await performDummyPasswordVerify(String(password || ''), pepper);
    return null;
  }

  // 3. 恒时顺序：先验证密码，再校验 is_active，防未认证枚举禁用账号
  // M09: 优先使用专用 PASSWORD_PEPPER，回退到 JWT_SECRET
  const passwordMatches = await verifyPassword(password, dbUser.password_hash, pepper);
  if (!passwordMatches) return null;

  if (dbUser.is_active === 0 || dbUser.is_active === false) {
    return null;
  }

  if (passwordHashNeedsMigration(dbUser.password_hash)) {
    const upgradedHash = await hashPassword(password, pepper);
    await env.DB.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?')
      .bind(upgradedHash, Date.now(), dbUser.id)
      .run();
  }

  return {
    id: dbUser.id,
    name: dbUser.name,
    type: 'user',
    role: dbUser.role,
    permissions: parseJsonArray(dbUser.permissions, []),
    tv: Number(dbUser.token_version ?? 1) || 1,
  };
}

/**
 * 获取客户端 User-Agent
 * @param {Object} c - Hono context
 * @returns {string}
 */
export function getUserAgent(c) {
  return c.req.header('User-Agent') || 'Unknown';
}

/**
 * 获取客户端 IP（公开版本，供路由使用）
 * @param {Object} c - Hono context
 * @returns {string}
 */
export { getClientIp };
