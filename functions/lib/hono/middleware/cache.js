/**
 * 边缘缓存中间件
 * 使用 Cloudflare Cache API 缓存 GET 请求响应
 * 支持 ETag 条件请求
 */

import { sha256Hex } from '../../../_shared/utils.js';
import { safeWaitUntil } from '../../async/wait-until.js';
import { bumpCacheGeneration, getCacheGeneration, scopeFromUrl, scopesFromUrls } from '../_shared/cache-generation.js';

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
  // 此前仅归一化空值与 '*/*'，其他变体会产生独立缓存条目，而失效逻辑
  // 只删除两种固定形态 —— 这些条目在 TTL 内永远无法被主动失效。
  const jsonMatch = /application\/[\w.+-]*json/i.test(normalized) || normalized === '*/*';
  if (!normalized || jsonMatch) {
    return 'application/json';
  }
  return normalized;
}

function createCacheRequest(url, accept = 'application/json', { generation = null, actorDigest = null } = {}) {
  const headers = { Accept: normalizeAcceptHeader(accept) };
  // Cloudflare Cache API 仅按 Request URL 区分缓存键，自定义请求头会被边缘忽略；
  // 必须将代际号 (__cg) 与身份作用域摘要 (__ca) 编码进合成缓存键 URL 参数，防止跨用户/跨门店串读。
  const normalizedUrl = new URL(normalizeCacheUrl(url));
  if (generation != null) {
    headers['X-Cache-Gen'] = String(generation);
    normalizedUrl.searchParams.set('__cg', String(generation));
  }
  if (actorDigest) {
    headers['X-Cache-Actor'] = actorDigest;
    normalizedUrl.searchParams.set('__ca', actorDigest);
  }
  normalizedUrl.searchParams.sort();
  return new Request(normalizedUrl.toString(), {
    method: 'GET',
    headers,
  });
}

/** 认证主体摘要（包含 role/permissions/tokenVersion/dataScope，权限变更即切换缓存键） */
export async function getActorDigest(c) {
  const user = typeof c?.get === 'function' ? c.get('user') : null;
  const salesperson = typeof c?.get === 'function' ? c.get('salesperson') : null;
  const identity = user?.id || user?.sub || (salesperson?.id ? `sp:${salesperson.id}` : null);
  if (!identity) return null;

  const dataScope = typeof c?.get === 'function' ? c.get('dataScope') : null;
  const rolePart = user?.role ? `:role:${user.role}` : '';
  const permissionsPart =
    Array.isArray(user?.permissions) && user.permissions.length > 0
      ? `:perms:${[...new Set(user.permissions)].sort().join(',')}`
      : '';
  const tokenVersion = user?.tokenVersion ?? user?.tv ?? salesperson?.tokenVersion ?? 1;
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
    `${identity}${rolePart}${permissionsPart}${tokenVersionPart}${scopePart}${costPart}${salesStoresPart}`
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
    const [generation, actorDigest] = await Promise.all([
      getCacheGeneration(c.env, scope),
      getActorDigest(c),
    ]);
    const cacheKey = createCacheRequest(c.req.url, c.req.header('Accept'), {
      generation,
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

    // 仅缓存成功响应
    if (c.res && c.res.ok) {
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
 * @param {string|string[]} urls - 要失效的 URL 或 URL 数组
 */
export async function invalidateCache(urls, env = null) {
  const urlArray = Array.isArray(urls) ? urls : [urls];
  if (urlArray.length === 0) return;

  // P-H1：失效改为按 scope 递增代际（单次 KV 写/ scope）。
  // 旧实现按 URL 双写 cache.delete，订单事件可产生数百个 subrequest
  // 并在失败重试时正反馈放大；代际失效与 URL 数量解耦。
  await bumpCacheGeneration(env, scopesFromUrls(urlArray));
}

/**
 * 路由层安全缓存失效调度（封装 executionCtx try/catch 与 Promise.catch）
 * @param {Object} c - Hono context
 * @param {string|string[]} urls - 待失效 URL 或 URL 数组
 */
export function scheduleCacheScopeInvalidation(c, urls) {
  safeWaitUntil(c, () => invalidateCache(urls, c?.env), 'cache-scope-invalidation');
}

/**
 * 获取商品相关的缓存 URL 列表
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
