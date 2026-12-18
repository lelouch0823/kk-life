import { publishSingleDomainEventAndPoll } from '../../lib/hono/_shared/domain-outbox.js';
import { CACHE_SCOPES } from '../../lib/hono/_shared/cache-generation.js';
import {
  getProductCacheUrls,
  invalidateCache,
  scheduleCacheScopeInvalidation,
} from '../../lib/hono/middleware/cache.js';

export async function scheduleCategoryCacheInvalidation(c) {
  const targets = c?.req?.url
    ? [
        `${new URL(c.req.url).origin}/api/manage/categories`,
        CACHE_SCOPES.MANAGE_CATEGORIES,
        CACHE_SCOPES.SALES_PRODUCTS,
      ]
    : [CACHE_SCOPES.MANAGE_CATEGORIES, CACHE_SCOPES.SALES_PRODUCTS];
  try {
    await invalidateCache(targets, c?.env);
  } catch (err) {
    console.error('[CategoryCache] Synchronous scope invalidation failed:', err?.message || err);
    scheduleCacheScopeInvalidation(c, targets);
  }
}

export async function scheduleProductCacheInvalidation(
  c,
  { eventType = 'product_updated', productIds = [] } = {},
  publishOptions = undefined
) {
  const normalizedProductIds = [...new Set((productIds || []).filter(Boolean))];
  const primaryProductId = normalizedProductIds.length === 1 ? normalizedProductIds[0] : null;

  // 在写响应返回前同步递增商品、销售商品与库存看板缓存代际（单次 scope 写 + 清 isolate 备忘），
  // 消除 Outbox/waitUntil 异步失效与前端写后立即重拉列表之间的时序竞态。
  const syncTargets = [
    ...(c?.req?.url ? getProductCacheUrls(c) : [CACHE_SCOPES.MANAGE_PRODUCTS]),
    CACHE_SCOPES.SALES_PRODUCTS,
    CACHE_SCOPES.MANAGE_INVENTORY_DASHBOARD,
  ];
  try {
    await invalidateCache(syncTargets, c?.env);
  } catch (err) {
    console.error('[ProductCache] Synchronous scope invalidation failed:', err?.message || err);
  }

  await publishSingleDomainEventAndPoll(
    c,
    {
      event_type: eventType,
      aggregate_type: 'product',
      aggregate_id: primaryProductId || normalizedProductIds[0] || 'products',
      payload: {
        product_id: primaryProductId,
        product_ids: normalizedProductIds,
      },
    },
    `${eventType}:${primaryProductId || normalizedProductIds[0] || 'products'}`,
    publishOptions
  );
}
