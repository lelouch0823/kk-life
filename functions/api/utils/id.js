/**
 * @fileoverview 通用工具函数模块
 * 统一的 ID 生成、时间戳、令牌生成等
 */

import { bytesToBase64Url, base64UrlToBytes, timingSafeEqual, sha256Hex } from './crypto.js';

export { sha256Hex };

// ==================== ID 生成 ====================

/**
 * 生成标准 UUID
 * @returns {string} UUID v4 格式
 */
export function generateId() {
  return crypto.randomUUID();
}

/**
 * 生成带前缀的 ID
 * @param {string} prefix - 前缀 (如 'wh_', 'log_', 'usr_')
 * @returns {string}
 */
export function generatePrefixedId(prefix) {
  return prefix + crypto.randomUUID().replace(/-/g, '').substring(0, 16);
}

/**
 * 生成随机分享令牌
 * @param {number} [length=12] - 令牌长度
 * @returns {string}
 */
export function generateShareToken(length = 12) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  // 使用拒绝采样避免模偏差
  const result = [];
  while (result.length < length) {
    const array = new Uint8Array(length * 2);
    crypto.getRandomValues(array);
    for (const byte of array) {
      if (byte < 248) {
        // 248 = 62 * 4，拒绝 248-255 避免模偏差
        result.push(chars[byte % 62]);
        if (result.length === length) break;
      }
    }
  }
  return result.join('');
}

// ==================== 时间戳 ====================

/**
 * 获取当前时间戳 (毫秒)
 * @returns {number}
 */
export function now() {
  return Date.now();
}

/**
 * 将 ISO 字符串转换为时间戳
 * @param {string} isoString - ISO 8601 格式字符串
 * @returns {number|null}
 */
export function isoToTimestamp(isoString) {
  if (!isoString) return null;
  const date = new Date(isoString);
  return isNaN(date.getTime()) ? null : date.getTime();
}

/**
 * 将时间戳转换为 ISO 字符串
 * @param {number} timestamp - 时间戳 (毫秒)
 * @returns {string}
 */
export function timestampToIso(timestamp) {
  return new Date(timestamp).toISOString();
}

// ==================== 密码哈希 ====================

const PASSWORD_HASH_VERSION = 'pbkdf2$sha256';
// Cloudflare Workers workerd Web Crypto PBKDF2 硬上限为 100,000 次迭代，超出将抛 NotSupportedError
const PASSWORD_ITERATIONS = 100000;
const PASSWORD_SALT_BYTES = 16;
const LEGACY_SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

async function derivePasswordBytes(password, pepper, saltBytes, iterations = PASSWORD_ITERATIONS) {
  const encoder = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(`${password}\u0000${pepper}`),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const derived = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      hash: 'SHA-256',
      salt: saltBytes,
      iterations,
    },
    keyMaterial,
    256
  );
  return new Uint8Array(derived);
}

function parsePasswordHashRecord(encodedHash) {
  const normalized = String(encodedHash || '').trim();
  if (!normalized.startsWith(`${PASSWORD_HASH_VERSION}$`)) {
    return null;
  }
  const parts = normalized.split('$');
  if (parts.length !== 5) {
    return null;
  }
  const iterations = Number.parseInt(parts[2], 10);
  if (!Number.isFinite(iterations) || iterations <= 0) {
    return null;
  }
  return {
    iterations,
    salt: parts[3],
    hash: parts[4],
  };
}

export function passwordHashNeedsMigration(encodedHash) {
  const parsed = parsePasswordHashRecord(encodedHash);
  return !parsed || parsed.iterations > PASSWORD_ITERATIONS;
}

/**
 * 生成密码哈希
 * @param {string} password - 原始密码
 * @param {string} pepper - 应用级 pepper（必需，建议使用 JWT_SECRET）
 * @returns {Promise<string>}
 */
export async function hashPassword(password, pepper) {
  if (!pepper) {
    throw new Error('Salt is required for password hashing');
  }
  const saltBytes = crypto.getRandomValues(new Uint8Array(PASSWORD_SALT_BYTES));
  const derived = await derivePasswordBytes(password, pepper, saltBytes, PASSWORD_ITERATIONS);
  return [
    PASSWORD_HASH_VERSION,
    String(PASSWORD_ITERATIONS),
    bytesToBase64Url(saltBytes),
    bytesToBase64Url(derived),
  ].join('$');
}

/**
 * 校验密码哈希
 * @param {string} password
 * @param {string} encodedHash
 * @param {string} pepper
 * @returns {Promise<boolean>}
 */
export async function verifyPassword(password, encodedHash, pepper) {
  if (!pepper || !encodedHash) return false;

  const parsed = parsePasswordHashRecord(encodedHash);
  if (!parsed) {
    const legacyHash = await sha256Hex(`${password}${pepper}`);
    const left = new TextEncoder().encode(legacyHash);
    const right = new TextEncoder().encode(String(encodedHash));
    return timingSafeEqual(left, right);
  }

  // Cloudflare Workers workerd PBKDF2 硬上限为 100,000 次迭代；超限记录在生产必抛 NotSupportedError
  if (parsed.iterations > PASSWORD_ITERATIONS) {
    console.warn(
      `[auth] verifyPassword rejected hash with unsupported iterations=${parsed.iterations} (max=${PASSWORD_ITERATIONS}); password reset required`
    );
    return false;
  }

  try {
    const saltBytes = base64UrlToBytes(parsed.salt);
    const expectedHashBytes = base64UrlToBytes(parsed.hash);
    if (saltBytes.length === 0 || expectedHashBytes.length === 0) {
      return false;
    }
    const derived = await derivePasswordBytes(password, pepper, saltBytes, parsed.iterations);
    return timingSafeEqual(derived, expectedHashBytes);
  } catch (err) {
    console.warn('[auth] verifyPassword rejected malformed or incompatible hash:', err?.message || err);
    return false;
  }
}

// 固定合法 PBKDF2 占位哈希（16 字节盐 + 32 字节摘要，100,000 次迭代，严格 ≤ Workers 硬上限）
// 仅用于用户不存在路径执行等价 PBKDF2 计算，阻断用户名/手机号存在性时序侧信道
const DUMMY_PBKDF2_SALT_BYTES = new Uint8Array([
  0x4b, 0x4b, 0x2d, 0x64, 0x75, 0x6d, 0x6d, 0x79,
  0x2d, 0x73, 0x61, 0x6c, 0x74, 0x2d, 0x30, 0x31,
]);
const DUMMY_PBKDF2_HASH_BYTES = new Uint8Array(32).fill(0x5a);

/**
 * 在账户不存在时执行与真实用户等价迭代（100,000 次）的 dummy PBKDF2 校验，
 * 消除时序侧信道并恒返回 false。
 * @param {string} password
 * @param {string} [pepper]
 * @returns {Promise<boolean>}
 */
export async function performDummyPasswordVerify(password, pepper) {
  const effectivePepper = String(pepper || 'kk-dummy-pepper-constant');
  const derived = await derivePasswordBytes(
    String(password || ''),
    effectivePepper,
    DUMMY_PBKDF2_SALT_BYTES,
    PASSWORD_ITERATIONS
  );
  // 保持与 verifyPassword 一致的常量时间比较开销，且固定返回 false
  timingSafeEqual(derived, DUMMY_PBKDF2_HASH_BYTES);
  return false;
}

/**
 * Prepare a public share password for storage.
 * Keeps existing PBKDF2 hash records unchanged and hashes plaintext with pepper.
 * Refuses to fall back to plaintext storage when pepper is missing (fail-closed).
 * @param {string|null|undefined} password
 * @param {string|null|undefined} pepper
 * @returns {Promise<string|null>}
 */
export async function encodeSharePasswordForStorage(password, pepper) {
  const normalized = String(password || '');
  if (!normalized) return null;
  if (normalized.startsWith(`${PASSWORD_HASH_VERSION}$`)) return normalized;
  if (!pepper) {
    throw new Error('Password pepper is required for share password hashing');
  }
  return hashPassword(normalized, pepper);
}

/**
 * Verify public share passwords while preserving legacy plaintext shares.
 * Supports PBKDF2 records, legacy sha256(password + pepper), and historical
 * plaintext values. Hash-looking records are never accepted as plaintext.
 * @param {string} password
 * @param {string} storedPassword
 * @param {string|null|undefined} pepper
 * @returns {Promise<boolean>}
 */
export async function verifySharePassword(password, storedPassword, pepper) {
  const candidate = String(password || '');
  const stored = String(storedPassword || '');
  if (!candidate || !stored) return false;

  if (pepper && (await verifyPassword(candidate, stored, pepper))) {
    return true;
  }

  if (stored.startsWith(`${PASSWORD_HASH_VERSION}$`) || LEGACY_SHA256_HEX_RE.test(stored)) {
    return false;
  }

  return timingSafeEqual(candidate, stored);
}

// ==================== HMAC 签名 ====================

/**
 * 生成 HMAC-SHA256 签名
 * @param {string} payload - 待签名内容
 * @param {string} secret - 密钥
 * @returns {Promise<string>}
 */
export async function generateHmacSignature(payload, secret) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(payload));
  return 'sha256=' + btoa(String.fromCharCode(...new Uint8Array(signature)));
}

// ==================== URL 验证 ====================

/**
 * 验证 URL 格式
 * @param {string} urlString - URL 字符串
 * @returns {boolean}
 */
export function isValidUrl(urlString) {
  try {
    const url = new URL(urlString);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}
/**
 * 生成订单编号
 * 格式: ORD-YYMMDD-HHmmss-XXX
 * @returns {string}
 */
export function generateOrderNo() {
  const now = new Date();
  // 日期: YYMMDD
  const datePart = now.toISOString().slice(2, 10).replace(/-/g, '');
  // 时间: HHmmss (使用 UTC 保持一致性)
  const hours = String(now.getUTCHours()).padStart(2, '0');
  const mins = String(now.getUTCMinutes()).padStart(2, '0');
  const secs = String(now.getUTCSeconds()).padStart(2, '0');
  const timePart = `${hours}${mins}${secs}`;
  // 随机: 3位大写字母+数字（使用 crypto 避免碰撞）
  const bytes = crypto.getRandomValues(new Uint8Array(2));
  const random = ((bytes[0] << 8) | bytes[1]).toString(36).toUpperCase().padStart(3, '0').slice(-3);
  return `ORD-${datePart}-${timePart}-${random}`;
}
