import { maskSensitiveData } from './data-masker.js';

/**
 * 清理单行日志前缀中的控制字符（CR/LF/TAB），防止单行日志伪造注入。
 * @param {any} value
 * @param {number} [maxLength=120]
 * @returns {string}
 */
export function sanitizeLogPrefix(value, maxLength = 120) {
  const input = String(value ?? '');
  let cleaned = '';
  let lastWasSpace = false;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      if (!lastWasSpace) {
        cleaned += ' ';
        lastWasSpace = true;
      }
      continue;
    }
    cleaned += input[i];
    lastWasSpace = input[i] === ' ';
  }
  return cleaned.trim().slice(0, maxLength);
}

export function serializeLogSafe({ payload, maxLength = 2000 } = {}) {
  const limit =
    Number.isFinite(Number(maxLength)) && Number(maxLength) > 0 ? Number(maxLength) : 2000;
  if (payload === undefined) {
    return { serialized: 'undefined', truncated: false };
  }

  const masked = maskSensitiveData(payload);
  let raw;
  try {
    raw = JSON.stringify(masked, (_key, value) =>
      typeof value === 'bigint' ? value.toString() : value
    );
  } catch {
    raw = '"[Unserializable]"';
  }

  const safeRaw = typeof raw === 'string' ? raw : 'null';
  if (safeRaw.length <= limit) {
    return { serialized: safeRaw, truncated: false };
  }
  return {
    serialized: `${safeRaw.slice(0, limit)}...`,
    truncated: true,
  };
}
