/**
 * 统一信封加密原语（Secret Envelope V2）
 *
 * 架构设计：
 * - 算法：HKDF-SHA256 按 `purpose` + `kid` 派生独立 AES-256-GCM 密钥，12 字节随机 IV，`alg: 'A256GCM'`。
 * - AAD 强绑定：强制要求非空 `aad`（对象按递归键排序 canonical JSON 序列化），杜绝跨会话/跨槽位/跨配置键密文移植。
 * - Fail-Closed：缺失任何可用加密密钥或 AAD/IV/alg/purpose 不匹配时一律显式抛错，绝不静默降级或返回明文。
 * - 多密钥平滑轮换：按 `keyEnvNames` 顺序优先使用首个非空密钥加密并标记指纹 `kid`；解密时按 `kid` 精准定位候选密钥。
 *
 * @module lib/crypto/secret-envelope
 */

import {
  bytesToBase64Url,
  base64UrlToBytes,
  sha256Hex,
} from '../../api/utils/crypto.js';
import { AppError, BadRequestError } from '../hono/errors.js';

export const ENVELOPE_VERSION = 2;
export const ENVELOPE_ALG = 'A256GCM';
export const DEFAULT_KEY_ENV_NAMES = Object.freeze([
  'ACTION_SLOT_ENCRYPTION_KEY',
  'SETTINGS_ENCRYPTION_KEY',
]);

const IV_BYTE_LENGTH = 12;
const KEY_BIT_LENGTH = 256;
const HKDF_SALT_PREFIX = 'kk-life:secret-envelope:v2:';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/**
 * 递归稳定键排序，生成确定性 canonical JSON，避免对象键序不同导致 AAD 校验失败。
 * @param {any} value
 * @returns {any}
 */
function canonicalizeValue(value) {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  const sorted = {};
  for (const key of Object.keys(value).sort()) {
    const entry = value[key];
    if (entry !== undefined) {
      sorted[key] = canonicalizeValue(entry);
    }
  }
  return sorted;
}

/**
 * 序列化并校验 AAD，禁止空 AAD。
 * @param {string|Record<string, unknown>} aad
 * @returns {Uint8Array}
 */
function encodeAad(aad) {
  if (typeof aad === 'string') {
    const trimmed = aad.trim();
    if (!trimmed) {
      throw new BadRequestError('Secret envelope AAD must be a non-empty string or object');
    }
    return textEncoder.encode(trimmed);
  }

  if (aad && typeof aad === 'object' && !Array.isArray(aad)) {
    const canonical = canonicalizeValue(aad);
    if (Object.keys(canonical).length === 0) {
      throw new BadRequestError('Secret envelope AAD object must not be empty');
    }
    return textEncoder.encode(JSON.stringify(canonical));
  }

  throw new BadRequestError('Secret envelope AAD is required');
}

/**
 * 解析全部可用主密钥候选列表。
 * @param {Record<string, any>} env
 * @param {string[]} keyEnvNames
 * @returns {Promise<Array<{ envName: string, secret: string, kid: string }>>}
 */
async function resolveMasterKeys(env = {}, keyEnvNames = DEFAULT_KEY_ENV_NAMES) {
  const names = Array.isArray(keyEnvNames) && keyEnvNames.length > 0
    ? keyEnvNames
    : DEFAULT_KEY_ENV_NAMES;

  const candidates = [];
  const seenSecrets = new Set();

  for (const envName of names) {
    const raw = env?.[envName];
    const secret = typeof raw === 'string' ? raw.trim() : '';
    if (!secret || seenSecrets.has(secret)) continue;
    seenSecrets.add(secret);

    const fingerprint = (await sha256Hex(`${HKDF_SALT_PREFIX}kid:${envName}:${secret}`)).slice(0, 12);
    candidates.push({
      envName,
      secret,
      kid: `v2:${envName}:${fingerprint}`,
    });
  }

  return candidates;
}

/**
 * 通过 HKDF-SHA256 从主密钥派生按 `purpose` + `kid` 隔离的 AES-256-GCM 密钥。
 * @param {string} secret
 * @param {string} kid
 * @param {string} purpose
 * @returns {Promise<CryptoKey>}
 */
async function deriveAesGcmKey(secret, kid, purpose) {
  const ikm = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(secret),
    'HKDF',
    false,
    ['deriveKey']
  );

  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: textEncoder.encode(`${HKDF_SALT_PREFIX}${kid}`),
      info: textEncoder.encode(`purpose:${purpose}`),
    },
    ikm,
    {
      name: 'AES-GCM',
      length: KEY_BIT_LENGTH,
    },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * 解析潜在 JSON 信封输入，返回解析后的对象或原值。
 * @param {any} value
 * @returns {any}
 */
function parseEnvelopeInput(value) {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return value;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

/**
 * 判定值是否为声明 V2（及以上）格式的信封候选对象。
 * 凡是候选 V2 信封却未通过严格结构校验（如篡改 alg/iv/ct/v/kid）必须 fail-closed 拒绝，
 * 严禁降级进入 legacyDecoder 或原样当明文透传。
 * @param {any} value
 * @returns {boolean}
 */
export function isSealedEnvelopeV2Candidate(value) {
  const obj = parseEnvelopeInput(value);
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return false;
  }
  if (Number(obj.v) >= ENVELOPE_VERSION) {
    return true;
  }
  if (typeof obj.kid === 'string' && obj.kid.startsWith('v2:')) {
    return true;
  }
  if (obj.alg === ENVELOPE_ALG && (obj.iv !== undefined || obj.ct !== undefined)) {
    return true;
  }
  return false;
}

/**
 * 严格判定值是否为合法的 V2 信封对象（或可解析的 V2 JSON 结构）。
 * @param {any} value
 * @returns {boolean}
 */
export function isSealedEnvelopeV2(value) {
  const obj = parseEnvelopeInput(value);

  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return false;
  }

  if (obj.v !== ENVELOPE_VERSION || obj.alg !== ENVELOPE_ALG) {
    return false;
  }

  if (
    typeof obj.kid !== 'string' || !obj.kid.trim() ||
    typeof obj.purpose !== 'string' || !obj.purpose.trim() ||
    typeof obj.iv !== 'string' || !obj.iv.trim() ||
    typeof obj.ct !== 'string' || !obj.ct.trim()
  ) {
    return false;
  }

  try {
    const ivBytes = base64UrlToBytes(obj.iv);
    const ctBytes = base64UrlToBytes(obj.ct);
    return ivBytes.byteLength === IV_BYTE_LENGTH && ctBytes.byteLength >= 16;
  } catch {
    return false;
  }
}

/**
 * 封装敏感明文为 V2 AES-256-GCM 认证信封。
 *
 * @param {object} params
 * @param {string} params.plaintext - 待加密明文字符串
 * @param {Record<string, any>} params.env - 运行时环境变量
 * @param {string} params.purpose - 业务域用途标识（如 'ai_action_slot' / 'system_setting'）
 * @param {string|Record<string, unknown>} params.aad - 强制绑定上下文 AAD
 * @param {string[]} [params.keyEnvNames] - 主密钥环境变量优先级清单
 * @returns {Promise<{ v: 2, alg: 'A256GCM', kid: string, purpose: string, iv: string, ct: string }>}
 */
export async function sealSecretEnvelope({
  plaintext,
  env,
  purpose,
  aad,
  keyEnvNames = DEFAULT_KEY_ENV_NAMES,
}) {
  if (typeof plaintext !== 'string') {
    throw new BadRequestError('Secret envelope plaintext must be a string');
  }
  const normalizedPurpose = String(purpose || '').trim();
  if (!normalizedPurpose) {
    throw new BadRequestError('Secret envelope purpose is required');
  }

  const additionalData = encodeAad(aad);
  const candidates = await resolveMasterKeys(env, keyEnvNames);
  if (candidates.length === 0) {
    throw new AppError(
      'Encryption secret missing',
      500,
      'ENCRYPTION_SECRET_MISSING'
    );
  }

  const primary = candidates[0];
  const aesKey = await deriveAesGcmKey(primary.secret, primary.kid, normalizedPurpose);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTE_LENGTH));
  const encryptedBuffer = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData,
      tagLength: 128,
    },
    aesKey,
    textEncoder.encode(plaintext)
  );

  return {
    v: ENVELOPE_VERSION,
    alg: ENVELOPE_ALG,
    kid: primary.kid,
    purpose: normalizedPurpose,
    iv: bytesToBase64Url(iv),
    ct: bytesToBase64Url(new Uint8Array(encryptedBuffer)),
  };
}

/**
 * 解封 V2 AES-256-GCM 信封；仅当提供显式 `legacyDecoder` 时兼容历史格式。
 *
 * @param {object} params
 * @param {string|object} params.envelope - V2 信封对象或 JSON 字符串（或历史密文）
 * @param {Record<string, any>} params.env - 运行时环境变量
 * @param {string} params.purpose - 期望业务域用途标识
 * @param {string|Record<string, unknown>} params.aad - 强制校验的绑定上下文 AAD
 * @param {string[]} [params.keyEnvNames] - 主密钥环境变量优先级清单
 * @param {(raw: any) => Promise<string>|string} [params.legacyDecoder] - 显式历史密文兼容解码器
 * @returns {Promise<string>}
 */
export async function unsealSecretEnvelope({
  envelope,
  env,
  purpose,
  aad,
  keyEnvNames = DEFAULT_KEY_ENV_NAMES,
  legacyDecoder,
}) {
  const normalizedPurpose = String(purpose || '').trim();
  if (!normalizedPurpose) {
    throw new BadRequestError('Secret envelope purpose is required');
  }
  const additionalData = encodeAad(aad);

  const parsed = parseEnvelopeInput(envelope);

  if (!isSealedEnvelopeV2(parsed)) {
    // 凡声明 V2 候选格式却结构非法/被篡改的信封必须 fail-closed 拒绝，严禁降级 legacyDecoder
    if (isSealedEnvelopeV2Candidate(parsed)) {
      throw new AppError(
        'Invalid secret envelope format',
        500,
        'ENCRYPTION_INVALID_ENVELOPE'
      );
    }
    if (typeof legacyDecoder === 'function') {
      return await legacyDecoder(envelope);
    }
    throw new AppError(
      'Invalid secret envelope format',
      500,
      'ENCRYPTION_INVALID_ENVELOPE'
    );
  }

  if (parsed.v !== ENVELOPE_VERSION || parsed.alg !== ENVELOPE_ALG) {
    throw new AppError(
      'Unsupported secret envelope version or algorithm',
      500,
      'ENCRYPTION_UNSUPPORTED_ENVELOPE'
    );
  }

  if (parsed.purpose !== normalizedPurpose) {
    throw new AppError(
      'Secret envelope purpose mismatch',
      500,
      'ENCRYPTION_DECRYPT_FAILED'
    );
  }

  let iv;
  let ciphertext;
  try {
    iv = base64UrlToBytes(parsed.iv);
    ciphertext = base64UrlToBytes(parsed.ct);
  } catch {
    throw new AppError(
      'Malformed secret envelope payload',
      500,
      'ENCRYPTION_DECRYPT_FAILED'
    );
  }

  if (iv.byteLength !== IV_BYTE_LENGTH || ciphertext.byteLength < 16) {
    throw new AppError(
      'Invalid secret envelope IV or ciphertext length',
      500,
      'ENCRYPTION_DECRYPT_FAILED'
    );
  }

  const candidates = await resolveMasterKeys(env, keyEnvNames);
  if (candidates.length === 0) {
    throw new AppError(
      'Encryption secret missing',
      500,
      'ENCRYPTION_SECRET_MISSING'
    );
  }

  // 优先精确匹配 kid；若 kid 不匹配（或轮换）则仅在必要时尝试剩余候选密钥
  const exactMatch = candidates.find((c) => c.kid === parsed.kid);
  const orderedCandidates = exactMatch
    ? [exactMatch]
    : candidates;

  for (const candidate of orderedCandidates) {
    try {
      const aesKey = await deriveAesGcmKey(candidate.secret, parsed.kid, normalizedPurpose);
      const decryptedBuffer = await crypto.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv,
          additionalData,
          tagLength: 128,
        },
        aesKey,
        ciphertext
      );
      return textDecoder.decode(decryptedBuffer);
    } catch {
      // 认证标签或 AAD 不匹配，继续尝试或最终失败
    }
  }

  throw new AppError(
    'Failed to decrypt secret envelope',
    500,
    'ENCRYPTION_DECRYPT_FAILED'
  );
}
