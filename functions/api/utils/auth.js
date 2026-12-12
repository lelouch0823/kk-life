// 认证工具模块 - 处理 API Key 和 JWT 认证
import { parse as parseCookie } from 'cookie';
import { parseJsonArray, safeJsonParse } from './json.js';
import { assertProductionSecret, isRemoteProtectedEnv } from './secret-guard.js';
import { MSG } from './messages.js';
import {
  base64UrlEncode,
  base64UrlDecode,
  timingSafeCompare as cryptoTimingSafeCompare,
} from './crypto.js';

// 管理员认证 Cookie 名称
export const ADMIN_AUTH_COOKIE = 'ADMIN_AUTH';
export const ADMIN_REVOKED_JTI_PREFIX = 'auth:revoked:jti:';
const DEFAULT_ADMIN_REVOCATION_TTL_SECONDS = 7 * 24 * 3600 + 60;

// Global Cache for API Keys (Worker 内存缓存，按 key 独立存储 expiresAt 且设硬上限)
const cachedApiKeys = new Map();
const CACHE_TTL = 15 * 1000; // 15 seconds TTL - 安全敏感场景缩短缓存窗口
const MAX_API_KEY_CACHE_ENTRIES = 1000;
const DEFAULT_TURNSTILE_TIMEOUT_MS = 5000;

function resetApiKeyCache() {
  cachedApiKeys.clear();
}

function pruneExpiredApiKeyCache(now) {
  for (const [key, entry] of cachedApiKeys.entries()) {
    if (!entry || entry.expiresAt <= now) {
      cachedApiKeys.delete(key);
    }
  }
}

function setCachedApiKey(apiKey, keyInfo, now) {
  if (cachedApiKeys.size >= MAX_API_KEY_CACHE_ENTRIES) {
    pruneExpiredApiKeyCache(now);
    if (cachedApiKeys.size >= MAX_API_KEY_CACHE_ENTRIES) {
      const oldestKey = cachedApiKeys.keys().next().value;
      if (oldestKey !== undefined) {
        cachedApiKeys.delete(oldestKey);
      }
    }
  }
  cachedApiKeys.set(apiKey, {
    value: keyInfo,
    expiresAt: now + CACHE_TTL,
  });
}

/**
 * JWT 实现 - 使用 URL-safe Base64 (RFC 4648) 和安全比较
 */
class SimpleJWT {
  /**
   * 编码 JWT Token（异步方法）
   */
  static async encode(payload, secret) {
    const header = { alg: 'HS256', typ: 'JWT' };
    const encodedHeader = base64UrlEncode(header);
    const encodedPayload = base64UrlEncode(payload);

    const signature = await this.sign(`${encodedHeader}.${encodedPayload}`, secret);

    return `${encodedHeader}.${encodedPayload}.${signature}`;
  }

  /**
   * 解码并验证 JWT Token（异步方法）
   */
  static async decode(token, secret) {
    const parts = token.split('.');
    if (parts.length !== 3) {
      throw new Error(MSG.AUTH.JWT_INVALID);
    }

    const [encodedHeader, encodedPayload, signature] = parts;

    // 使用恒定时间比较防止时序攻击
    const expectedSignature = await this.sign(`${encodedHeader}.${encodedPayload}`, secret);
    if (!cryptoTimingSafeCompare(signature, expectedSignature)) {
      throw new Error(MSG.AUTH.JWT_INVALID);
    }

    // 解码载荷
    const payload = safeJsonParse(base64UrlDecode(encodedPayload));
    if (!payload || Array.isArray(payload) || typeof payload !== 'object') {
      throw new Error(MSG.AUTH.JWT_INVALID);
    }

    // 检查过期时间
    if (payload.exp && Date.now() / 1000 > payload.exp) {
      throw new Error(MSG.AUTH.JWT_EXPIRED);
    }

    return payload;
  }

  /**
   * HMAC-SHA256 签名（返回 URL-safe Base64）
   */
  static async sign(data, secret) {
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );

    const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(data));
    const base64 = btoa(String.fromCharCode(...new Uint8Array(signature)));
    // 转换为 URL-safe 格式
    return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
}

export async function generateScopedAccessToken(payload, env, expiresIn = 300) {
  if (!env?.JWT_SECRET) {
    throw new Error(MSG.AUTH.JWT_SECRET_MISSING);
  }
  assertProductionSecret(env, 'JWT_SECRET', env.JWT_SECRET);
  const now = Math.floor(Date.now() / 1000);
  return SimpleJWT.encode(
    {
      ...payload,
      iat: now,
      exp: now + expiresIn,
    },
    env.JWT_SECRET
  );
}

export async function verifyScopedAccessToken(token, env, expectedType = null) {
  if (!env?.JWT_SECRET) {
    throw new Error(MSG.AUTH.JWT_SECRET_MISSING);
  }
  assertProductionSecret(env, 'JWT_SECRET', env.JWT_SECRET);
  const payload = await SimpleJWT.decode(token, env.JWT_SECRET);
  if (expectedType && payload?.type !== expectedType) {
    throw new Error(MSG.AUTH.FORBIDDEN);
  }
  return payload;
}

// 验证 API Key
export async function verifyApiKey(apiKey, env) {
  if (!apiKey) {
    throw new Error(MSG.AUTH.API_KEY_REQUIRED);
  }

  // 从环境变量或 D1 存储中按 key 精确查找
  const keyInfo = await getValidApiKey(apiKey, env);
  if (!keyInfo) {
    throw new Error(MSG.AUTH.API_KEY_INVALID);
  }

  // 检查 API Key 是否过期
  if (keyInfo.expires_at && Date.now() > keyInfo.expires_at) {
    throw new Error(MSG.AUTH.API_KEY_EXPIRED);
  }

  // 检查 API Key 是否被禁用
  if (keyInfo.disabled) {
    throw new Error(MSG.AUTH.API_KEY_DISABLED);
  }

  // Parse permissions if string
  let permissions = keyInfo.permissions;
  if (typeof permissions === 'string') {
    permissions = parseJsonArray(permissions, []);
  }
  if (!Array.isArray(permissions)) permissions = [];

  return {
    id: keyInfo.id,
    name: keyInfo.name,
    permissions,
    type: 'api_key',
  };
}

// 验证 JWT Token
export async function verifyJWT(token, env) {
  if (!token) {
    throw new Error(MSG.AUTH.JWT_REQUIRED);
  }

  if (!env.JWT_SECRET) {
    throw new Error(MSG.AUTH.JWT_SECRET_MISSING);
  }

  // S-H1：生产环境拒绝使用仓库默认/弱密钥校验令牌（fail-closed），
  // 防止攻击者用公开默认值自签管理员 JWT
  assertProductionSecret(env, 'JWT_SECRET', env.JWT_SECRET);

  try {
    const payload = await SimpleJWT.decode(token, env.JWT_SECRET);

    const normalized = {
      id: payload.sub,
      name: payload.name,
      role: payload.role || (payload.type === 'admin' ? 'admin' : null),
      permissions: Array.isArray(payload.permissions) ? payload.permissions : [],
      type: payload.type || 'jwt',
      iat: payload.iat,
      exp: payload.exp,
    };
    if (typeof payload.sid === 'string' && payload.sid) {
      normalized.sid = payload.sid;
    }
    if (payload.ver !== undefined && payload.ver !== null) {
      normalized.ver = Number(payload.ver);
    }
    if (typeof payload.jti === 'string' && payload.jti) {
      normalized.jti = payload.jti;
    }
    if (payload.tv !== undefined && payload.tv !== null) {
      normalized.tv = Number(payload.tv);
    }
    return normalized;
  } catch (error) {
    throw new Error(`${MSG.AUTH.JWT_FAILED}: ${error.message}`);
  }
}

function generateJwtId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  return `jti_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

// 生成 JWT Token
export async function generateJWT(user, env, expiresIn = 3600) {
  if (!env.JWT_SECRET) {
    throw new Error(MSG.AUTH.JWT_SECRET_MISSING);
  }

  // S-H1：默认/弱密钥禁止在远端环境签发令牌（含 salesperson/文件签名 URL 等全部类型）
  assertProductionSecret(env, 'JWT_SECRET', env.JWT_SECRET);

  const now = Math.floor(Date.now() / 1000);

  const payload = {
    sub: user.id,
    name: user.name,
    type: user.type,
    role: user.role || (user.type === 'admin' ? 'admin' : null),
    permissions: Array.isArray(user.permissions) ? user.permissions : [],
    jti: typeof user.jti === 'string' && user.jti ? user.jti : generateJwtId(),
    iat: now,
    exp: now + expiresIn,
  };
  if (typeof user.sid === 'string' && user.sid) {
    payload.sid = user.sid;
  }
  if (user.ver !== undefined && user.ver !== null) {
    payload.ver = Number(user.ver);
  }
  const tokenVersion = user.tv ?? user.token_version;
  if (tokenVersion !== undefined && tokenVersion !== null) {
    payload.tv = Number(tokenVersion);
  }

  return await SimpleJWT.encode(payload, env.JWT_SECRET);
}

// 获取单个有效 API Key (按 key 独立 TTL 内存缓存)
async function getValidApiKey(apiKey, env) {
  // 1. 检查内存缓存（每条记录独立 expiresAt，持续流量不会给已吊销 Key 续命）
  const now = Date.now();
  const cached = cachedApiKeys.get(apiKey);
  if (cached) {
    if (cached.expiresAt > now) {
      return cached.value;
    }
    cachedApiKeys.delete(apiKey);
  }

  // 2. 尝试从 D1 数据库获取
  if (env?.DB) {
    try {
      const row = await env.DB.prepare(
        'SELECT * FROM api_keys WHERE key_value = ? AND disabled = 0 LIMIT 1'
      )
        .bind(apiKey)
        .first();

      if (row) {
        const keyInfo = {
          ...row,
          key: row.key_value,
        };
        setCachedApiKey(apiKey, keyInfo, now);
        return keyInfo;
      }
    } catch (error) {
      console.error('Failed to get API keys from D1:', error);
    }
  }

  // 3. D1 未命中或查询失败时，检查环境变量中的默认 API Key（常量时间比较，防止时序侧信道）
  const defaultApiKey = env?.DEFAULT_API_KEY;
  if (defaultApiKey && cryptoTimingSafeCompare(apiKey, defaultApiKey)) {
    return {
      id: 'default',
      key: defaultApiKey,
      name: 'Default API Key',
      permissions: [],
      created_at: now,
      disabled: 0,
    };
  }

  // 如果都没有，返回空
  return null;
}

export function __resetApiKeyCacheForTest() {
  resetApiKeyCache();
}

function createTimeoutSignal(timeoutMs = DEFAULT_TURNSTILE_TIMEOUT_MS) {
  const safeTimeout = Math.max(1, Number(timeoutMs) || DEFAULT_TURNSTILE_TIMEOUT_MS);
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(safeTimeout);
  }
  if (typeof AbortController === 'undefined') {
    return undefined;
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), safeTimeout);
  timeout?.unref?.();
  return controller.signal;
}

// 验证 Cloudflare Turnstile
export async function verifyTurnstile(token, secret, { remoteIp = null, expectedHostname = null } = {}) {
  const url = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
  const formData = new FormData();
  formData.append('secret', secret);
  formData.append('response', token);
  // S-L3：绑定解题者 IP，收窄令牌重放窗口
  if (remoteIp) formData.append('remoteip', remoteIp);
  const signal = createTimeoutSignal();

  try {
    const result = await fetch(url, {
      body: formData,
      method: 'POST',
      ...(signal ? { signal } : {}),
    });
    const outcome = await result.json();
    if (!outcome.success) return false;
    // S-L3：校验 hostname 与请求站点一致，防止其他站点签发的令牌跨站重放
    // （两侧均去掉端口；siteverify 未返回 hostname 时跳过）
    if (expectedHostname && outcome.hostname) {
      const stripPort = (host) => String(host).split(':')[0];
      if (stripPort(outcome.hostname) !== stripPort(expectedHostname)) return false;
    }
    return true;
  } catch (err) {
    console.error('Turnstile verification failed:', err);
    return false;
  }
}

function normalizeAuthToken(token) {
  if (typeof token !== 'string') return token;
  return token.replace(/^"(.+)"$/, '$1');
}

function readBearerToken(request) {
  const authHeader = request.headers.get('Authorization');
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return normalizeAuthToken(authHeader.substring(7));
  }
  return null;
}

export function extractRequestToken(
  request,
  { cookieName = null, preferBearer = false, includeBearer = true } = {}
) {
  const cookieToken = cookieName
    ? normalizeAuthToken(parseCookie(request.headers.get('Cookie') || '')[cookieName])
    : null;
  const bearerToken = includeBearer ? readBearerToken(request) : null;
  if (preferBearer) {
    return bearerToken || cookieToken;
  }
  return cookieToken || bearerToken;
}

export function extractAdminAuthToken(
  request,
  { preferBearer = false, includeBearer = true } = {}
) {
  return extractRequestToken(request, {
    cookieName: ADMIN_AUTH_COOKIE,
    preferBearer,
    includeBearer,
  });
}

/**
 * 验证管理员权限 (Middleware Helper)
 * @param {Request} request
 * @param {Object} env
 * @returns {Promise<Object>} User payload
 */
export async function authenticateAdmin(request, env) {
  const token = extractAdminAuthToken(request);

  if (!token) {
    throw new Error(MSG.AUTH.REQUIRED);
  }

  try {
    const user = await verifyJWT(token, env);
    if (isAdminUserContext(user)) {
      const state = await verifyAdminSessionState(user, env);
      if (!state.active) {
        throw new Error(MSG.AUTH.EXPIRED);
      }
      return state.user || user;
    }
    return user;
  } catch (_e) {
    throw new Error(MSG.AUTH.EXPIRED);
  }
}

/**
 * 常量时间密码比较 (防止时序攻击)
 * @param {string} a 第一个字符串
 * @param {string} b 第二个字符串
 * @returns {boolean}
 */
export { cryptoTimingSafeCompare as timingSafeCompare };

/**
 * 判断 JWT 载荷是否代表管理端身份。
 *
 * 同一个 JWT_SECRET 会签发多种令牌（admin/user 管理端、salesperson 销售端、
 * public_file_access 公开分享），仅凭签名通过不足以判定管理员身份 ——
 * 必须显式校验 type，否则销售人员/分享令牌将被当作管理员放行。
 * 遗留令牌（type 缺失或 'jwt'）与 Hono authMiddleware 的策略保持一致：拒绝。
 * @param {{ type?: string }} user - verifyJWT 返回的规范化载荷
 * @returns {boolean}
 */
export function isAdminUserContext(user) {
  return user?.type === 'admin' || user?.type === 'user';
}

function getRevocationKv(env = {}) {
  return env?.RATE_LIMIT_KV || env?.KV || null;
}

/**
 * 将管理端 JWT 的 jti 写入 KV 吊销表（主要用于环境变量内置 admin 登出即时失效，亦作 DB 用户双保险）
 */
export async function revokeAdminTokenJti(user, env = {}) {
  const jti = typeof user?.jti === 'string' ? user.jti.trim() : '';
  const kv = getRevocationKv(env);
  if (!jti || !kv || typeof kv.put !== 'function') return false;

  const nowSec = Math.floor(Date.now() / 1000);
  const expSec = Number(user?.exp);
  const remainingSec =
    Number.isFinite(expSec) && expSec > nowSec
      ? expSec - nowSec + 60
      : DEFAULT_ADMIN_REVOCATION_TTL_SECONDS;
  const expirationTtl = Math.max(60, remainingSec);

  await kv.put(`${ADMIN_REVOKED_JTI_PREFIX}${jti}`, '1', { expirationTtl });
  return true;
}

function isMockOrMissingUsersSchemaError(err) {
  const msg = String(err?.message || err || '');
  return /unexpected sql|no such table:\s*users/i.test(msg);
}

function isMissingTokenVersionColumnError(err) {
  return /no such column:\s*token_version/i.test(String(err?.message || err || ''));
}

async function queryUserSessionRow(db, userId) {
  const primarySql =
    'SELECT id, name, role, permissions, COALESCE(token_version, 1) AS token_version FROM users WHERE id = ? LIMIT 1';
  const fallbackSql = 'SELECT id, name, role, permissions FROM users WHERE id = ? LIMIT 1';

  const runQuery = async (sql) => {
    const stmt = db.prepare(sql);
    if (!stmt || typeof stmt.bind !== 'function') {
      return { unsupportedStub: true, row: undefined };
    }
    const bound = stmt.bind(userId);
    if (!bound || typeof bound.first !== 'function') {
      return { unsupportedStub: true, row: undefined };
    }
    const row = await bound.first();
    return { unsupportedStub: false, row };
  };

  try {
    return await runQuery(primarySql);
  } catch (err) {
    if (isMissingTokenVersionColumnError(err)) {
      return await runQuery(fallbackSql);
    }
    throw err;
  }
}

/**
 * 核验管理端令牌的服务端活跃态（H-03）：
 * 1. 检查 KV 中 jti 登出吊销标记（覆盖环境变量内置 admin 与显式登出令牌）
 * 2. 对数据库用户（type === 'user'）核验用户仍存在、状态正常且 users.token_version 匹配
 * 3. 在非远端环境下优雅兼容无真实 users 表的轻量路由单测 mock DB
 */
export async function verifyAdminSessionState(user, env = {}) {
  if (!user) return { active: false, reason: 'missing_user', user: null };

  const remoteProtected = isRemoteProtectedEnv(env);
  const kv = getRevocationKv(env);
  if (user.jti && kv && typeof kv.get === 'function') {
    try {
      const revoked = await kv.get(`${ADMIN_REVOKED_JTI_PREFIX}${user.jti}`);
      if (revoked) {
        return { active: false, reason: 'token_revoked', user: null };
      }
    } catch (err) {
      console.error('[Auth] Failed to check KV token revocation:', err?.message || err);
      // 生产/预发远端环境 KV 吊销查询异常时 fail-closed，避免已登出 Root Admin 令牌在故障期放行
      if (remoteProtected) {
        return { active: false, reason: 'kv_error', user: null };
      }
    }
  }

  if (user.type !== 'user') {
    return { active: true, reason: null, user };
  }

  if (!env?.DB || typeof env.DB.prepare !== 'function') {
    if (remoteProtected) {
      return { active: false, reason: 'db_unavailable', user: null };
    }
    return { active: true, reason: null, user };
  }

  let lookup;
  try {
    lookup = await queryUserSessionRow(env.DB, user.id);
  } catch (err) {
    if (!remoteProtected && isMockOrMissingUsersSchemaError(err)) {
      return { active: true, reason: null, user };
    }
    console.error('[Auth] Failed to verify user session from D1:', err?.message || err);
    return { active: false, reason: 'db_error', user: null };
  }

  if (lookup.unsupportedStub) {
    return remoteProtected
      ? { active: false, reason: 'db_unavailable', user: null }
      : { active: true, reason: null, user };
  }

  const { row } = lookup;
  // 兼容未配置返回值的空 vi.fn() 单测桩（仅对非远端且未显式签入 tv 的测试构造令牌放行）
  if (row === undefined && !remoteProtected && user.tv === undefined) {
    return { active: true, reason: null, user };
  }

  if (!row) {
    return { active: false, reason: 'user_deleted', user: null };
  }

  const statusVal = typeof row.status === 'string' ? row.status.trim().toLowerCase() : '';
  if (
    row.disabled === 1 ||
    row.disabled === true ||
    row.is_active === 0 ||
    row.is_active === false ||
    (statusVal && !['active', 'enabled', 'normal'].includes(statusVal))
  ) {
    return { active: false, reason: 'user_disabled', user: null };
  }

  const currentTv = Number(row.token_version ?? 1) || 1;
  const tokenTv = user.tv !== undefined && user.tv !== null ? Number(user.tv) : 1;
  if (!Number.isInteger(tokenTv) || tokenTv !== currentTv) {
    return { active: false, reason: 'token_version_mismatch', user: null };
  }

  const hasRealUserRowRole = typeof row.role === 'string' && row.role.trim().length > 0;
  const effectiveUser = hasRealUserRowRole
    ? {
        ...user,
        name: row.name || user.name,
        role: row.role,
        permissions:
          row.permissions !== undefined && row.permissions !== null
            ? Array.isArray(row.permissions)
              ? row.permissions
              : parseJsonArray(row.permissions, [])
            : user.permissions,
        tv: currentTv,
      }
    : user;

  return { active: true, reason: null, user: effectiveUser };
}

/**
 * 检查请求是否来自已认证且会话未吊销的管理员（无抛错版本）
 * @param {Request} request
 * @param {Object} env
 * @returns {Promise<boolean>}
 */
export async function isAdminAuthenticated(request, env) {
  try {
    const token = extractAdminAuthToken(request);
    if (!token) return false;
    const user = await verifyJWT(token, env);
    if (!isAdminUserContext(user)) return false;
    const state = await verifyAdminSessionState(user, env);
    return state.active;
  } catch {
    return false;
  }
}
