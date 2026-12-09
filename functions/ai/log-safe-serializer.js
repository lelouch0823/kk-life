import { maskSensitiveData } from './data-masker.js';

export function serializeLogSafe({ payload, maxLength = 2000 } = {}) {
  const limit = Number.isFinite(Number(maxLength)) && Number(maxLength) > 0 ? Number(maxLength) : 2000;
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
