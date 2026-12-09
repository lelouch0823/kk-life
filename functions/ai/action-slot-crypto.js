import { SENSITIVE_KEY_PATTERN } from '../api/utils/sanitize.js';

export const SEALED_SLOT_PREFIX = 'enc:aes-gcm-v1:';
const KEY_DERIVATION_CONTEXT = 'kk-life:ai-action-slot:aes-gcm-v1:';

function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function isSensitiveSlotKey(adapter, key) {
  const declared = Array.isArray(adapter?.sensitiveSlots) ? adapter.sensitiveSlots : [];
  return declared.includes(key) || SENSITIVE_KEY_PATTERN.test(String(key || ''));
}

export function isSealedSlotValue(value) {
  return typeof value === 'string' && value.startsWith(SEALED_SLOT_PREFIX);
}

async function deriveSlotAesKey(secret) {
  const normalized = String(secret || '').trim();
  if (!normalized) {
    const err = new Error('Missing encryption secret for sensitive AI action slots');
    err.code = 'AI_ACTION_SECRET_MISSING';
    throw err;
  }

  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`${KEY_DERIVATION_CONTEXT}${normalized}`)
  );
  return crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt',
  ]);
}

export async function sealSensitiveSlotValue(value, secret) {
  if (isSealedSlotValue(value)) return value;
  const key = await deriveSlotAesKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify(value));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext);
  return `${SEALED_SLOT_PREFIX}${bytesToBase64(iv)}:${bytesToBase64(new Uint8Array(ciphertext))}`;
}

export async function unsealSensitiveSlotValue(value, secret) {
  if (!isSealedSlotValue(value)) return value;
  const body = value.slice(SEALED_SLOT_PREFIX.length);
  const separator = body.indexOf(':');
  if (separator <= 0) {
    const err = new Error('Malformed sealed AI action slot payload');
    err.code = 'AI_ACTION_SEALED_SLOT_INVALID';
    throw err;
  }

  const iv = base64ToBytes(body.slice(0, separator));
  const ciphertext = base64ToBytes(body.slice(separator + 1));
  const key = await deriveSlotAesKey(secret);
  const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
  return JSON.parse(new TextDecoder().decode(decrypted));
}

/**
 * 持久化到 ai_action_sessions.slots_json 前加密所有非空敏感槽位（缺失密钥时 fail-closed 拒落明文）
 */
export async function sealSensitiveSlots(adapter, slots = {}, secret = '') {
  if (!slots || typeof slots !== 'object') return {};
  const result = {};
  for (const [key, value] of Object.entries(slots)) {
    if (
      isSensitiveSlotKey(adapter, key) &&
      value !== undefined &&
      value !== null &&
      String(value) !== '' &&
      value !== '[REDACTED]'
    ) {
      result[key] = await sealSensitiveSlotValue(value, secret);
    } else {
      result[key] = value;
    }
  }
  return result;
}

/**
 * 提交 submitter 前在内存中解密已封装的敏感槽位
 */
export async function unsealSensitiveSlots(adapter, slots = {}, secret = '') {
  if (!slots || typeof slots !== 'object') return {};
  const result = {};
  for (const [key, value] of Object.entries(slots)) {
    if (isSensitiveSlotKey(adapter, key) && isSealedSlotValue(value)) {
      result[key] = await unsealSensitiveSlotValue(value, secret);
    } else {
      result[key] = value;
    }
  }
  return result;
}
