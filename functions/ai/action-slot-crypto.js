import { SENSITIVE_KEY_PATTERN } from '../api/utils/sanitize.js';
import { BadRequestError, AppError } from '../lib/hono/errors.js';
import {
  sealSecretEnvelope,
  unsealSecretEnvelope,
  isSealedEnvelopeV2,
  isSealedEnvelopeV2Candidate,
} from '../lib/crypto/secret-envelope.js';

export const ACTION_SLOT_ENVELOPE_PURPOSE = 'ai_action_slot';
export const ACTION_SLOT_KEY_ENV_NAMES = Object.freeze([
  'ACTION_SLOT_ENCRYPTION_KEY',
  'SETTINGS_ENCRYPTION_KEY',
  'PASSWORD_PEPPER',
  'JWT_SECRET',
]);

/** 仅保留用于显式拒绝遗留无 AAD 字符串格式，严禁作为跳过加密的前缀快捷通道 */
export const SEALED_SLOT_PREFIX = 'enc:aes-gcm-v1:';

function normalizeCryptoEnv(envOrSecret) {
  if (envOrSecret && typeof envOrSecret === 'object') {
    return envOrSecret;
  }
  if (typeof envOrSecret === 'string' && envOrSecret.trim()) {
    return { ACTION_SLOT_ENCRYPTION_KEY: envOrSecret.trim() };
  }
  return {};
}

function buildSlotAad(context = {}, slotPath = '') {
  const sessionId = String(context?.sessionId || '').trim();
  const userId = String(context?.userId || '').trim();
  const entityType = String(context?.entityType || '').trim();
  const slotKey = String(slotPath || context?.slotKey || '').trim();

  if (!sessionId || !userId || !entityType || !slotKey) {
    throw new BadRequestError(
      'Missing required AAD binding fields (sessionId, userId, entityType, slotKey) for AI action slot encryption'
    );
  }

  return {
    sessionId,
    userId,
    entityType,
    slotKey,
  };
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function isSensitiveSlotKey(adapter, key) {
  const declared = Array.isArray(adapter?.sensitiveSlots) ? adapter.sensitiveSlots : [];
  return declared.includes(key) || SENSITIVE_KEY_PATTERN.test(String(key || ''));
}

/**
 * 判断值是否为已持久化的合法 V2 内部信封对象（严禁仅凭字符串前缀放行）
 * @param {any} value
 * @returns {boolean}
 */
export function isSealedSlotEnvelope(value) {
  return Boolean(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      isSealedEnvelopeV2(value) &&
      value.purpose === ACTION_SLOT_ENVELOPE_PURPOSE
  );
}

/**
 * 兼容导出别名：仅识别内部 V2 信封对象（不再接受任何原始字符串前缀）
 */
export function isSealedSlotValue(value) {
  return isSealedSlotEnvelope(value);
}

/**
 * 无条件将外部/明文敏感槽位值封装为 V2 AES-256-GCM 认证信封（强制 HKDF + 完整 AAD）
 * 严禁基于值内容/前缀跳过加密，彻底根除密文移植预言机攻击。
 *
 * @param {any} value
 * @param {Record<string, any>|string} envOrSecret
 * @param {{ sessionId: string, userId: string, entityType: string, slotKey: string }} context
 */
export async function sealSensitiveSlotValue(value, envOrSecret, context = {}) {
  const env = normalizeCryptoEnv(envOrSecret);
  const aad = buildSlotAad(context, context?.slotKey);
  return sealSecretEnvelope({
    plaintext: JSON.stringify(value),
    env,
    purpose: ACTION_SLOT_ENVELOPE_PURPOSE,
    aad,
    keyEnvNames: ACTION_SLOT_KEY_ENV_NAMES,
  });
}

/**
 * 严格解封 V2 AES-256-GCM 敏感槽位信封（校验 AAD、purpose 与认证标签；fail-closed）
 *
 * @param {any} value
 * @param {Record<string, any>|string} envOrSecret
 * @param {{ sessionId: string, userId: string, entityType: string, slotKey: string }} context
 */
export async function unsealSensitiveSlotValue(value, envOrSecret, context = {}) {
  const env = normalizeCryptoEnv(envOrSecret);
  const aad = buildSlotAad(context, context?.slotKey);

  if (typeof value === 'string' && value.startsWith(SEALED_SLOT_PREFIX)) {
    throw new AppError(
      'Legacy unauthenticated sealed AI action slot is no longer accepted',
      500,
      'AI_ACTION_SEALED_SLOT_INVALID'
    );
  }

  if (!isSealedSlotEnvelope(value)) {
    if (isSealedEnvelopeV2Candidate(value) || (value && typeof value === 'object')) {
      throw new AppError(
        'Malformed or tampered sealed AI action slot envelope',
        500,
        'AI_ACTION_SEALED_SLOT_INVALID'
      );
    }
    return value;
  }

  const plaintext = await unsealSecretEnvelope({
    envelope: value,
    env,
    purpose: ACTION_SLOT_ENVELOPE_PURPOSE,
    aad,
    keyEnvNames: ACTION_SLOT_KEY_ENV_NAMES,
  });

  try {
    return JSON.parse(plaintext);
  } catch {
    throw new AppError(
      'Corrupted decrypted AI action slot payload',
      500,
      'AI_ACTION_SEALED_SLOT_INVALID'
    );
  }
}

function shouldSealPrimitiveOrValue(value) {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string' && (value === '' || value === '[REDACTED]')) return false;
  return true;
}

async function sealRecursive(adapter, value, envOrSecret, context, pathPrefix, preserveExisting) {
  if (Array.isArray(value)) {
    return Promise.all(
      value.map((item, idx) =>
        sealRecursive(
          adapter,
          item,
          envOrSecret,
          context,
          `${pathPrefix}[${idx}]`,
          preserveExisting
        )
      )
    );
  }

  if (!isPlainObject(value)) {
    return value;
  }

  const result = {};
  for (const [key, entry] of Object.entries(value)) {
    const fullPath = pathPrefix ? `${pathPrefix}.${key}` : key;
    if (isSensitiveSlotKey(adapter, key)) {
      if (!shouldSealPrimitiveOrValue(entry)) {
        result[key] = entry;
      } else if (preserveExisting && isSealedSlotEnvelope(entry)) {
        result[key] = entry;
      } else {
        result[key] = await sealSensitiveSlotValue(entry, envOrSecret, {
          ...context,
          slotKey: fullPath,
        });
      }
      continue;
    }

    if (Array.isArray(entry) || isPlainObject(entry)) {
      result[key] = await sealRecursive(
        adapter,
        entry,
        envOrSecret,
        context,
        fullPath,
        preserveExisting
      );
    } else {
      result[key] = entry;
    }
  }
  return result;
}

async function unsealRecursive(adapter, value, envOrSecret, context, pathPrefix) {
  if (Array.isArray(value)) {
    return Promise.all(
      value.map((item, idx) =>
        unsealRecursive(adapter, item, envOrSecret, context, `${pathPrefix}[${idx}]`)
      )
    );
  }

  if (!isPlainObject(value)) {
    return value;
  }

  const result = {};
  for (const [key, entry] of Object.entries(value)) {
    const fullPath = pathPrefix ? `${pathPrefix}.${key}` : key;
    if (isSensitiveSlotKey(adapter, key)) {
      if (
        entry !== undefined &&
        entry !== null &&
        entry !== '' &&
        entry !== '[REDACTED]' &&
        (typeof entry === 'object' ||
          isSealedSlotEnvelope(entry) ||
          isSealedEnvelopeV2Candidate(entry) ||
          (typeof entry === 'string' && entry.startsWith(SEALED_SLOT_PREFIX)))
      ) {
        result[key] = await unsealSensitiveSlotValue(entry, envOrSecret, {
          ...context,
          slotKey: fullPath,
        });
      } else {
        result[key] = entry;
      }
      continue;
    }

    if (Array.isArray(entry) || isPlainObject(entry)) {
      result[key] = await unsealRecursive(adapter, entry, envOrSecret, context, fullPath);
    } else {
      result[key] = entry;
    }
  }
  return result;
}

/**
 * 递归加密新进入（不可信明文）的敏感槽位（所有敏感键无条件加密，绝不按前缀跳过）
 *
 * @param {Object} adapter
 * @param {Record<string, any>} slots
 * @param {Record<string, any>|string} envOrSecret
 * @param {{ sessionId: string, userId: string, entityType: string }} context
 */
export async function sealSensitiveSlots(adapter, slots = {}, envOrSecret = {}, context = {}) {
  if (!slots || typeof slots !== 'object') return {};
  return sealRecursive(adapter, slots, envOrSecret, context, '', false);
}

/**
 * 多轮槽位收集安全合并：
 * - `incomingKeys` 中由本轮用户输入提供/覆盖的键一律按不可信明文强制加密；
 * - 未被本轮覆盖且在 `persistedSlots` 中已是合法 V2 信封对象的敏感键原样保留；
 * - 递归覆盖嵌套对象与数组中的所有敏感字段。
 *
 * @param {Object} adapter
 * @param {Record<string, any>} persistedSlots
 * @param {Record<string, any>} nextSlots
 * @param {Set<string>|string[]} incomingKeys
 * @param {Record<string, any>|string} envOrSecret
 * @param {{ sessionId: string, userId: string, entityType: string }} context
 */
export async function mergeAndSealActionSlots(
  adapter,
  persistedSlots = {},
  nextSlots = {},
  incomingKeys = new Set(),
  envOrSecret = {},
  context = {}
) {
  if (!nextSlots || typeof nextSlots !== 'object') return {};
  const incomingSet = incomingKeys instanceof Set ? incomingKeys : new Set(incomingKeys || []);
  const result = {};

  for (const [key, value] of Object.entries(nextSlots)) {
    const isFreshIncoming = incomingSet.has(key);
    const persistedValue = persistedSlots?.[key];

    if (isSensitiveSlotKey(adapter, key)) {
      if (!shouldSealPrimitiveOrValue(value)) {
        result[key] = value;
      } else if (!isFreshIncoming && isSealedSlotEnvelope(persistedValue) && value === persistedValue) {
        result[key] = persistedValue;
      } else {
        result[key] = await sealSensitiveSlotValue(value, envOrSecret, {
          ...context,
          slotKey: key,
        });
      }
      continue;
    }

    if (Array.isArray(value) || isPlainObject(value)) {
      result[key] = await sealRecursive(
        adapter,
        value,
        envOrSecret,
        context,
        key,
        !isFreshIncoming
      );
    } else {
      result[key] = value;
    }
  }

  return result;
}

/**
 * 提交 submitter 前在内存中递归解密已持久化敏感槽位（校验完整 AAD；篡改或跨会话移植一律 fail-closed）
 *
 * @param {Object} adapter
 * @param {Record<string, any>} slots
 * @param {Record<string, any>|string} envOrSecret
 * @param {{ sessionId: string, userId: string, entityType: string }} context
 */
export async function unsealSensitiveSlots(adapter, slots = {}, envOrSecret = {}, context = {}) {
  if (!slots || typeof slots !== 'object') return {};
  return unsealRecursive(adapter, slots, envOrSecret, context, '');
}
