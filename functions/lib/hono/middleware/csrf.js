import { MSG } from '../../../_shared/utils.js';
import { isRemoteProtectedEnv } from '../../../api/utils/secret-guard.js';

const SAFE_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const PRIVATE_LAN_IPV4_RE =
  /^(?:10\.(?:\d{1,3}\.){2}\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})$/;
const MDNS_LOCAL_HOST_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.local$/;

const CSRF_EXEMPT_PATHS = new Set([
  '/api/manage/oauth/token',
  '/api/manage/oauth/revoke',
]);

function isCsrfExemptPath(path) {
  if (CSRF_EXEMPT_PATHS.has(path)) return true;
  if (/^\/api\/manage\/erp-sync\/connections\/[^/]+\/webhook$/.test(path)) return true;
  return false;
}

function isPrivateLanHostname(hostname) {
  const normalized = String(hostname || '').toLowerCase();
  if (MDNS_LOCAL_HOST_RE.test(normalized)) {
    return true;
  }
  if (!PRIVATE_LAN_IPV4_RE.test(normalized)) {
    return false;
  }
  return normalized.split('.').every((octet) => {
    const n = Number(octet);
    return Number.isInteger(n) && n >= 0 && n <= 255;
  });
}

function parseAllowedOrigins(env = {}) {
  return String(env?.CORS_ORIGINS || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * 本地开发 Vite 代理场景兼容：
 * - 远端受保护环境（production / preview）一律严格返回 false（fail-closed）；
 * - 非远端环境双端均为 loopback 允许通过；
 * - 仅显式 ENVIRONMENT=development 允许局域网私有 IP / .local 经 Vite 代理到本机开发服务。
 */
function isLocalLoopbackDevOriginPair(requestUrl, originUrl, env = {}) {
  if (isRemoteProtectedEnv(env)) {
    return false;
  }
  const envName = String(env?.ENVIRONMENT || '').trim().toLowerCase();
  const reqHost = String(requestUrl.hostname || '').toLowerCase();
  const originHost = String(originUrl.hostname || '').toLowerCase();
  if (LOOPBACK_HOSTS.has(reqHost) && LOOPBACK_HOSTS.has(originHost)) {
    return true;
  }
  if (
    envName === 'development' &&
    (originUrl.protocol === 'http:' || originUrl.protocol === 'https:')
  ) {
    const isReqLocal = LOOPBACK_HOSTS.has(reqHost) || isPrivateLanHostname(reqHost);
    const isOriginLocal = LOOPBACK_HOSTS.has(originHost) || isPrivateLanHostname(originHost);
    return isReqLocal && isOriginLocal;
  }
  return false;
}

function isTrustedRequestSource(requestUrl, sourceHeader, env) {
  if (!sourceHeader) return false;
  try {
    const sourceUrl = new URL(sourceHeader);
    const requestOrigin = requestUrl.origin;
    const sourceOrigin = sourceUrl.origin;
    if (sourceOrigin === requestOrigin) return true;
    const allowedOrigins = parseAllowedOrigins(env);
    if (allowedOrigins.includes(sourceOrigin)) return true;
    if (isLocalLoopbackDevOriginPair(requestUrl, sourceUrl, env)) return true;
    return false;
  } catch {
    return false;
  }
}

function isTrustedWeChatMiniProgramReferer(origin, referer, secFetchSite, env = {}) {
  // 真实微信小程序 wx.request 不发送 Origin、不发送跨域 Sec-Fetch-Site，仅自动附带不可篡改的 servicewechat.com Referer
  if (origin) return false;
  if (secFetchSite && secFetchSite !== 'none') return false;
  if (!referer) return false;

  let refUrl;
  try {
    refUrl = new URL(referer);
  } catch {
    return false;
  }

  if (refUrl.origin !== 'https://servicewechat.com') {
    return false;
  }

  const configuredAppId = String(env?.WECHAT_APPID || '').trim();
  if (configuredAppId) {
    return refUrl.pathname.startsWith(`/${configuredAppId}/`);
  }

  // 远端受保护环境未配置 WECHAT_APPID 时 fail-closed；本地开发允许微信开发者工具调试
  if (isRemoteProtectedEnv(env)) {
    return false;
  }
  return /^\/wx[a-zA-Z0-9]+\//.test(refUrl.pathname);
}

/**
 * 全站 Cookie 写请求 CSRF 同源守卫（CORE-05）：
 * - 仅在非 Cookie 显式凭据（非空 Authorization Bearer 或非空 X-API-Key）时豁免；
 *   与 authMiddleware 的严格优先级（Bearer > X-API-Key > Cookie，绝不从假 X-API-Key 回退 Cookie）形成闭环。
 * - 微信小程序未登录写请求放行本小程序的 `https://servicewechat.com/<WECHAT_APPID>/...` Referer（要求无 Origin 与跨域 Sec-Fetch-Site）。
 * - `Sec-Fetch-Site` 与 `CORS_ORIGINS` 白名单协同：
 *   若浏览器发送 `Sec-Fetch-Site: cross-site/same-site`，仅当携带受信任 `Origin`/`Referer`
 *   （命中 `requestOrigin`、`CORS_ORIGINS` 白名单或本地 dev loopback）才放行，否则一律 403。
 */
export const csrfOriginGuardMiddleware = async (c, next) => {
  const method = String(c.req.method || 'GET').toUpperCase();
  if (SAFE_HTTP_METHODS.has(method)) {
    return next();
  }

  if (isCsrfExemptPath(c.req.path)) {
    return next();
  }

  // 非 Cookie 场景：authMiddleware 保证携带 Bearer 或 X-API-Key 时绝不会回退消费 Cookie
  const authHeader = c.req.header('Authorization') || '';
  const hasNonEmptyBearer = authHeader.startsWith('Bearer ') && authHeader.slice(7).trim().length > 0;
  const hasApiKey = Boolean(String(c.req.header('X-API-Key') || '').trim());
  if (hasNonEmptyBearer || hasApiKey) {
    return next();
  }

  const origin = c.req.header('Origin');
  const referer = c.req.header('Referer');
  const sourceHeader = origin || referer;
  const secFetchSite = String(c.req.header('Sec-Fetch-Site') || '').trim().toLowerCase();

  if (isTrustedWeChatMiniProgramReferer(origin, referer, secFetchSite, c.env)) {
    return next();
  }

  let requestUrl;
  try {
    requestUrl = new URL(c.req.url);
  } catch {
    return c.json({ success: false, error: MSG.AUTH.FORBIDDEN }, 403);
  }

  // 浏览器标明非 same-origin / none（例如 cross-site / same-site）：必须提供命中白名单的 Origin/Referer
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    if (!sourceHeader || !isTrustedRequestSource(requestUrl, sourceHeader, c.env)) {
      return c.json({ success: false, error: MSG.AUTH.FORBIDDEN }, 403);
    }
    return next();
  }

  // 未携带 Sec-Fetch-Site 或为 same-origin/none 时，若携带 Origin/Referer 仍强制校验其受信任性
  if (sourceHeader && !isTrustedRequestSource(requestUrl, sourceHeader, c.env)) {
    return c.json({ success: false, error: MSG.AUTH.FORBIDDEN }, 403);
  }

  return next();
};
