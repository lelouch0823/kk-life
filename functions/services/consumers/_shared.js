/**
 * DomainOutboxConsumers — 共享工具函数
 *
 * 被多个 consumer 复用的状态管理、声明式缓存失效与销售令牌记忆化辅助逻辑。
 * 纯事件谓词独立置于 `./_event-predicates.js`，彻底消除与 `read-model-refresher.js` 的循环依赖。
 */
import { invalidateCache } from '../../lib/hono/middleware/cache.js';
import {
  bumpCacheGeneration,
  scopesFromUrls,
} from '../../lib/hono/_shared/cache-generation.js';
import {
  getSalespersonAccessTokens,
  getAllSalespersonAccessTokens,
} from '../../lib/hono/_shared/route-helpers.js';

export {
  asArray,
  isOrderDomainEvent,
  isOrderMutationEvent,
  isProcurementProgressOnlyEvent,
  isReminderDomainEvent,
  isShortageClosureDomainEvent,
  resolveCanonicalEventId,
  resolveOrderId,
  resolvePurchaseOrderId,
  resolveSalespersonId,
  shouldRefreshDashboardProjection,
  shouldRefreshManageStatsProjection,
} from './_event-predicates.js';

export const INTERNAL_CACHE_ORIGIN = 'https://cache.internal';

// ─── 通用上下文构造 ─────────────────────────────────────────

export function resolveSafeCacheOrigin(baseUrl) {
  const candidate = String(baseUrl || '').trim();
  if (!candidate || candidate === 'null') {
    return INTERNAL_CACHE_ORIGIN;
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.origin && parsed.origin !== 'null') {
      return parsed.origin;
    }
  } catch {
    // 忽略非法 URL，回退到内部声明式 origin（仅用于推导 scope 前缀）
  }
  return INTERNAL_CACHE_ORIGIN;
}

export function createCacheContext(baseUrl, purchaseOrderId = null) {
  const origin = resolveSafeCacheOrigin(baseUrl);
  const url = purchaseOrderId
    ? `${origin}/api/manage/purchase-orders/${purchaseOrderId}`
    : `${origin}/api/manage/purchase-orders`;

  return {
    req: {
      url,
    },
  };
}

export function createBaseContext(baseUrl, path = '/api/manage/orders') {
  const origin = resolveSafeCacheOrigin(baseUrl);
  return {
    req: {
      url: `${origin}${path}`,
    },
  };
}

// ─── Poller 单轮共享状态管理 ──────────────────────────────────

export function createPollerState() {
  return {
    invalidatedUrls: new Set(),
    invalidatedScopes: new Set(),
    allSalesTokens: null,
    salesTokensById: new Map(),
    refreshedReadModels: new Set(),
    readModelRefreshes: new Map(),
    services: {},
  };
}

export function getPollerState(state) {
  if (!state || typeof state !== 'object') {
    return null;
  }

  const defaults = createPollerState();
  for (const [key, defaultValue] of Object.entries(defaults)) {
    if (
      state[key] === undefined ||
      state[key] === null ||
      (defaultValue instanceof Set && !(state[key] instanceof Set)) ||
      (defaultValue instanceof Map && !(state[key] instanceof Map))
    ) {
      state[key] = defaultValue;
    }
  }

  return state;
}

export function resetMemoizedSalespersonTokens(state) {
  const sharedState = getPollerState(state);
  if (!sharedState) {
    return;
  }

  sharedState.allSalesTokens = null;
  if (sharedState.salesTokensById instanceof Map) {
    sharedState.salesTokensById.clear();
  } else {
    sharedState.salesTokensById = new Map();
  }
}

export async function getMemoizedSalespersonAccessTokens(db, salespersonIds = [], state) {
  const sharedState = getPollerState(state);
  const ids = [...new Set((salespersonIds || []).filter(Boolean))].sort();
  if (ids.length === 0) {
    return [];
  }

  if (!sharedState) {
    return getSalespersonAccessTokens(db, ids);
  }

  const cacheKey = ids.join(',');
  if (sharedState.salesTokensById.has(cacheKey)) {
    return await sharedState.salesTokensById.get(cacheKey);
  }

  const tokensPromise = Promise.resolve(getSalespersonAccessTokens(db, ids))
    .then((tokens) => {
      sharedState.salesTokensById.set(cacheKey, tokens);
      return tokens;
    })
    .catch((error) => {
      sharedState.salesTokensById.delete(cacheKey);
      throw error;
    });

  sharedState.salesTokensById.set(cacheKey, tokensPromise);
  return await tokensPromise;
}

export async function getMemoizedAllSalespersonAccessTokens(db, state) {
  const sharedState = getPollerState(state);
  if (!sharedState) {
    return getAllSalespersonAccessTokens(db);
  }

  if (Array.isArray(sharedState.allSalesTokens)) {
    return sharedState.allSalesTokens;
  }
  if (sharedState.allSalesTokens) {
    return await sharedState.allSalesTokens;
  }

  const tokensPromise = Promise.resolve(getAllSalespersonAccessTokens(db))
    .then((tokens) => {
      sharedState.allSalesTokens = tokens;
      return tokens;
    })
    .catch((error) => {
      sharedState.allSalesTokens = null;
      throw error;
    });

  sharedState.allSalesTokens = tokensPromise;
  return await tokensPromise;
}

/**
 * 按声明式 Scope（或 URL 自动归约的 Scope）执行代际递增失效。
 *
 * SOTA 不变量（OUT-06）：
 * 1. 当存在 `env.KV` 时直接调用 `bumpCacheGeneration(..., { throwOnError: true })`，
 *    任何 KV 写入失败都会抛回 Outbox 触发重试，绝不静默吞错；
 * 2. 仅在底层代际递增成功后才写入 `sharedState.invalidatedScopes`，
 *    避免首个任务失败后污染单轮状态导致同轮后续任务误跳过失效。
 */
export async function invalidateCacheOnce(urlsOrScopes, state, env = null) {
  const rawItems = [...new Set((Array.isArray(urlsOrScopes) ? urlsOrScopes : [urlsOrScopes]).filter(Boolean))];
  if (rawItems.length === 0) return [];

  const scopes = scopesFromUrls(rawItems);
  if (scopes.length === 0) return [];

  const sharedState = getPollerState(state);
  const freshScopes = sharedState
    ? scopes.filter((scope) => !sharedState.invalidatedScopes.has(scope))
    : scopes;

  if (freshScopes.length === 0) {
    return [];
  }

  if (env?.KV) {
    await bumpCacheGeneration(env, freshScopes, { throwOnError: true });
  } else {
    await invalidateCache(freshScopes, env);
  }

  if (sharedState) {
    for (const scope of freshScopes) {
      sharedState.invalidatedScopes.add(scope);
    }
  }

  return freshScopes;
}
