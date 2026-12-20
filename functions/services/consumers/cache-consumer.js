/**
 * DomainOutboxConsumers — 缓存失效 consumer
 *
 * 根据领域事件类型执行读模型（统计投影、变体快照）刷新，并基于强类型 `CACHE_SCOPES`
 * 并发递增受影响资源的边缘缓存代际（彻底清除废弃 `/api/sales/:token/*` 路径与全表查 token）。
 */
import { safeJsonParse } from '../../api/utils/json.js';
import { CACHE_SCOPES } from '../../lib/hono/_shared/cache-generation.js';
import {
  getDashboardCacheUrls,
  getInventoryDashboardCacheUrls,
  getManageStatsCacheUrls,
  getOrderAnalyticsCacheUrls,
  getOrderAndSalespersonCacheUrls,
  getOrderNotificationCacheUrls,
  getPurchaseOrderCacheUrls,
} from '../_shared/cache-urls.js';
import {
  invalidateCacheOnce,
  isOrderMutationEvent,
  shouldRefreshDashboardProjection,
  shouldRefreshManageStatsProjection,
} from './_shared.js';
import { refreshReadModels } from './read-model-refresher.js';
import { resolveOrderAffectedProductIds } from './_cache-helpers.js';
import {
  CACHE_URL_RESOLVERS,
  collectProductSurfaceCacheUrls,
} from './cache-url-resolvers.js';

// ─── 缓存 Scope 解析 ──────────────────────────────────────────

async function resolveExpandedCacheScopes({ db, event, payload, state }) {
  const eventType = event.event_type;

  for (const [match, resolve] of CACHE_URL_RESOLVERS) {
    if (match(eventType)) {
      return resolve({ db, event, payload, state });
    }
  }

  return [];
}

// ─── 主入口 ───────────────────────────────────────────────

export async function invalidateReceiptCaches({ db, env, event, state }) {
  // 读模型刷新不依赖 baseUrl（仅需 D1），先刷新投影再递增缓存代际，确保读者不会把旧投影重新写入新代际
  await refreshReadModels({ db, event, state });

  const payload = safeJsonParse(
    typeof event?.payload_json === 'string' ? event.payload_json || null : null,
    {}
  );

  const projectionScopes = [];
  if (shouldRefreshManageStatsProjection(event?.event_type)) {
    projectionScopes.push(...getManageStatsCacheUrls());
  }
  if (shouldRefreshDashboardProjection(event?.event_type)) {
    projectionScopes.push(...getDashboardCacheUrls());
  }

  if (isOrderMutationEvent(event?.event_type)) {
    const affectedProductIds = await resolveOrderAffectedProductIds(db, event, payload);
    const scopes = [
      ...getOrderAndSalespersonCacheUrls(),
      ...getOrderNotificationCacheUrls(),
      ...getInventoryDashboardCacheUrls(),
      CACHE_SCOPES.MANAGE_ORDERS,
      CACHE_SCOPES.SALES_ORDERS,
      CACHE_SCOPES.SALES_STATS,
      CACHE_SCOPES.MANAGE_GOODS_OVERVIEW,
      CACHE_SCOPES.MANAGE_INVENTORY_DASHBOARD,
      CACHE_SCOPES.MANAGE_NOTIFICATIONS,
      CACHE_SCOPES.SALES_NOTIFICATIONS,
      ...projectionScopes,
    ];

    for (const scope of await collectProductSurfaceCacheUrls({
      db,
      productIds: affectedProductIds,
    })) {
      scopes.push(scope);
    }

    await invalidateCacheOnce([...new Set(scopes)], state, env || state?.env);
    return;
  }

  const expandedScopes = await resolveExpandedCacheScopes({
    db,
    event,
    payload,
    state,
  });
  if (expandedScopes.length > 0 || projectionScopes.length > 0) {
    await invalidateCacheOnce(
      [...new Set([...expandedScopes, ...projectionScopes])],
      state,
      env || state?.env
    );
    return;
  }

  const scopes = [
    ...getPurchaseOrderCacheUrls(),
    ...getOrderAnalyticsCacheUrls(),
    CACHE_SCOPES.MANAGE_PURCHASE_ORDERS,
    CACHE_SCOPES.MANAGE_INVENTORY_DASHBOARD,
    ...projectionScopes,
  ];

  await invalidateCacheOnce([...new Set(scopes)], state, env || state?.env);
}
