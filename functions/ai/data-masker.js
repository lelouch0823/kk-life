import { SENSITIVE_KEY_PATTERN } from '../api/utils/sanitize.js';

const INLINE_SECRET_PATTERNS = [
  // Bearer 令牌
  {
    pattern: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
    replacement: '$1[REDACTED]',
  },
  // JWT 令牌
  {
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replacement: '[REDACTED_JWT]',
  },
  // 常见 API Key 前缀（OpenAI / ModelScope / GitHub / AWS 等）
  {
    pattern: /\b(?:sk|ms)-[A-Za-z0-9_-]{8,}\b/g,
    replacement: '[REDACTED]',
  },
  {
    pattern: /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,
    replacement: '[REDACTED]',
  },
  {
    pattern: /\bAKIA[0-9A-Z]{16}\b/g,
    replacement: '[REDACTED]',
  },
  // 内联 key=value / key: value 敏感键值对
  {
    pattern:
      /(\b(?:api[-_]?key|access[-_]?token|refresh[-_]?token|secret|password|token|authorization|jwt)\b\s*[:=]\s*["']?)([^"'\s,;}\]]+)/gi,
    replacement: '$1[REDACTED]',
  },
];

export function maskInlineSecrets(text) {
  if (typeof text !== 'string' || !text) return text;
  let masked = text;
  for (const { pattern, replacement } of INLINE_SECRET_PATTERNS) {
    masked = masked.replace(pattern, replacement);
  }
  return masked;
}

function maskRecursive(input, seen) {
  if (typeof input === 'string') return maskInlineSecrets(input);
  if (!input || typeof input !== 'object') return input;

  if (seen.has(input)) {
    return '[Circular]';
  }

  seen.add(input);
  try {
    if (input instanceof Error) {
      const errObj = {
        name: input.name,
        message: maskInlineSecrets(String(input.message || '')),
      };
      if (input.code !== undefined) errObj.code = input.code;
      if (input.status !== undefined) errObj.status = input.status;
      return errObj;
    }

    if (Array.isArray(input)) {
      return input.map((item) => maskRecursive(item, seen));
    }

    const result = {};
    for (const [key, value] of Object.entries(input)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        result[key] = '[REDACTED]';
        continue;
      }
      result[key] = maskRecursive(value, seen);
    }
    return result;
  } finally {
    seen.delete(input);
  }
}

export function maskSensitiveData(input) {
  return maskRecursive(input, new WeakSet());
}
