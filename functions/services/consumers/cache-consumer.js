/**
 * DomainOutboxConsumers — 缓存失效 consumer
 *
 * 根据领域事件类型执行读模型（统计投影、变体快照）刷新，并基于声明式 `CACHE_SCOPES`
 * 递增受影响资源的边缘缓存代际（不强依赖真实 `baseUrl`）。
 */
import { safeJsonParse } from '../../api/utils/json.js';
import { CACHE_SCOPES } from '../../lib/hono/_shared/cache-generation.js';
import {
  getManageStatsCacheUrls,
  getDashboardCacheUrls,
  getInventoryDashboardCacheUrls,
  getOrderAndSalespersonCacheUrls,
  getOrderNotificationCacheUrls,
  getPurchaseOrderCacheUrls,
  getOrderAnalyticsCacheUrls,
} from '../_shared/cache-urls.js';
import {
  createBaseContext,
  createCacheContext,
  getMemoizedAllSalespersonAccessTokens,
  getMemoizedSalespersonAccessTokens,
  invalidateCacheOnce,
  isOrderMutationEvent,
  resetMemoizedSalespersonTokens,
  resolvePurchaseOrderId,
  resolveSafeCacheOrigin,
  resolveSalespersonId,
  shouldRefreshDashboardProjection,
  shouldRefreshManageStatsProjection,
} from './_shared.js';
import { refreshReadModels } from './read-model-refresher.js';
import { isSalespersonCacheEvent, resolveOrderAffectedProductIds } from './_cache-helpers.js';
import { collectProductSurfaceCacheUrls, CACHE_URL_RESOLVERS } from './cache-url-resolvers.js';

// ─── 缓存 URL / Scope 解析 ───────────────────────────────────

async function resolveExpandedCacheUrls({ db, event, baseUrl, payload, state }) {
  const ctx = createBaseContext(baseUrl);
  const eventType = event.event_type;

  for (const [match, resolve] of CACHE_URL_RESOLVERS) {
    if (match(eventType)) {
      return resolve({ db, ctx, event, baseUrl, payload, state });
    }
  }

  return [];
}

// ─── 主入口 ───────────────────────────────────────────────

export async function invalidateReceiptCaches({ db, env, event, baseUrl, state }) {
  // 读模型刷新不依赖 baseUrl（仅需 D1），先刷新投影再递增缓存代际，确保读者不会把旧投影重新写入新代际
  await refreshReadModels({ db, event, state });

  // 声明式 CACHE_SCOPES 不依赖真实外部域名：即使 baseUrl 缺失（如无 APP_BASE_URL 的运维重放）
  // 也能使用内部安全 origin 解析出精确的资源 scope 并递增 KV 代际
  const effectiveOrigin = resolveSafeCacheOrigin(baseUrl);

  const payload = safeJsonParse(
    typeof event?.payload_json === 'string' ? event.payload_json || null : null,
    {}
  );

  if (isSalespersonCacheEvent(event?.event_type)) {
    resetMemoizedSalespersonTokens(state);
  }

  const projectionUrls = [];
  if (
    shouldRefreshManageStatsProjection(event?.event_type) ||
    shouldRefreshDashboardProjection(event?.event_type)
  ) {
    const projectionCtx = createBaseContext(effectiveOrigin);
    if (shouldRefreshManageStatsProjection(event?.event_type)) {
      projectionUrls.push(...getManageStatsCacheUrls(projectionCtx), CACHE_SCOPES.MANAGE_STATS);
    }
    if (shouldRefreshDashboardProjection(event?.event_type)) {
      projectionUrls.push(...getDashboardCacheUrls(projectionCtx));
    }
  }

  if (isOrderMutationEvent(event?.event_type)) {
    const ctx = createCacheContext(effectiveOrigin);
    const salesTokens = await getMemoizedSalespersonAccessTokens(
      db,
      [resolveSalespersonId(payload)].filter(Boolean),
      state
    );
    const allSalesTokens = await getMemoizedAllSalespersonAccessTokens(db, state);
    const affectedProductIds = await resolveOrderAffectedProductIds(db, event, payload);
    const urls = [
      ...getOrderAndSalespersonCacheUrls(ctx, { salesTokens }),
      ...getOrderNotificationCacheUrls(ctx, { salesTokens }),
      ...getInventoryDashboardCacheUrls(ctx),
      CACHE_SCOPES.MANAGE_ORDERS,
      CACHE_SCOPES.SALES_ORDERS,
      CACHE_SCOPES.MANAGE_GOODS_OVERVIEW,
      CACHE_SCOPES.MANAGE_INVENTORY_DASHBOARD,
      CACHE_SCOPES.MANAGE_NOTIFICATIONS,
      CACHE_SCOPES.SALES_NOTIFICATIONS,
      ...projectionUrls,
    ];

    for (const url of await collectProductSurfaceCacheUrls({
      db,
      ctx,
      salesTokens: allSalesTokens,
      productIds: affectedProductIds,
    })) {
      urls.push(url);
    }

    await invalidateCacheOnce([...new Set(urls)], state, env || state?.env);
    return;
  }

  const expandedUrls = await resolveExpandedCacheUrls({
    db,
    event,
    baseUrl: effectiveOrigin,
    payload,
    state,
  });
  if (expandedUrls.length > 0 || projectionUrls.length > 0) {
    await invalidateCacheOnce(
      [...new Set([...expandedUrls, ...projectionUrls])],
      state,
      env || state?.env
    );
    return;
  }

  const purchaseOrderId = resolvePurchaseOrderId(event, payload);
  const ctx = createCacheContext(effectiveOrigin, purchaseOrderId);
  const urls = [
    ...getPurchaseOrderCacheUrls(ctx, purchaseOrderId),
    ...getOrderAnalyticsCacheUrls(ctx),
    CACHE_SCOPES.MANAGE_PURCHASE_ORDERS,
    CACHE_SCOPES.MANAGE_INVENTORY_DASHBOARD,
    ...projectionUrls,
  ];

  await invalidateCacheOnce([...new Set(urls)], state, env || state?.env);
}
