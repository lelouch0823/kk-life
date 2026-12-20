import { publishSingleDomainEventAndPoll } from '../../lib/hono/_shared/domain-outbox.js';
import { CACHE_SCOPES } from '../../lib/hono/_shared/cache-generation.js';
import {
  invalidateCache,
  scheduleCacheScopeInvalidation,
} from '../../lib/hono/middleware/cache.js';

export async function scheduleCategoryCacheInvalidation(c) {
  // 分类变更同时影响管理端分类树、管理端商品筛选/联想与销售端目录快照（补齐缺失的 MANAGE_PRODUCTS）
  const targets = [
    CACHE_SCOPES.MANAGE_CATEGORIES,
    CACHE_SCOPES.MANAGE_PRODUCTS,
    CACHE_SCOPES.SALES_PRODUCTS,
  ];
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

  // 在写响应返回前同步递增商品、销售商品（含 FileDeliveryService Tier 1 快照）与库存看板缓存代际，
  // 消除商品下架/改非卖品/变体图变更后的撤权滞后与 Outbox 异步时序竞态。
  const syncTargets = [
    CACHE_SCOPES.MANAGE_PRODUCTS,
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
