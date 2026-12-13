import {
  REDACTED,
  SENSITIVE_KEY_PATTERN,
  redactSensitiveText as baseRedactSensitiveText,
} from '../api/utils/sanitize.js';

const EXTRA_INLINE_SECRET_PATTERNS = [
  // URL userinfo 凭据（如 https://user:pass@host/path）
  {
    pattern: /(\bhttps?:\/\/)([^/\s@:]+):([^/\s@]+)@/gi,
    replacement: `$1${REDACTED}@`,
  },
  // Bearer / Basic 令牌（兼容短至 6 字符的测试或真实凭据）
  {
    pattern: /\b((?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{6,}/gi,
    replacement: `$1${REDACTED}`,
  },
  // JWT 令牌
  {
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replacement: '[REDACTED_JWT]',
  },
  // 常见 API Key 前缀（OpenAI / Anthropic / ModelScope / Google AI / GitHub / AWS 等）
  {
    pattern: /\b(?:sk|ms)-[A-Za-z0-9_-]{8,}\b/g,
    replacement: REDACTED,
  },
  {
    pattern: /\bAIza[0-9A-Za-z_-]{20,}\b/g,
    replacement: REDACTED,
  },
  {
    pattern: /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,
    replacement: REDACTED,
  },
  {
    pattern: /\bAKIA[0-9A-Z]{16}\b/g,
    replacement: REDACTED,
  },
  // Cookie / Set-Cookie 文本头
  {
    pattern: /(\b(?:Set-Cookie|Cookie)\s*:\s*)([^\r\n]+)/gi,
    replacement: `$1${REDACTED}`,
  },
  // 内联 key=value / key: value 敏感键值对
  {
    pattern:
      /(\b(?:api[-_]?key|access[-_]?key|access[-_]?token|refresh[-_]?token|private[-_]?key|session[-_]?key|secret|password|passphrase|token|authorization|jwt|credential|pepper|dsn)\b\s*[:=]\s*["']?)([^"'\s,;}\]]+)/gi,
    replacement: `$1${REDACTED}`,
  },
];

const SENSITIVE_QUERY_PARAM_PATTERN =
  /^(?:key|api_?key|access_?key|secret|appsecret|client_secret|token|access_?token|refresh_?token|id_?token|password|passwd|passphrase|auth|authorization|signature|sig|credential|code)$/i;

export function maskInlineSecrets(text) {
  if (typeof text !== 'string' || !text) return text;
  let masked = baseRedactSensitiveText(text);
  for (const { pattern, replacement } of EXTRA_INLINE_SECRET_PATTERNS) {
    masked = masked.replace(pattern, replacement);
  }
  return masked;
}

function maskUrlObject(urlObj) {
  try {
    const cloned = new URL(urlObj.toString());
    if (cloned.username || cloned.password) {
      cloned.username = '';
      cloned.password = '';
    }
    const keys = [...cloned.searchParams.keys()];
    for (const key of keys) {
      if (SENSITIVE_QUERY_PARAM_PATTERN.test(key) || SENSITIVE_KEY_PATTERN.test(key)) {
        cloned.searchParams.set(key, REDACTED);
      }
    }
    return maskInlineSecrets(cloned.toString());
  } catch {
    return REDACTED;
  }
}

function maskRecursive(input, seen, depth = 0) {
  if (typeof input === 'string') return maskInlineSecrets(input);
  if (!input || typeof input !== 'object') return input;
  if (depth > 16) return '[MaxDepth]';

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
      if (input.statusCode !== undefined) errObj.statusCode = input.statusCode;
      if (input.cause !== undefined) {
        errObj.cause = maskRecursive(input.cause, seen, depth + 1);
      }
      return errObj;
    }

    if (typeof URL !== 'undefined' && input instanceof URL) {
      return maskUrlObject(input);
    }

    if (typeof Headers !== 'undefined' && input instanceof Headers) {
      const headersObj = {};
      for (const [key, value] of input.entries()) {
        headersObj[key] = SENSITIVE_KEY_PATTERN.test(key) ? REDACTED : maskInlineSecrets(value);
      }
      return headersObj;
    }

    if (input instanceof Map) {
      const mapObj = {};
      for (const [key, value] of input.entries()) {
        const keyStr = String(key);
        mapObj[keyStr] = SENSITIVE_KEY_PATTERN.test(keyStr)
          ? REDACTED
          : maskRecursive(value, seen, depth + 1);
      }
      return mapObj;
    }

    if (input instanceof Set) {
      return Array.from(input).map((item) => maskRecursive(item, seen, depth + 1));
    }

    if (Array.isArray(input)) {
      return input.map((item) => maskRecursive(item, seen, depth + 1));
    }

    const result = {};
    for (const [key, value] of Object.entries(input)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        result[key] = REDACTED;
        continue;
      }
      result[key] = maskRecursive(value, seen, depth + 1);
    }
    return result;
  } finally {
    seen.delete(input);
  }
}

export function redactSensitiveText(text) {
  return maskInlineSecrets(text);
}

export function maskSensitiveData(input) {
  return maskRecursive(input, new WeakSet(), 0);
}
