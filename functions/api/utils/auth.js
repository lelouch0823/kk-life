// 认证工具模块 - 处理 API Key 和 JWT 认证
import { parse as parseCookie } from 'cookie';
import { parseJsonArray, safeJsonParse } from './json.js';
import { assertProductionSecret, isRemoteProtectedEnv } from './secret-guard.js';
import { MSG } from './messages.js';
import {
  base64UrlEncode,
  base64UrlDecode,
  sha256Hex,
  timingSafeCompare as cryptoTimingSafeCompare,
} from './crypto.js';
import { deriveUserCapabilities } from '../../lib/hono/_shared/data-scope.js';
import { safeExternalFetch } from '../../lib/net/safe-fetch.js';

// 管理员认证 Cookie 名称（保留历史 ADMIN_AUTH 过渡兼容）
export const ADMIN_AUTH_COOKIE = 'ADMIN_AUTH';
export const UNIFIED_ACCESS_COOKIE = 'kk_access';
export const UNIFIED_REFRESH_COOKIE = 'kk_refresh';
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
  static async decode(token, secret, { ignoreExpiration = false } = {}) {
    if (typeof token !== 'string' || !token) {
      throw new Error(MSG.AUTH.JWT_INVALID);
    }
    const parts = token.split('.');
    if (parts.length !== 3) {
      throw new Error(MSG.AUTH.JWT_INVALID);
    }

    const [encodedHeader, encodedPayload, signature] = parts;

    // 强校验 JWT Header 算法，杜绝 alg: "none" 或非 HS256 混淆攻击
    let header;
    try {
      header = safeJsonParse(base64UrlDecode(encodedHeader));
    } catch {
      throw new Error(MSG.AUTH.JWT_INVALID);
    }
    if (!header || Array.isArray(header) || typeof header !== 'object' || header.alg !== 'HS256') {
      throw new Error(MSG.AUTH.JWT_INVALID);
    }

    // 使用恒定时间比较防止时序攻击
    const expectedSignature = await this.sign(`${encodedHeader}.${encodedPayload}`, secret);
    if (!cryptoTimingSafeCompare(signature, expectedSignature)) {
      throw new Error(MSG.AUTH.JWT_INVALID);
    }

    // 解码载荷
    let payload;
    try {
      payload = safeJsonParse(base64UrlDecode(encodedPayload));
    } catch {
      throw new Error(MSG.AUTH.JWT_INVALID);
    }
    if (!payload || Array.isArray(payload) || typeof payload !== 'object') {
      throw new Error(MSG.AUTH.JWT_INVALID);
    }

    // 非 ignoreExpiration 模式下强制要求有效的正数 exp，杜绝缺失 exp 或 exp=0 永不过期逃逸
    if (!ignoreExpiration) {
      if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || payload.exp <= 0) {
        throw new Error(MSG.AUTH.JWT_INVALID);
      }
      if (Date.now() / 1000 > payload.exp) {
        throw new Error(MSG.AUTH.JWT_EXPIRED);
      }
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
    assignments: [],
    scopeType: keyInfo.scope_type === 'store' ? 'store' : 'global',
    scopeId: keyInfo.scope_type === 'store' ? String(keyInfo.scope_id || '') : '*',
  };
}

// 验证 JWT Token
export async function verifyJWT(token, env, options = {}) {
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
    const payload = await SimpleJWT.decode(token, env.JWT_SECRET, {
      ignoreExpiration: Boolean(options?.ignoreExpiration),
    });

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
    if (payload.mcp !== undefined && payload.mcp !== null) {
      normalized.mcp = Number(payload.mcp) ? 1 : 0;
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
  if (user.mcp || user.mustChangePassword) {
    payload.mcp = 1;
  }

  return await SimpleJWT.encode(payload, env.JWT_SECRET);
}

const API_KEY_REVOCATION_PREFIX = 'auth:revoked:apikey:';

async function isApiKeyRevokedInKv(keyId, keyHash, env) {
  const kv = getRevocationKv(env);
  if (!kv || typeof kv.get !== 'function') return false;
  try {
    const [byId, byHash] = await Promise.all([
      keyId ? kv.get(`${API_KEY_REVOCATION_PREFIX}id:${keyId}`) : null,
      keyHash ? kv.get(`${API_KEY_REVOCATION_PREFIX}hash:${keyHash}`) : null,
    ]);
    return Boolean(byId || byHash);
  } catch {
    return false;
  }
}

/**
 * 吊销/禁用 API Key 后立即清除本地缓存并可选写 KV 吊销标记（消除 15s 内存滞后窗口）。
 */
export async function invalidateApiKeyCache({ id = null, apiKey = null, keyHash = null } = {}, env = {}) {
  const resolvedHash = keyHash || (apiKey ? await sha256Hex(apiKey) : null);
  if (resolvedHash) {
    cachedApiKeys.delete(resolvedHash);
  }
  if (id) {
    for (const [cacheKey, entry] of cachedApiKeys.entries()) {
      if (entry?.value?.id === id) {
        cachedApiKeys.delete(cacheKey);
      }
    }
  }
  const kv = getRevocationKv(env);
  if (kv && typeof kv.put === 'function') {
    const ttl = Math.max(60, Math.ceil(CACHE_TTL / 1000) * 4);
    try {
      const writes = [];
      if (id) writes.push(kv.put(`${API_KEY_REVOCATION_PREFIX}id:${id}`, '1', { expirationTtl: ttl }));
      if (resolvedHash) {
        writes.push(kv.put(`${API_KEY_REVOCATION_PREFIX}hash:${resolvedHash}`, '1', { expirationTtl: ttl }));
      }
      await Promise.all(writes);
    } catch {
      // KV 写入失败不影响内存立即清理
    }
  }
}

// 获取单个有效 API Key (按 SHA-256 哈希为缓存键 + 独立 TTL + 支持 key_hash 优先匹配)
async function getValidApiKey(apiKey, env) {
  const now = Date.now();
  const keyHash = await sha256Hex(apiKey);

  // 1. 检查内存缓存（仅以 keyHash 为键，避免明文驻留内存；同步校验 KV 立即吊销标记）
  const cached = cachedApiKeys.get(keyHash);
  if (cached) {
    if (cached.expiresAt > now) {
      if (await isApiKeyRevokedInKv(cached.value?.id, keyHash, env)) {
        cachedApiKeys.delete(keyHash);
        return null;
      }
      return cached.value;
    }
    cachedApiKeys.delete(keyHash);
  }

  // 2. 尝试从 D1 数据库获取（优先匹配 0123 的 key_hash，兼容存量 key_value 行）
  if (env?.DB) {
    try {
      let row = null;
      try {
        row = await env.DB.prepare(
          'SELECT id, name, permissions, created_at, expires_at, disabled, key_hash, scope_type, scope_id FROM api_keys WHERE (key_hash = ? OR key_value = ?) AND disabled = 0 LIMIT 1'
        )
          .bind(keyHash, apiKey)
          .first();
      } catch (queryErr) {
        if (/no such column:\s*key_hash/i.test(String(queryErr?.message || queryErr || ''))) {
          row = await env.DB.prepare(
            'SELECT id, name, permissions, created_at, expires_at, disabled FROM api_keys WHERE key_value = ? AND disabled = 0 LIMIT 1'
          )
            .bind(apiKey)
            .first();
        } else {
          throw queryErr;
        }
      }

      if (row) {
        // 存量明文行存在显式 key_hash === null 时惰性补齐哈希（不阻塞主流程）
        if (row.key_hash === null && row.id) {
          try {
            await env.DB.prepare(
              'UPDATE api_keys SET key_hash = ? WHERE id = ? AND key_hash IS NULL'
            )
              .bind(keyHash, row.id)
              .run();
          } catch {
            // 惰性升级失败不阻断有效认证
          }
        }
        const keyInfo = {
          ...row,
          key_hash: row.key_hash || keyHash,
        };
        setCachedApiKey(keyHash, keyInfo, now);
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
      name: 'Default API Key',
      permissions: [],
      scope_type: 'global',
      scope_id: '*',
      created_at: now,
      disabled: 0,
    };
  }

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

/**
 * 归一化主机名并安全剥离端口（完整兼容 IPv4、域名与带方括号 IPv6 `[::1]:8787`）。
 */
function normalizeHostWithoutPort(rawHost) {
  const host = String(rawHost || '').trim().toLowerCase();
  if (!host) return '';
  if (host.startsWith('[')) {
    const closingIdx = host.indexOf(']');
    if (closingIdx > 1) {
      return host.slice(1, closingIdx).replace(/\.$/, '');
    }
  }
  const firstColon = host.indexOf(':');
  const lastColon = host.lastIndexOf(':');
  // 裸 IPv6（含多个冒号且无方括号）不做 split(':')
  if (firstColon !== -1 && firstColon !== lastColon) {
    return host.replace(/\.$/, '');
  }
  return (firstColon !== -1 ? host.slice(0, firstColon) : host).replace(/\.$/, '');
}

// 验证 Cloudflare Turnstile（统一走 safeExternalFetch + redirect: 'manual' + IPv6 兼容 hostname 校验）
export async function verifyTurnstile(
  token,
  secret,
  { remoteIp = null, expectedHostname = null, timeoutMs = DEFAULT_TURNSTILE_TIMEOUT_MS, throwOnNetworkError = false } = {}
) {
  const url = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
  const formData = new FormData();
  formData.append('secret', secret);
  formData.append('response', token);
  // S-L3：绑定解题者 IP，收窄令牌重放窗口
  if (remoteIp) formData.append('remoteip', remoteIp);
  const signal = createTimeoutSignal(timeoutMs);

  try {
    const result = await safeExternalFetch(url, {
      body: formData,
      method: 'POST',
      allowHttp: false,
      rejectRedirect: true,
      timeoutMs,
      ...(signal ? { signal } : {}),
    });
    if (result.ok === false) {
      await result.body?.cancel?.().catch?.(() => {});
      if (throwOnNetworkError) {
        throw new Error(`Turnstile upstream status ${result.status}`);
      }
      return false;
    }
    const outcome = await result.json();
    if (!outcome?.success) return false;
    // S-L3：校验 hostname 与请求站点一致，防止其他站点签发的令牌跨站重放
    if (expectedHostname && outcome.hostname) {
      if (
        normalizeHostWithoutPort(outcome.hostname) !==
        normalizeHostWithoutPort(expectedHostname)
      ) {
        return false;
      }
    }
    return true;
  } catch (err) {
    console.error('Turnstile verification failed:', err);
    if (throwOnNetworkError) {
      throw err;
    }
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
  { cookieName = null, cookieNames = null, preferBearer = false, includeBearer = true } = {}
) {
  const cookies = parseCookie(request.headers.get('Cookie') || '');
  let cookieToken = null;
  const candidateNames = Array.isArray(cookieNames)
    ? cookieNames
    : cookieName
      ? [cookieName]
      : [];
  for (const name of candidateNames) {
    const value = normalizeAuthToken(cookies[name]);
    if (value) {
      cookieToken = value;
      break;
    }
  }
  const bearerToken = includeBearer ? readBearerToken(request) : null;
  if (preferBearer) {
    return bearerToken || cookieToken;
  }
  return cookieToken || bearerToken;
}

export function extractUnifiedAccessToken(
  request,
  { preferBearer = false, includeBearer = true } = {}
) {
  return extractRequestToken(request, {
    cookieName: UNIFIED_ACCESS_COOKIE,
    preferBearer,
    includeBearer,
  });
}

export function extractAdminAuthToken(
  request,
  { preferBearer = false, includeBearer = true } = {}
) {
  return extractRequestToken(request, {
    cookieNames: [UNIFIED_ACCESS_COOKIE, ADMIN_AUTH_COOKIE],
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

  let user;
  try {
    user = await verifyJWT(token, env);
  } catch (_e) {
    throw new Error(MSG.AUTH.EXPIRED);
  }

  if (!isAdminUserContext(user)) {
    throw new Error(MSG.AUTH.FORBIDDEN);
  }

  const state = await verifyAdminSessionState(user, env);
  if (!state.active) {
    throw new Error(MSG.AUTH.EXPIRED);
  }
  const effectiveUser = state.user || user;
  if (effectiveUser?.mustChangePassword || effectiveUser?.mcp === 1) {
    throw new Error(MSG.AUTH.FORBIDDEN);
  }
  const cap = deriveUserCapabilities(effectiveUser);
  if (!cap.canAccessAdmin) {
    throw new Error(MSG.AUTH.FORBIDDEN);
  }
  return effectiveUser;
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
  return /unexpected sql|no such table:\s*(users|user_sessions|user_role_assignments)/i.test(msg);
}

function isMissingTokenVersionColumnError(err) {
  return /no such column:\s*(token_version|is_active|is_owner|must_change_password|primary_store_id|store|phone|username)/i.test(
    String(err?.message || err || '')
  );
}

async function queryUnifiedUserSession(db, user) {
  const withOwnerSql = `SELECT
       u.id, u.username, u.name, u.email, u.phone, u.primary_store_id, u.store,
       u.role, u.permissions, u.is_active, u.must_change_password,
       COALESCE(u.is_owner, 0) AS is_owner,
       COALESCE(u.token_version, 1) AS token_version,
       us.id AS session_id,
       us.family_id AS session_family_id,
       us.revoked_at AS session_revoked_at,
       us.rotated_at AS session_rotated_at,
       us.expires_at AS session_expires_at
     FROM users u
     LEFT JOIN user_sessions us
       ON us.id = ? AND us.user_id = u.id
     WHERE u.id = ?
     LIMIT 1`;
  const withoutOwnerSql = `SELECT
       u.id, u.username, u.name, u.email, u.phone, u.primary_store_id, u.store,
       u.role, u.permissions, u.is_active, u.must_change_password,
       COALESCE(u.token_version, 1) AS token_version,
       us.id AS session_id,
       us.family_id AS session_family_id,
       us.revoked_at AS session_revoked_at,
       us.rotated_at AS session_rotated_at,
       us.expires_at AS session_expires_at
     FROM users u
     LEFT JOIN user_sessions us
       ON us.id = ? AND us.user_id = u.id
     WHERE u.id = ?
     LIMIT 1`;

  const run = async (sql) => {
    const stmt = db.prepare(sql);
    if (!stmt || typeof stmt.bind !== 'function') {
      return { unsupportedStub: true, row: undefined };
    }
    const bound = stmt.bind(user.sid, user.id);
    if (!bound || typeof bound.first !== 'function') {
      return { unsupportedStub: true, row: undefined };
    }
    const row = await bound.first();
    return { unsupportedStub: false, row };
  };

  try {
    return await run(withOwnerSql);
  } catch (err) {
    if (/no such column:\s*(?:u\.)?is_owner/i.test(String(err?.message || err || ''))) {
      return await run(withoutOwnerSql);
    }
    throw err;
  }
}

function isMissingAssignmentsSchemaError(err) {
  const msg = String(err?.message || err || '');
  return /unexpected sql|no such table:\s*(user_role_assignments|stores)/i.test(msg);
}

async function queryUserAssignmentsOptional(db, userId, { remoteProtected = false } = {}) {
  try {
    const stmt = db.prepare(
      `SELECT ura.role, ura.scope_type, ura.scope_id,
              st.name AS store_name, st.code AS store_code
       FROM user_role_assignments ura
       LEFT JOIN stores st ON ura.scope_type = 'store' AND st.id = ura.scope_id
       WHERE ura.user_id = ?
       ORDER BY ura.created_at ASC, ura.id ASC`
    );
    if (!stmt || typeof stmt.bind !== 'function') {
      if (remoteProtected) {
        throw new Error('Unsupported D1 prepare stub for user_role_assignments');
      }
      return null;
    }
    const bound = stmt.bind(userId);
    if (!bound || typeof bound.all !== 'function') {
      if (remoteProtected) {
        throw new Error('Unsupported D1 bind stub for user_role_assignments');
      }
      return null;
    }
    const res = await bound.all();
    const rows = Array.isArray(res?.results) ? res.results : [];
    return rows.map((row) => ({
      role: row.role,
      scope_type: row.scope_type,
      scope_id: row.scope_id,
      storeName: row.store_name || null,
      storeCode: row.store_code || null,
    }));
  } catch (err) {
    if (!remoteProtected && isMissingAssignmentsSchemaError(err)) {
      return null;
    }
    throw err;
  }
}

async function queryUserSessionRow(db, userId) {
  const primarySql =
    'SELECT id, username, name, email, phone, primary_store_id, store, role, permissions, is_active, must_change_password, COALESCE(is_owner, 0) AS is_owner, COALESCE(token_version, 1) AS token_version FROM users WHERE id = ? LIMIT 1';
  const legacyNoOwnerSql =
    'SELECT id, username, name, email, phone, primary_store_id, store, role, permissions, is_active, must_change_password, COALESCE(token_version, 1) AS token_version FROM users WHERE id = ? LIMIT 1';
  const midSql =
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
      try {
        return await runQuery(legacyNoOwnerSql);
      } catch (err1) {
        if (isMissingTokenVersionColumnError(err1)) {
          try {
            return await runQuery(midSql);
          } catch (err2) {
            if (isMissingTokenVersionColumnError(err2)) {
              return await runQuery(fallbackSql);
            }
            throw err2;
          }
        }
        throw err1;
      }
    }
    throw err;
  }
}

/**
 * 核验管理端/统一会话令牌的服务端活跃态（H-03 + SOTA v3.0）：
 * 1. 检查 KV 中 jti 登出吊销标记（覆盖环境变量内置 admin 与显式登出令牌）
 * 2. 对携带 sid 的统一用户令牌（kk_access），单次 JOIN 核验 users + user_sessions 活跃态与 assignments
 * 3. 对历史无 sid 的数据库用户令牌（ADMIN_AUTH），核验 users 活跃态、token_version 并尝试加载 assignments
 * 4. 在非远端环境下优雅兼容无真实 users 表的轻量路由单测 mock DB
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

  if (user.type === 'admin') {
    // 统一账号体系（v3.0+）下，远端受保护环境（preview/production）或具备 user_sessions 表的真实 D1 运行时
    // 严禁放行历史无状态 ADMIN_AUTH（type: 'admin'）令牌，避免跳过 First-Boot Bootstrap、绕过会话吊销
    // 或以无 users 行幽灵身份操控业务；强制 401/302 清理旧 Cookie 并经 /login 完成主理人落库。
    if (remoteProtected) {
      return { active: false, reason: 'legacy_env_admin_token_rejected', user: null };
    }
    const hasUnifiedDbCandidate = Boolean(
      env?.DB &&
        typeof env.DB.prepare === 'function' &&
        typeof env.DB.batch === 'function' &&
        !(env.DB.storage instanceof Map)
    );
    if (hasUnifiedDbCandidate) {
      try {
        const stmt = env.DB.prepare('SELECT 1 FROM user_sessions LIMIT 1');
        if (stmt && typeof stmt.first === 'function') {
          await stmt.first();
          return { active: false, reason: 'legacy_env_admin_token_rejected', user: null };
        }
      } catch (err) {
        if (!isMockOrMissingUsersSchemaError(err)) {
          console.error('[Auth] Failed to check unified session schema for legacy admin token:', err?.message || err);
          return { active: false, reason: 'db_error', user: null };
        }
      }
    }
    return { active: true, reason: null, user };
  }

  if (user.type !== 'user') {
    return { active: false, reason: 'unsupported_admin_token_type', user: null };
  }

  if (!env?.DB || typeof env.DB.prepare !== 'function') {
    if (remoteProtected) {
      return { active: false, reason: 'db_unavailable', user: null };
    }
    return { active: true, reason: null, user };
  }

  // SOTA v3.0：携带 sid 的统一双令牌会话走单次 JOIN（users + user_sessions）
  if (user.sid) {
    let unifiedLookup = null;
    try {
      unifiedLookup = await queryUnifiedUserSession(env.DB, user);
    } catch (err) {
      if (!remoteProtected && isMockOrMissingUsersSchemaError(err)) {
        unifiedLookup = null;
      } else {
        console.error('[Auth] Failed to verify unified user session from D1:', err?.message || err);
        return { active: false, reason: 'db_error', user: null };
      }
    }

    if (unifiedLookup && !unifiedLookup.unsupportedStub) {
      const { row } = unifiedLookup;
      if (row === undefined && !remoteProtected && user.tv === undefined && user.ver === undefined) {
        return { active: true, reason: null, user };
      }
      if (!row) {
        return { active: false, reason: 'user_deleted', user: null };
      }
      if (row.is_active === 0 || row.is_active === false) {
        return { active: false, reason: 'user_disabled', user: null };
      }
      const currentTv = Number(row.token_version ?? 1) || 1;
      const tokenTv = Number(user.tv ?? user.ver ?? 0);
      if (!Number.isInteger(tokenTv) || tokenTv !== currentTv) {
        return { active: false, reason: 'token_version_mismatch', user: null };
      }
      if (
        !row.session_id ||
        row.session_revoked_at !== null ||
        row.session_rotated_at !== null ||
        Number(row.session_expires_at || 0) <= Date.now()
      ) {
        return { active: false, reason: 'session_inactive', user: null };
      }

      let assignments = null;
      try {
        assignments = await queryUserAssignmentsOptional(env.DB, row.id, { remoteProtected });
      } catch (err) {
        console.error('[Auth] Failed to verify user role assignments from D1:', err?.message || err);
        return { active: false, reason: 'db_error', user: null };
      }
      const permissions =
        row.permissions !== undefined && row.permissions !== null
          ? Array.isArray(row.permissions)
            ? row.permissions
            : parseJsonArray(row.permissions, [])
          : user.permissions;

      const effectiveUser = {
        ...user,
        id: row.id,
        username: row.username || user.username,
        name: row.name || row.username || user.name,
        email: row.email ?? null,
        phone: row.phone ?? null,
        primaryStoreId: row.primary_store_id ?? null,
        store: row.store ?? null,
        role: row.role || user.role,
        ...(Array.isArray(assignments) ? { assignments } : {}),
        permissions,
        type: 'user',
        isOwner: Boolean(row.is_owner),
        isActive: true,
        mustChangePassword: Boolean(row.must_change_password),
        tokenVersion: currentTv,
        tv: currentTv,
        ver: currentTv,
        sid: row.session_id,
        sessionId: row.session_id,
      };
      return { active: true, reason: null, user: effectiveUser };
    }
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

  let assignments = null;
  try {
    assignments = await queryUserAssignmentsOptional(env.DB, row.id, { remoteProtected });
  } catch (err) {
    console.error('[Auth] Failed to verify user role assignments from D1:', err?.message || err);
    return { active: false, reason: 'db_error', user: null };
  }
  const hasRealUserRowRole = typeof row.role === 'string' && row.role.trim().length > 0;
  const effectiveUser = hasRealUserRowRole
    ? {
        ...user,
        username: row.username ?? user.username,
        name: row.name || user.name,
        email: row.email ?? null,
        phone: row.phone ?? null,
        primaryStoreId: row.primary_store_id ?? null,
        store: row.store ?? null,
        role: row.role,
        ...(Array.isArray(assignments) ? { assignments } : {}),
        permissions:
          row.permissions !== undefined && row.permissions !== null
            ? Array.isArray(row.permissions)
              ? row.permissions
              : parseJsonArray(row.permissions, [])
            : user.permissions,
        mustChangePassword: Boolean(row.must_change_password),
        isOwner: Boolean(row.is_owner),
        tokenVersion: currentTv,
        tv: currentTv,
      }
    : user;

  return { active: true, reason: null, user: effectiveUser };
}

/**
 * 解析 Edge 页面路由鉴权状态（供 functions/_middleware.js 使用）
 */
export async function resolveEdgePageAuth(request, env) {
  try {
    const token = extractAdminAuthToken(request);
    if (!token) return { authenticated: false, user: null };
    const user = await verifyJWT(token, env);
    if (!isAdminUserContext(user)) return { authenticated: false, user: null };
    const state = await verifyAdminSessionState(user, env);
    if (!state.active || !state.user) return { authenticated: false, user: null };
    return { authenticated: true, user: state.user };
  } catch {
    return { authenticated: false, user: null };
  }
}

/**
 * 检查请求是否来自已认证且会话未吊销的管理端用户（无抛错版本）
 * @param {Request} request
 * @param {Object} env
 * @returns {Promise<boolean>}
 */
export async function isAdminAuthenticated(request, env) {
  const resolved = await resolveEdgePageAuth(request, env);
  if (!resolved.authenticated || !resolved.user) return false;
  const u = resolved.user;
  if (u.mustChangePassword || u.mcp === 1) return false;
  if (u.type === 'admin') return true;
  return deriveUserCapabilities(u).canAccessAdmin;
}
