/**
 * 边缘缓存中间件
 * 使用 Cloudflare Cache API 缓存 GET 请求响应
 * 支持 ETag 条件请求
 */

import { sha256Hex } from '../../../_shared/utils.js';
import { safeWaitUntil } from '../../async/wait-until.js';
import {
  bumpCacheGeneration,
  getCacheGenerationWithMeta,
  scopeFromUrl,
  scopesFromUrls,
} from '../_shared/cache-generation.js';

function normalizeCacheUrl(url) {
  const normalized = new URL(url);
  if (normalized.hostname === '127.0.0.1') {
    normalized.hostname = 'localhost';
  }
  if (normalized.hostname === 'localhost' && !normalized.port && normalized.protocol === 'http:') {
    normalized.port = '8080';
  }
  normalized.searchParams.sort();
  return normalized.toString();
}

function normalizeAcceptHeader(accept) {
  const normalized = String(accept || '').trim();
  // API 响应均为 JSON：任何"接受 JSON"的 Accept 变体（含浏览器/axios 默认的
  // "application/json, text/plain, */*"）都归一化为同一个缓存键。
  const jsonMatch = /application\/[\w.+-]*json/i.test(normalized) || normalized === '*/*';
  if (!normalized || jsonMatch) {
    return 'application/json';
  }
  return normalized;
}

export function createCacheRequest(
  url,
  accept = 'application/json',
  { generation = null, actorDigest = null } = {}
) {
  const headers = { Accept: normalizeAcceptHeader(accept) };
  // Cloudflare Cache API 仅按 Request URL 区分缓存键，自定义请求头会被边缘忽略；
  // 必须将代际号 (__cg) 与身份作用域摘要 (__ca) 编码进合成缓存键 URL 参数，并在为空时主动剔除，
  // 防止客户端伪造查询参数污染边缘缓存键或造成跨用户/跨门店串读。
  const normalizedUrl = new URL(normalizeCacheUrl(url));
  if (generation != null && String(generation) !== '') {
    headers['X-Cache-Gen'] = String(generation);
    normalizedUrl.searchParams.set('__cg', String(generation));
  } else {
    normalizedUrl.searchParams.delete('__cg');
  }
  if (actorDigest) {
    headers['X-Cache-Actor'] = actorDigest;
    normalizedUrl.searchParams.set('__ca', actorDigest);
  } else {
    normalizedUrl.searchParams.delete('__ca');
  }
  normalizedUrl.searchParams.sort();
  return new Request(normalizedUrl.toString(), {
    method: 'GET',
    headers,
  });
}

function responseHasSetCookie(response) {
  if (!response?.headers) return false;
  if (typeof response.headers.getSetCookie === 'function') {
    const cookies = response.headers.getSetCookie();
    if (Array.isArray(cookies) && cookies.length > 0) return true;
  }
  return Boolean(response.headers.get('Set-Cookie'));
}

/**
 * 认证主体摘要（包含 role/isOwner/assignments/permissions/tokenVersion/dataScope，
 * 任一权限或令牌版本变更即切换缓存键）
 */
export async function getActorDigest(c) {
  const user = typeof c?.get === 'function' ? c.get('user') : null;
  const salesperson = typeof c?.get === 'function' ? c.get('salesperson') : null;
  const identity = user?.id || user?.sub || (salesperson?.id ? `sp:${salesperson.id}` : null);
  if (!identity) return null;

  const dataScope = typeof c?.get === 'function' ? c.get('dataScope') : null;
  const rolePart = user?.role ? `:role:${user.role}` : '';
  const ownerPart = user?.isOwner || user?.is_owner ? ':owner' : '';
  const assignmentsPart =
    Array.isArray(user?.assignments) && user.assignments.length > 0
      ? `:assign:${[
          ...new Set(
            user.assignments
              .filter((a) => a && typeof a.role === 'string')
              .map((a) => {
                const scopeType = a.scope_type ?? a.scopeType ?? 'global';
                const scopeId =
                  scopeType === 'store' ? String(a.scope_id ?? a.scopeId ?? '').trim() : '*';
                return `${a.role}@${scopeType}:${scopeId}`;
              })
          ),
        ]
          .sort()
          .join(',')}`
      : '';
  const permissionsPart =
    Array.isArray(user?.permissions) && user.permissions.length > 0
      ? `:perms:${[...new Set(user.permissions)].sort().join(',')}`
      : '';
  const tokenVersion =
    user?.tokenVersion ??
    user?.tv ??
    salesperson?.token_version ??
    salesperson?.tokenVersion ??
    1;
  const tokenVersionPart = `:tv:${tokenVersion}`;
  const scopePart =
    dataScope?.mode === 'stores'
      ? `:stores:${[...(dataScope.storeIds || [])].sort().join(',')}`
      : dataScope?.mode
        ? `:${dataScope.mode}`
        : '';
  const salesStoresPart = Array.isArray(salesperson?.salesStoreIds)
    ? `:sales:${[...salesperson.salesStoreIds].sort().join(',')}`
    : salesperson?.storeId
      ? `:sales:${salesperson.storeId}`
      : Array.isArray(dataScope?.salesStoreIds) && dataScope.salesStoreIds.length > 0
        ? `:sales:${[...dataScope.salesStoreIds].sort().join(',')}`
        : '';
  const costPart = dataScope?.canViewCost ? ':cost' : '';
  const hex = await sha256Hex(
    `${identity}${rolePart}${ownerPart}${assignmentsPart}${permissionsPart}${tokenVersionPart}${scopePart}${costPart}${salesStoresPart}`
  );
  return hex.substring(0, 16);
}

function scheduleBackgroundTask(c, promise) {
  safeWaitUntil(c, promise, 'edge-cache-put');
}

export function withCache(ttlSeconds = 60, options = {}) {
  const { etagMode = 'off', condition = () => true } = options;

  return async (c, next) => {
    // 仅缓存 GET 请求；非 Workers 运行时无 caches.default 时透明跳过
    if (c.req.method !== 'GET' || !condition(c) || typeof caches === 'undefined' || !caches?.default) {
      return next();
    }

    const cache = caches.default;
    const scope = scopeFromUrl(c.req.url);
    const [generationMeta, actorDigest] = await Promise.all([
      getCacheGenerationWithMeta(c.env, scope),
      getActorDigest(c),
    ]);

    // KV 瞬态异常时绝不回退读 __cg=0 陈旧缓存，直接穿透回源且不写边缘缓存
    if (generationMeta.bypass) {
      await next();
      if (c.res) {
        c.res.headers.set('Cache-Control', 'private, no-store, max-age=0');
        c.res.headers.set('X-Cache', 'BYPASS');
      }
      return;
    }

    const cacheKey = createCacheRequest(c.req.url, c.req.header('Accept'), {
      generation: generationMeta.generation,
      actorDigest,
    });

    // 尝试从缓存获取
    const cached = await cache.match(cacheKey);
    if (cached) {
      // 检查 If-None-Match（条件请求）
      const cachedEtag = cached.headers.get('ETag');
      const ifNoneMatch = c.req.header('If-None-Match');
      if (cachedEtag && ifNoneMatch && ifNoneMatch === cachedEtag) {
        return new Response(null, {
          status: 304,
          headers: { ETag: cachedEtag, 'X-Cache': 'HIT' },
        });
      }
      // 添加缓存命中标记，同时显式禁止浏览器本地私有缓存，确保写后强刷一定回源校验代际
      const response = new Response(cached.body, cached);
      response.headers.set('Cache-Control', 'private, no-store, max-age=0');
      response.headers.set('X-Cache', 'HIT');
      return response;
    }

    // 执行下游处理
    await next();

    // 仅缓存成功响应；携带 Set-Cookie 的响应严禁写入边缘 public 缓存
    if (c.res && c.res.ok) {
      if (responseHasSetCookie(c.res)) {
        c.res.headers.set('Cache-Control', 'private, no-store, max-age=0');
        c.res.headers.set('X-Cache', 'BYPASS');
        return;
      }

      if (etagMode === 'body-hash') {
        const bodyText = await c.res.clone().text();
        const hashHex = await sha256Hex(bodyText);
        c.res.headers.set('ETag', `"${hashHex.substring(0, 16)}"`);
      }

      // 边缘 Cache API 副本使用 public + max-age 以确保 Cloudflare Cache API 实际落盘
      // （private 指令会导致 caches.default.put 静默跳过写入）；合成 cacheKey 已编码
      // 代际号 (__cg) 与身份作用域摘要 (__ca)，不会跨用户/跨门店串读。
      // 返回给浏览器的实际响应仍显式设为 private, no-store, max-age=0，
      // 防止浏览器用本地私有缓存吞掉写后强制刷新请求。
      const edgeCacheRes = c.res.clone();
      edgeCacheRes.headers.set('Cache-Control', `public, max-age=${ttlSeconds}`);
      edgeCacheRes.headers.set('X-Cache', 'MISS');

      c.res.headers.set('Cache-Control', 'private, no-store, max-age=0');
      c.res.headers.set('X-Cache', 'MISS');

      scheduleBackgroundTask(c, cache.put(cacheKey, edgeCacheRes));
    }
  };
}

/**
 * 缓存失效工具
 * @param {string|string[]} urlsOrScopes - 要失效的 Scope 常量或 URL 列表
 */
export async function invalidateCache(urlsOrScopes, env = null) {
  const list = Array.isArray(urlsOrScopes) ? urlsOrScopes : [urlsOrScopes];
  if (list.length === 0) return;

  // P-H1：失效按强类型 scope 递增代际（单次并发 KV 写 / scope）
  await bumpCacheGeneration(env, scopesFromUrls(list));
}

/**
 * 路由层安全缓存失效调度（封装 executionCtx try/catch 与 Promise.catch）
 * @param {Object} c - Hono context
 * @param {string|string[]} urlsOrScopes - 待失效 Scope 或 URL 列表
 */
export function scheduleCacheScopeInvalidation(c, urlsOrScopes) {
  safeWaitUntil(c, () => invalidateCache(urlsOrScopes, c?.env), 'cache-scope-invalidation');
}

/**
 * 获取商品相关的缓存 URL 列表（保留以兼容既有单测与工具调用）
 * @param {Object} c - Hono context
 * @returns {string[]}
 */
export function getProductCacheUrls(c) {
  const baseUrl = new URL(c.req.url).origin;
  return [
    `${baseUrl}/api/manage/products`,
    `${baseUrl}/api/manage/products?page=1&limit=20`,
    `${baseUrl}/api/manage/products/filters`,
    `${baseUrl}/api/manage/products/variants`,
    `${baseUrl}/api/manage/products/variants?page=1&limit=50`,
    `${baseUrl}/api/manage/products/variants?search=&page=1&limit=50`,
  ];
}
