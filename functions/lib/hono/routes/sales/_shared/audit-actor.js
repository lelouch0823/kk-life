import { isRemoteProtectedEnv } from '../../../../../api/utils/secret-guard.js';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const PRIVATE_LAN_IPV4_RE =
  /^(?:10\.(?:\d{1,3}\.){2}\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})$/;
const MDNS_LOCAL_HOST_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.local$/;

function isPrivateLanHostname(hostname) {
  const normalized = String(hostname || '').toLowerCase();
  if (MDNS_LOCAL_HOST_RE.test(normalized)) return true;
  if (!PRIVATE_LAN_IPV4_RE.test(normalized)) return false;
  return normalized.split('.').every((octet) => {
    const n = Number(octet);
    return Number.isInteger(n) && n >= 0 && n <= 255;
  });
}

function isLocalLoopbackDevOriginPair(requestUrl, originUrl, env = {}) {
  if (isRemoteProtectedEnv(env)) return false;
  const envName = String(env?.ENVIRONMENT || '').trim().toLowerCase();
  const reqHost = String(requestUrl.hostname || '').toLowerCase();
  const originHost = String(originUrl.hostname || '').toLowerCase();
  if (LOOPBACK_HOSTS.has(reqHost) && LOOPBACK_HOSTS.has(originHost)) return true;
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
    if (sourceUrl.origin === requestUrl.origin) return true;
    const allowedOrigins = String(env?.CORS_ORIGINS || '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    if (allowedOrigins.includes(sourceUrl.origin)) return true;
    return isLocalLoopbackDevOriginPair(requestUrl, sourceUrl, env);
  } catch {
    return false;
  }
}

function isTrustedWeChatMiniProgramReferer(origin, referer, secFetchSite, env = {}) {
  if (origin) return false;
  if (secFetchSite && secFetchSite !== 'none') return false;
  if (!referer) return false;
  let refUrl;
  try {
    refUrl = new URL(referer);
  } catch {
    return false;
  }
  if (refUrl.origin !== 'https://servicewechat.com') return false;
  const configuredAppId = String(env?.WECHAT_APPID || '').trim();
  if (configuredAppId) {
    return refUrl.pathname.startsWith(`/${configuredAppId}/`);
  }
  if (isRemoteProtectedEnv(env)) return false;
  return /^\/wx[a-zA-Z0-9]+\//.test(refUrl.pathname);
}

/**
 * 校验当前请求是否允许安全消费浏览器 Cookie 执行状态变更（/auth/refresh、/auth/logout）：
 * 防止攻击者在公开端点伪造非空 Authorization / X-API-Key 请求头绕过前置 csrfOriginGuardMiddleware 后，
 * 路由仍回退消费受害者浏览器自动附带的刷新/访问 Cookie。
 */
export function isTrustedCookieMutationRequest(c) {
  const origin = c.req.header('Origin');
  const referer = c.req.header('Referer');
  const sourceHeader = origin || referer;
  const secFetchSite = String(c.req.header('Sec-Fetch-Site') || '').trim().toLowerCase();

  if (isTrustedWeChatMiniProgramReferer(origin, referer, secFetchSite, c.env)) {
    return true;
  }

  let requestUrl;
  try {
    requestUrl = new URL(c.req.url);
  } catch {
    return false;
  }

  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return Boolean(sourceHeader && isTrustedRequestSource(requestUrl, sourceHeader, c.env));
  }

  if (sourceHeader && !isTrustedRequestSource(requestUrl, sourceHeader, c.env)) {
    return false;
  }

  return true;
}

/**
 * 构建销售端审计事件操作者归因字段：
 * 解决独立 sales_token 会话或公开登录/刷新/登出路由未设置 c.get('user') 时，
 * audit_logs 中 actor_id 退化为 'anonymous' 的归因缺失问题。
 */
export function buildSalesAuditActor(c, salespersonOverride = null) {
  const sp = salespersonOverride || c?.get?.('salesperson') || null;
  const user = c?.get?.('user') || null;
  const actorId = sp?.id || user?.id || null;
  if (!actorId) {
    return {};
  }
  const isUnified = Boolean(
    sp?.isUnifiedUser || user?.type === 'user' || user?.type === 'admin'
  );
  return {
    userId: String(sp?.userId || user?.id || actorId),
    actor_type: isUnified ? user?.type || 'user' : 'salesperson',
    actor_id: String(actorId),
    actor_name: sp?.name || user?.name || user?.username || String(actorId),
    actor_role: user?.role || 'sales',
    source_app: 'sales-web',
  };
}
