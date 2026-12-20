/**
 * 缓存代际失效（审查 P-H1/S-L6/CORE-11）
 * ============================================
 *
 * - 强类型 `CACHE_SCOPES` 常量注册表，完整覆盖全站所有挂载 `withCache` 的活跃路由 scope；
 * - isolate 内 `generationMemo` 与 `localGenerations` 严格有界（MAX_GENERATION_SCOPES = 512）；
 * - `kvGet` 严格区分“KV 瞬态异常”与“键为空”，KV 异常绝不写入 `generationMemo` 并返回 `bypass: true`；
 * - `bumpCacheGeneration` 采用防冻钟碰撞代际号 `${Date.now()}-${random8}` 并以 `Promise.allSettled`
 *   并发写 KV，兼容 `(env, scopes, options)` 与 `(scopes, env, options)` 两种调用顺序。
 */

const MEMO_TTL_MS = 5000;
const GENERATION_KEY_PREFIX = 'cache:gen:';
export const MAX_GENERATION_SCOPES = 512;

export const CACHE_SCOPES = Object.freeze({
  MANAGE_ORDERS: 'api:manage:orders',
  MANAGE_PRODUCTS: 'api:manage:products',
  MANAGE_INVENTORY_DASHBOARD: 'api:manage:inventory-dashboard',
  MANAGE_GOODS_OVERVIEW: 'api:manage:goods-overview',
  MANAGE_PURCHASE_ORDERS: 'api:manage:purchase-orders',
  MANAGE_NOTIFICATIONS: 'api:manage:notifications',
  MANAGE_DASHBOARD: 'api:manage:dashboard',
  MANAGE_ALBUMS: 'api:manage:albums',
  MANAGE_SHARES: 'api:manage:shares',
  MANAGE_TRASH: 'api:manage:trash',
  MANAGE_SALESPERSONS: 'api:manage:salespersons',
  SALES_NOTIFICATIONS: 'api:sales:notifications',
  SALES_PRODUCTS: 'api:sales:products',
  SALES_ORDERS: 'api:sales:orders',
  SALES_SPACES: 'api:sales:spaces',
  SALES_STATS: 'api:sales:stats',
  MANAGE_CATEGORIES: 'api:manage:categories',
  MANAGE_FEATURE_FLAGS: 'api:manage:feature-flags',
  MANAGE_SETTINGS: 'api:manage:settings',
  MANAGE_STORES: 'api:manage:stores',
  MANAGE_CUSTOMERS: 'api:manage:customers',
  MANAGE_MEMBERS: 'api:manage:members',
  MANAGE_FILES: 'api:manage:files',
  MANAGE_FOLDERS: 'api:manage:folders',
  MANAGE_SPACES: 'api:manage:spaces',
  MANAGE_STOCKTAKES: 'api:manage:stocktakes',
  MANAGE_STOCK_TRANSFERS: 'api:manage:stock-transfers',
  MANAGE_STATS: 'api:manage:stats',
  MANAGE_WEBHOOKS: 'api:manage:webhooks',
  MANAGE_TAGS: 'api:manage:tags',
  V1_ORDERS: 'api:v1:orders',
  V1_PRODUCTS: 'api:v1:products',
  V1_FILES: 'api:v1:files',
  V1_FOLDERS: 'api:v1:folders',
});

export const CACHE_SCOPE_SET = new Set(Object.values(CACHE_SCOPES));

// isolate 内有界代际备忘：避免每个缓存请求都打 KV，且防止任意路径遍历撑爆内存
const generationMemo = new Map(); // scope -> { value: string, at: number }
// 无 KV 环境的进程内有界代际计数
const localGenerations = new Map(); // scope -> number

function setBoundedMapEntry(map, key, value, { isExpired } = {}) {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= MAX_GENERATION_SCOPES) {
    if (typeof isExpired === 'function') {
      for (const [k, v] of map.entries()) {
        if (isExpired(v)) {
          map.delete(k);
        }
      }
    }
    while (map.size >= MAX_GENERATION_SCOPES) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
  }
  map.set(key, value);
}

function createNextGenerationToken() {
  const randomSuffix =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10).padEnd(8, '0');
  return `${Date.now()}-${randomSuffix}`;
}

/**
 * 从 URL 推导 resource scope（前 3 段路径，如 api:manage:orders）。
 */
export function scopeFromUrl(url) {
  try {
    const path = String(url || '').trim();
    if (!path) return 'api';
    const segments = path
      .replace(/^https?:\/\/[^/]+/, '')
      .split('?')[0]
      .split('/')
      .filter(Boolean);
    return segments.slice(0, 3).join(':') || 'api';
  } catch {
    return 'api';
  }
}

export function cacheGenerationKey(scope) {
  return `${GENERATION_KEY_PREFIX}${scope}`;
}

async function kvGet(env, scope) {
  const now = Date.now();
  const memo = generationMemo.get(scope);
  if (memo && now - memo.at < MEMO_TTL_MS) {
    return { generation: memo.value, bypass: false };
  }

  let value = null;
  try {
    value = await env.KV.get(cacheGenerationKey(scope));
  } catch (error) {
    // 严格区分“KV 瞬态异常”与“键不存在”：异常绝不写入 generationMemo，通知调用方本次跳过边缘缓存直接回源
    console.warn('[cache-generation] KV get failed, bypassing edge cache:', scope, error?.message || error);
    return { generation: null, bypass: true };
  }

  const resolved = value !== null && value !== undefined && value !== ''
    ? String(value)
    : String(localGenerations.get(scope) || 0);
  setBoundedMapEntry(
    generationMemo,
    scope,
    { value: resolved, at: now },
    { isExpired: (entry) => now - entry.at >= MEMO_TTL_MS }
  );
  return { generation: resolved, bypass: false };
}

/**
 * 读取 scope 当前代际号及异常绕过标记（供 `withCache` 与版本化 KV 快照原语使用）。
 * @returns {Promise<{ generation: string | null, bypass: boolean }>}
 */
export async function getCacheGenerationWithMeta(env, scope) {
  if (!env?.KV) {
    return { generation: String(localGenerations.get(scope) || 0), bypass: false };
  }
  return kvGet(env, scope);
}

/**
 * 读取 scope 当前代际号（用于缓存键）；KV 瞬态异常时返回 `null`（绝不缓存 `"0"`）。
 * @returns {Promise<string | null>}
 */
export async function getCacheGeneration(env, scope) {
  const { generation, bypass } = await getCacheGenerationWithMeta(env, scope);
  return bypass ? null : generation;
}

function resolveBumpArgs(first, second, options) {
  // 兼容 (scopes, env, options) 与历史 (env, scopes, options) 两种参数顺序
  if (typeof first === 'string' || Array.isArray(first)) {
    return {
      scopes: first,
      env: second,
      opts: options || {},
    };
  }
  return {
    env: first,
    scopes: second,
    opts: options || {},
  };
}

/**
 * 递增一个或多个 scope 的代际号。
 * 支持 `(env, scopes, { throwOnError })` 及 `(scopes, env, { throwOnError })`。
 */
export async function bumpCacheGeneration(first, second, options = {}) {
  const { env, scopes, opts } = resolveBumpArgs(first, second, options);
  const { throwOnError = false } = opts;

  const scopeList = [...new Set((Array.isArray(scopes) ? scopes : [scopes]).filter(Boolean))];
  if (scopeList.length === 0) return null;

  const nextGeneration = createNextGenerationToken();
  for (const scope of scopeList) {
    generationMemo.delete(scope);
    const nextLocal = (localGenerations.get(scope) || 0) + 1;
    setBoundedMapEntry(localGenerations, scope, nextLocal);
  }

  if (env?.KV) {
    const results = await Promise.allSettled(
      scopeList.map((scope) => env.KV.put(cacheGenerationKey(scope), nextGeneration))
    );
    let firstError = null;
    for (let i = 0; i < results.length; i += 1) {
      if (results[i].status === 'rejected') {
        const error = results[i].reason;
        console.error('[cache-generation] KV put failed:', scopeList[i], error);
        if (!firstError) firstError = error;
      }
    }
    if (throwOnError && firstError) {
      throw firstError;
    }
  }

  return nextGeneration;
}

/** URL / Scope 列表 → 去重后的 scope 集合 */
export function scopesFromUrls(urls) {
  return [
    ...new Set(
      (Array.isArray(urls) ? urls : [urls])
        .filter(Boolean)
        .map((item) => (CACHE_SCOPE_SET.has(item) ? item : scopeFromUrl(item)))
    ),
  ];
}

/** 测试隔离：清空 isolate 内备忘 */
export function resetCacheGenerationMemo() {
  generationMemo.clear();
  localGenerations.clear();
}

/** 诊断辅助：读取当前缓存备忘大小（仅测试/观测用途） */
export function getCacheGenerationMemoStats() {
  return {
    memoSize: generationMemo.size,
    localSize: localGenerations.size,
    maxSize: MAX_GENERATION_SCOPES,
  };
}
