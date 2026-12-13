/**
 * KV 缓存工具
 * 用于缓存热点数据（品牌列表、品类列表、统计数据等）
 *
 * SOTA 加固（CORE-11）：
 * 1. 基于 `WeakMap<KVNamespace, Map>` 的跨实例 singleflight 池（防止按请求创建 KVCache 实例导致击穿）。
 * 2. 写入路径统一经 `safeWaitUntil(executionCtx, ...)` 调度，杜绝 Workers 响应返回后浮动 Promise 被丢弃。
 * 3. `data === undefined` 跳过写入，防止 `JSON.stringify(undefined)` 报错。
 */

import { safeWaitUntil } from '../async/wait-until.js';

const MAX_INFLIGHT_PER_KV = 512;
const kvInflightPools = new WeakMap();

function getInflightMapForKv(kv) {
  let pool = kvInflightPools.get(kv);
  if (!pool) {
    pool = new Map();
    kvInflightPools.set(kv, pool);
  }
  return pool;
}

/**
 * 创建 KV 缓存实例
 * @param {import('@cloudflare/workers-types').KVNamespace} kv
 * @param {Object} [options]
 * @param {number} [options.defaultTtl=300] 默认 TTL（秒）
 * @param {any} [options.executionCtx=null] Workers ExecutionContext 或 Hono Context（用于 waitUntil 写缓存）
 * @returns {KVCache}
 */
export function createKVCache(kv, { defaultTtl = 300, executionCtx = null } = {}) {
  if (!kv) {
    return {
      async get(_key, fetcher) {
        return fetcher();
      },
      async invalidate() {},
      async set() {},
    };
  }

  const inflightRequests = getInflightMapForKv(kv);

  return {
    /**
     * 获取缓存数据，缓存未命中时调用 fetcher
     * @param {string} key 缓存 key
     * @param {() => Promise<T>} fetcher 缓存未命中时的数据获取函数
     * @param {Object} [options]
     * @param {number} [options.ttl] TTL（秒），覆盖默认值
     * @param {any} [options.executionCtx] 单次调用覆盖的 ExecutionContext
     * @returns {Promise<T>}
     */
    async get(key, fetcher, { ttl = defaultTtl, executionCtx: callCtx = executionCtx } = {}) {
      try {
        const cached = await kv.get(key, 'json');
        if (cached !== null) return cached;
      } catch (err) {
        console.warn(`[KVCache] Read error for key "${key}":`, err?.message || err);
      }

      if (inflightRequests.has(key)) {
        return inflightRequests.get(key);
      }

      const fetchPromise = Promise.resolve()
        .then(() => fetcher())
        .finally(() => {
          inflightRequests.delete(key);
        });

      if (inflightRequests.size < MAX_INFLIGHT_PER_KV) {
        inflightRequests.set(key, fetchPromise);
      }

      const data = await fetchPromise;

      if (data !== undefined) {
        const serialized = JSON.stringify(data);
        if (serialized !== undefined) {
          safeWaitUntil(
            callCtx,
            () => kv.put(key, serialized, { expirationTtl: ttl }),
            `kv-cache:${key}`
          );
        }
      }

      return data;
    },

    /**
     * 设置缓存
     * @param {string} key
     * @param {any} data
     * @param {Object} [options]
     * @param {number} [options.ttl]
     */
    async set(key, data, { ttl = defaultTtl } = {}) {
      if (data === undefined) return;
      try {
        const serialized = JSON.stringify(data);
        if (serialized === undefined) return;
        await kv.put(key, serialized, { expirationTtl: ttl });
      } catch (err) {
        console.warn(`[KVCache] Write error for key "${key}":`, err?.message || err);
      }
    },

    /**
     * 失效缓存
     * @param {string|string[]} keys
     */
    async invalidate(keys) {
      const keyList = Array.isArray(keys) ? keys : [keys];
      await Promise.allSettled(keyList.map((key) => kv.delete(key)));
    },
  };
}

/**
 * 常用缓存 key 前缀
 */
export const CACHE_KEYS = {
  /** 品牌+品类列表（变化极少，TTL 1小时） */
  FILTERS_BRANDS_CATEGORIES: 'cache:filters:brands_categories',
  /** 仪表盘统计（可接受短暂延迟，TTL 2分钟） */
  DASHBOARD_STATS: 'cache:dashboard:stats',
  /** 活跃销售员列表（TTL 10分钟） */
  SALES_ACTIVE_LIST: 'cache:sales:active_list',
  /** 上传趋势统计（TTL 2分钟） */
  STATS_UPLOADS: 'cache:stats:uploads',
};
