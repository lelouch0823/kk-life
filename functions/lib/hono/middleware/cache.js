/**
 * 边缘缓存中间件
 * 使用 Cloudflare Cache API 缓存 GET 请求响应
 * 支持 ETag 条件请求
 */

import { sha256Hex } from '../../../_shared/utils.js';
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

/** 认证主体摘要（无主体时返回 null，键退化为全局共享） */
async function getActorDigest(c) {
  const user = typeof c?.get === 'function' ? c.get('user') : null;
  const salesperson = typeof c?.get === 'function' ? c.get('salesperson') : null;
  const identity = user?.id || user?.sub || (salesperson?.id ? `sp:${salesperson.id}` : null);
  if (!identity) return null;
  const dataScope = typeof c?.get === 'function' ? c.get('dataScope') : null;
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
  const hex = await sha256Hex(`${identity}${scopePart}${costPart}${salesStoresPart}`);
  return hex.substring(0, 16);
}

function scheduleBackgroundTask(c, promise) {
  const guarded = Promise.resolve(promise).catch((err) => {
    console.error('[Cache] Background cache put failed:', err);
  });
  try {
    c?.executionCtx?.waitUntil(guarded);
  } catch {
    // 非 Workers 环境或测试上下文缺失 executionCtx 时安全降级
  }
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
      // 添加缓存命中标记
      const response = new Response(cached.body, cached);
      response.headers.set('X-Cache', 'HIT');
      return response;
    }

    // 执行下游处理
    await next();

    // 仅缓存成功响应
    if (c.res && c.res.ok) {
      // private：这些端点都在认证/权限门之后，禁止浏览器/共享代理缓存副本；
      // 边缘侧仍由上方显式 cache.put 控制（Cache API 不受该头影响）
      c.res.headers.set('Cache-Control', `private, max-age=${ttlSeconds}`);
      c.res.headers.set('X-Cache', 'MISS');

      if (etagMode === 'body-hash') {
        const bodyText = await c.res.clone().text();
        const hashHex = await sha256Hex(bodyText);
        c.res.headers.set('ETag', `"${hashHex.substring(0, 16)}"`);
      }

      // 保持原始响应对象作为最终返回值，仅克隆一份用于异步写缓存，
      // 避免在 Hono app.request() 场景下返回不可再次读取的 body。
      scheduleBackgroundTask(c, cache.put(cacheKey, c.res.clone()));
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
  const promise = Promise.resolve(invalidateCache(urls, c?.env)).catch((err) => {
    console.error('[Cache] Background cache invalidation failed:', err);
  });
  try {
    c?.executionCtx?.waitUntil(promise);
  } catch {
    // 非 Workers 上下文缺失 executionCtx 时安全降级
  }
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
