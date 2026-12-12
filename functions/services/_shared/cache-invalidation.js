import { publishSingleDomainEventAndPoll } from '../../lib/hono/_shared/domain-outbox.js';
import {
  getProductCacheUrls,
  invalidateCache,
  scheduleCacheScopeInvalidation,
} from '../../lib/hono/middleware/cache.js';

export async function scheduleCategoryCacheInvalidation(c) {
  if (!c?.req?.url) return;
  const origin = new URL(c.req.url).origin;
  const urls = [`${origin}/api/manage/categories`];
  try {
    await invalidateCache(urls, c?.env);
  } catch (err) {
    console.error('[CategoryCache] Synchronous scope invalidation failed:', err?.message || err);
    scheduleCacheScopeInvalidation(c, urls);
  }
}

export async function scheduleProductCacheInvalidation(
  c,
  { eventType = 'product_updated', productIds = [] } = {},
  publishOptions = undefined
) {
  const normalizedProductIds = [...new Set((productIds || []).filter(Boolean))];
  const primaryProductId = normalizedProductIds.length === 1 ? normalizedProductIds[0] : null;

  // 在写响应返回前同步递增商品接口缓存代际（单次 scope 写 + 清 isolate 备忘），
  // 消除 Outbox/waitUntil 异步失效与前端写后立即重拉列表之间的时序竞态。
  if (c?.req?.url) {
    try {
      await invalidateCache(getProductCacheUrls(c), c?.env);
    } catch (err) {
      console.error('[ProductCache] Synchronous scope invalidation failed:', err?.message || err);
    }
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
