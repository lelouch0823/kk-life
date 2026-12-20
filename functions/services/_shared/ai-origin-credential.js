/**
 * AI 凭据-源站绑定（Origin-Bound Credential）单一真源规则
 * ========================================================
 *
 * 彻底阻断通过覆写 DB `AI_API_URL` 将宿主 `env.AI_API_KEY` 或历史 DB `AI_API_KEY`
 * 诱发外发至攻击者控制域名的 SSRF / 密钥外泄路径：
 * 1. 宿主 `env.AI_API_KEY` 仅允许绑定同源 `env.AI_API_URL`（或 DB 未覆写 `AI_API_URL` 时）；
 * 2. DB 覆写异源 `AI_API_URL` 时，严禁隐式回退 `env.AI_API_KEY`；
 * 3. DB `AI_API_URL` 发生 `origin` 变更时，必须同事务清空旧 DB `AI_API_KEY`（除非同批提供新明文密钥）。
 *
 * @module services/_shared/ai-origin-credential
 */

export const AI_API_URL_KEY = 'AI_API_URL';
export const AI_API_KEY_KEY = 'AI_API_KEY';
export const MASKED_AI_SECRET_PLACEHOLDER = '********';

/**
 * 归一化 AI 服务基地址（去首尾空白与末尾斜杠）
 * @param {string} [rawUrl='']
 * @returns {string|null}
 */
export function normalizeAiApiUrl(rawUrl = '') {
  const trimmed = String(rawUrl || '')
    .trim()
    .replace(/\/+$/, '');
  return trimmed || null;
}

/**
 * 提取合法 URL 的 origin；非法或空 URL 返回 null
 * @param {string} [rawUrl='']
 * @returns {string|null}
 */
export function extractAiApiOrigin(rawUrl = '') {
  const normalized = normalizeAiApiUrl(rawUrl);
  if (!normalized) return null;
  try {
    return new URL(normalized).origin;
  } catch {
    return null;
  }
}

/**
 * 解析严格遵循 Origin-Bound Credential 不变量的生效 AI 地址与密钥。
 *
 * @param {Object} [params]
 * @param {string} [params.dbApiUrl]
 * @param {string} [params.dbApiKey]
 * @param {string} [params.envApiUrl]
 * @param {string} [params.envApiKey]
 * @returns {{ apiUrl: string, apiKey: string, source: 'db'|'env'|'none', boundOrigin: string|null, blockedEnvFallback: boolean }}
 */
export function resolveOriginBoundAiCredentials({
  dbApiUrl = '',
  dbApiKey = '',
  envApiUrl = '',
  envApiKey = '',
} = {}) {
  const cleanDbUrl = normalizeAiApiUrl(dbApiUrl);
  const cleanDbKey = String(dbApiKey || '').trim();
  const cleanEnvUrl = normalizeAiApiUrl(envApiUrl);
  const cleanEnvKey = String(envApiKey || '').trim();

  const effectiveUrl = cleanDbUrl || cleanEnvUrl || '';
  const effectiveOrigin = extractAiApiOrigin(effectiveUrl);
  const dbOrigin = extractAiApiOrigin(cleanDbUrl);
  const envOrigin = extractAiApiOrigin(cleanEnvUrl);

  // 1. DB 显式持有非空 AI_API_KEY：使用 DB 凭据（由写路径同事务 origin 变更清密守卫保证同源）
  if (cleanDbKey) {
    return {
      apiUrl: effectiveUrl,
      apiKey: cleanDbKey,
      source: 'db',
      boundOrigin: effectiveOrigin,
      blockedEnvFallback: false,
    };
  }

  // 2. 宿主亦无 AI_API_KEY
  if (!cleanEnvKey) {
    return {
      apiUrl: effectiveUrl,
      apiKey: '',
      source: 'none',
      boundOrigin: effectiveOrigin,
      blockedEnvFallback: false,
    };
  }

  // 3. DB 未覆写 AI_API_URL：完全沿用宿主环境变量对
  if (!cleanDbUrl) {
    return {
      apiUrl: effectiveUrl,
      apiKey: cleanEnvKey,
      source: 'env',
      boundOrigin: envOrigin,
      blockedEnvFallback: false,
    };
  }

  // 4. DB 覆写了 AI_API_URL，仅当与宿主 env.AI_API_URL 严格同源时允许复用宿主 env.AI_API_KEY
  if (dbOrigin && envOrigin && dbOrigin === envOrigin) {
    return {
      apiUrl: effectiveUrl,
      apiKey: cleanEnvKey,
      source: 'env',
      boundOrigin: envOrigin,
      blockedEnvFallback: false,
    };
  }

  // 5. DB 覆写异源 AI_API_URL（或宿主未设 AI_API_URL）：禁止隐式回退 env.AI_API_KEY
  return {
    apiUrl: effectiveUrl,
    apiKey: '',
    source: 'none',
    boundOrigin: null,
    blockedEnvFallback: true,
  };
}

/**
 * 判定写入新的 DB `AI_API_URL` 是否相对既有生效源站发生了 `origin` 变更。
 *
 * @param {Object} [params]
 * @param {string} [params.previousDbApiUrl]
 * @param {string} [params.envApiUrl]
 * @param {string} [params.nextApiUrl]
 * @returns {boolean}
 */
export function hasAiApiOriginChanged({
  previousDbApiUrl = '',
  envApiUrl = '',
  nextApiUrl = '',
} = {}) {
  const prevUrl = normalizeAiApiUrl(previousDbApiUrl) || normalizeAiApiUrl(envApiUrl);
  const prevOrigin = extractAiApiOrigin(prevUrl);
  const nextOrigin = extractAiApiOrigin(nextApiUrl);

  if (!prevOrigin && !nextOrigin) {
    return false;
  }
  return prevOrigin !== nextOrigin;
}
