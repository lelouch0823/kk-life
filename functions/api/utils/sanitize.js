/**
 * 数据脱敏工具模块（全仓唯一真源）
 * 统一的敏感键名匹配、部分脱敏与自由文本值级脱敏逻辑
 *
 * @module api/utils/sanitize
 */

/**
 * 全仓唯一敏感字段键名匹配模式（严禁加尾部 `$` 锚点，防止漏网如 `S3_SECRET_ACCESS_KEY` / `AI_API_KEY_FALLBACK`）
 */
export const SENSITIVE_KEY_PATTERN =
  /(?:password|passphrase|token|secret|cookie|authorization|jwt|api[-_]?key|access[-_]?key|private[-_]?key|session[-_]?key|credential|pepper|dsn)/i;

/**
 * 部分脱敏字段匹配模式（邮箱、手机号等 PII）
 */
export const PARTIAL_MASK_PATTERN = /email|phone|mobile/i;

export const REDACTED = '[REDACTED]';

/**
 * 判断键名是否属于敏感字段
 * @param {string} key
 * @returns {boolean}
 */
export function isSensitiveKey(key) {
  return typeof key === 'string' && SENSITIVE_KEY_PATTERN.test(key);
}

/**
 * 对值进行部分脱敏（邮箱、手机号、登录标识等）
 * @param {any} value
 * @returns {string}
 */
export function maskPartialValue(value) {
  if (typeof value !== 'string') return REDACTED;
  const trimmed = value.trim();
  if (trimmed.length < 3) return REDACTED;
  if (trimmed.includes('@')) {
    const [name, ...rest] = trimmed.split('@');
    const domain = rest.join('@');
    const safeName = `${name.slice(0, 1)}***`;
    return `${safeName}@${domain}`;
  }
  return `${trimmed.slice(0, 2)}***${trimmed.slice(-2)}`;
}

// 值级脱敏规则（按从高风险复合结构到普通模式的顺序执行）
const PEM_BLOCK_PATTERN =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const BEARER_OR_BASIC_PATTERN = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const KNOWN_API_TOKEN_PATTERN =
  /\b(?:AIza[0-9A-Za-z_-]{20,}|sk-[0-9A-Za-z_-]{16,}|gh[pousr]_[0-9A-Za-z]{20,}|xox[baprs]-[0-9A-Za-z-]{10,})\b/g;
const QUERY_SECRET_PATTERN =
  /([?&](?:secret|appsecret|client_secret|api_?key|access_?key|access_?token|refresh_?token|id_?token|token|password|passwd|passphrase|key|signature|sig|auth|authorization|credential|code)=)([^&#\s"'<>]+)/gi;
const KV_INLINE_SECRET_PATTERN =
  /(\b(?:secret|appsecret|client_secret|api_?key|access_?key|access_?token|refresh_?token|password|passphrase|authorization|cookie)\s*[:=]\s*["']?)([^\s,"'&;]{4,})/gi;
const CN_MOBILE_PATTERN = /(?<!\d)(1[3-9]\d)\d{4}(\d{4})(?!\d)/g;

/**
 * 值级敏感文本脱敏器：
 * 自动抹除自由文本（报错信息、日志摘要、URL 片段）中的私钥 PEM、Bearer/Basic、JWT、
 * 常见 API Key（AIza/sk-/ghp_）、URL query 凭据参数、内联密钥对及大陆手机号。
 *
 * @param {any} input
 * @returns {string}
 */
export function redactSensitiveText(input) {
  if (input === null || input === undefined) return '';
  let text = String(input);
  if (!text) return '';

  text = text.replace(PEM_BLOCK_PATTERN, REDACTED);
  text = text.replace(BEARER_OR_BASIC_PATTERN, (_, scheme) => `${scheme} ${REDACTED}`);
  text = text.replace(JWT_PATTERN, REDACTED);
  text = text.replace(KNOWN_API_TOKEN_PATTERN, REDACTED);
  text = text.replace(QUERY_SECRET_PATTERN, (_, prefix) => `${prefix}${REDACTED}`);
  text = text.replace(KV_INLINE_SECRET_PATTERN, (_, prefix) => `${prefix}${REDACTED}`);
  text = text.replace(CN_MOBILE_PATTERN, '$1****$2');

  return text;
}
