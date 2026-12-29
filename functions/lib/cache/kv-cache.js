/**
 * Workers 安全双层缓存原语（KV + Isolate 有界内存）
 * =================================================
 *
 * SOTA 不变量（compatibility_date >= 2024-10-14 跨请求 Promise 安全）：
 * 1. 模块级与实例级缓存严格只保存**纯同步已解析不可变快照 + 短时数值时间戳**（`expiresAt`/`leaseUntil`/`version`），
 *    严禁存放任何 `Promise` / thenable 供跨请求 `await`（彻底消除 `handle_cross_request_promise_resolution` 500）；
 * 2. 任何 KV/D1 瞬态异常绝不写入缓存（杜绝瞬态错毒化导致永久降级）；
 * 3. 非关键 KV 回填统一经 `safeWaitUntil(executionCtx, ...)` 双层兜底异步落盘，并借助短时数值租约
 *    `kvPutLeases` 抑止冷启动并发写放大，绝不阻塞冷启动响应；
 * 4. 所有内存容器均严格有界（FIFO/LRU 驱逐）或按 DB 实例 WeakMap 隔离，零无界内存风险。
 */

import { safeWaitUntil } from '../async/wait-until.js';
import { getCacheGenerationWithMeta } from '../hono/_shared/cache-generation.js';

const MAX_LEASE_ENTRIES = 256;

function measureUtf8Bytes(text) {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text).length;
  }
  return String(text || '').length * 2;
}

function setBoundedEntry(map, key, value, maxSize) {
  if (map.has(key)) {
    map.delete(key);
  } else {
    while (map.size >= maxSize) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
  }
  map.set(key, value);
}

/**
 * 归一化 Workers 运行时上下文，支持 `{ env, executionCtx }`、Hono `c`、
 * Cloudflare Pages `context`（自带 `waitUntil`）或裸 `env`。
 * @param {any} runtime
 * @returns {{ env: any, executionCtx: any }}
 */
export function normalizeCacheRuntime(runtime) {
  if (!runtime || typeof runtime !== 'object') {
    return { env: null, executionCtx: null };
  }

  if ('env' in runtime && runtime.env && typeof runtime.env === 'object') {
    let executionCtx = null;
    try {
      const ctx = runtime.executionCtx;
      if (ctx && typeof ctx.waitUntil === 'function') {
        executionCtx = ctx;
      }
    } catch {
      executionCtx = null;
    }
    if (!executionCtx && typeof runtime.waitUntil === 'function') {
      executionCtx = runtime;
    }
    return { env: runtime.env, executionCtx };
  }

  return { env: runtime, executionCtx: null };
}

/**
 * 创建 Workers 安全的版本化 KV + Isolate 内存双层缓存。
 *
 * @param {Object} options
 * @param {string} options.keyPrefix - KV 键前缀（如 `sales:catalog:snapshot:v2:g:`）
 * @param {string[]} [options.scopes=[]] - 绑定的 `CACHE_SCOPES` 列表
 * @param {number} [options.kvTtlSeconds=600] - KV 过期秒数
 * @param {number} [options.memoryTtlMs=15000] - Isolate 内存缓存毫秒数
 * @param {number} [options.kvPutLeaseMs=5000] - 并发冷启动 KV 写抑止数值租约（毫秒）
 * @param {number} [options.maxBytes=4194304] - JSON 体积硬上限（字节）
 * @param {number} [options.maxMemoryEntries=1] - Isolate 内存最大条目数（严格有界）
 * @param {boolean} [options.requireKv=true] - 无 `env.KV` 时是否直接跳过并返回 `null`
 * @param {(value: any) => boolean} [options.validate] - 合法性校验器
 * @param {string} [options.label='versioned-kv-cache'] - 后台写入诊断标签
 */
export function createVersionedKvCache({
  keyPrefix,
  scopes = [],
  kvTtlSeconds = 600,
  memoryTtlMs = 15_000,
  kvPutLeaseMs = 5_000,
  maxBytes = 4 * 1024 * 1024,
  maxMemoryEntries = 1,
  requireKv = true,
  validate = (value) => value !== null && value !== undefined,
  label = 'versioned-kv-cache',
} = {}) {
  const scopeList = Array.isArray(scopes) ? scopes.filter(Boolean) : [scopes].filter(Boolean);
  const boundedMemoryLimit = Math.max(1, Math.trunc(Number(maxMemoryEntries) || 1));

  // 模块/闭包级严格仅存纯同步已解析数据与数值时间戳，绝不存放任何 Promise/thenable
  const memoryEntries = new Map(); // key -> { value: any, expiresAt: number }
  const kvPutLeases = new Map(); // key -> number (leaseUntil epoch ms)

  return {
    /**
     * 读取或构建当前代际快照。
     * 任意 KV/代际异常或超体积时返回 `null`，且不缓存错误状态。
     *
     * @param {Object} params
     * @param {any} params.env - Workers env 对象
     * @param {any} [params.executionCtx=null] - Workers ExecutionContext / Hono c / Pages context
     * @param {(meta: { generation: string, key: string }) => Promise<any>} [params.build] - 冷建回调
     * @param {boolean} [params.allowBuild=true] - 设为 `false` 时仅读内存与 KV，未命中直接返回 `null`（供 `/file/:id` 等高并发只读短路使用，严禁触发重型冷建风暴）
     */
    async get({ env, executionCtx = null, build, allowBuild = true } = {}) {
      if (!env || (requireKv && !env.KV)) {
        return null;
      }

      let generation = '0';
      if (scopeList.length > 0) {
        const metas = await Promise.all(
          scopeList.map((scope) => getCacheGenerationWithMeta(env, scope))
        );
        if (metas.some((meta) => meta.bypass || meta.generation === null)) {
          return null;
        }
        generation = metas.map((meta) => meta.generation).join(':');
      }

      const key = `${keyPrefix}${generation}`;
      const now = Date.now();

      // 1. Isolate 有界同步内存命中
      const memHit = memoryEntries.get(key);
      if (memHit && memHit.expiresAt > now) {
        return memHit.value;
      }
      if (memHit) {
        memoryEntries.delete(key);
      }

      // 2. 共享 KV 命中（瞬态异常直接透传 null 降级，绝不写内存缓存）
      if (env.KV) {
        try {
          const cached = await env.KV.get(key, 'json');
          if (cached !== null && cached !== undefined && validate(cached)) {
            setBoundedEntry(
              memoryEntries,
              key,
              { value: cached, expiresAt: now + memoryTtlMs },
              boundedMemoryLimit
            );
            return cached;
          }
        } catch {
          return null;
        }
      }

      // 3. 冷未命中：若调用方禁用冷建（如高并发图片鉴权只读快路），直接返 null 走轻量单点索引查；
      // 否则在当前请求生命周期内独立构建（严禁跨请求共享/await Promise）
      if (!allowBuild || typeof build !== 'function') {
        return null;
      }

      let built;
      try {
        built = await build({ generation, key });
      } catch {
        return null;
      }

      if (!validate(built)) {
        return null;
      }

      // 4. 序列化与体积硬上限校验
      let serialized;
      try {
        serialized = JSON.stringify(built);
      } catch {
        return null;
      }
      if (serialized === undefined || measureUtf8Bytes(serialized) > maxBytes) {
        return null;
      }

      // 5. 写入有界内存快照，并经数值短租约 + 双层兜底 waitUntil 异步回填 KV
      const writeNow = Date.now();
      setBoundedEntry(
        memoryEntries,
        key,
        { value: built, expiresAt: writeNow + memoryTtlMs },
        boundedMemoryLimit
      );

      if (env.KV) {
        const leaseUntil = kvPutLeases.get(key) || 0;
        if (writeNow >= leaseUntil) {
          setBoundedEntry(kvPutLeases, key, writeNow + kvPutLeaseMs, MAX_LEASE_ENTRIES);
          let putPromise;
          try {
            putPromise = Promise.resolve(
              env.KV.put(key, serialized, { expirationTtl: kvTtlSeconds })
            ).catch((err) => {
              // 写入失败时立即释放写租约以便后续请求重试，再交由 safeWaitUntil 告警兜底
              if (kvPutLeases.get(key) === writeNow + kvPutLeaseMs) {
                kvPutLeases.delete(key);
              }
              throw err;
            });
          } catch (err) {
            if (kvPutLeases.get(key) === writeNow + kvPutLeaseMs) {
              kvPutLeases.delete(key);
            }
            putPromise = Promise.reject(err);
          }
          safeWaitUntil(executionCtx, putPromise, label);
        }
      }

      return built;
    },

    /** 清空 Isolate 内快照与写租约（供测试隔离或主动重置） */
    reset() {
      memoryEntries.clear();
      kvPutLeases.clear();
    },

    /** 诊断统计 */
    getStats() {
      return {
        memorySize: memoryEntries.size,
        leaseSize: kvPutLeases.size,
        maxMemoryEntries: boundedMemoryLimit,
      };
    },
  };
}

/**
 * 创建按 DB 实例 WeakMap 隔离的纯同步快照缓存（带数值版本 epoch 防写后读覆盖，绝不存放 Promise）。
 * 适用于 `AIConfigManager` 等按 D1 实例缓存只读配置快照的场景。
 */
export function createDbScopedMemoryCache({ defaultTtlMs = 30_000 } = {}) {
  /** @type {WeakMap<object, { data: any, expiresAt: number, version: number }>} */
  const cacheByDb = new WeakMap();

  return {
    get(db) {
      if (!db || typeof db !== 'object') {
        return { hit: false, value: null, version: 0 };
      }
      const entry = cacheByDb.get(db);
      if (!entry) {
        return { hit: false, value: null, version: 0 };
      }
      if (entry.data !== null && entry.expiresAt > Date.now()) {
        return { hit: true, value: entry.data, version: entry.version };
      }
      return { hit: false, value: null, version: entry.version };
    },

    setIfVersion(db, expectedVersion, value, ttlMs = defaultTtlMs) {
      if (!db || typeof db !== 'object') return false;
      const current = cacheByDb.get(db);
      const currentVersion = current ? current.version : 0;
      if (currentVersion !== expectedVersion) {
        // 读取期间已发生写失效，丢弃旧快照，防止覆盖最新写入
        return false;
      }
      cacheByDb.set(db, {
        data: value,
        expiresAt: Date.now() + ttlMs,
        version: currentVersion,
      });
      return true;
    },

    invalidate(db) {
      if (!db || typeof db !== 'object') return;
      const current = cacheByDb.get(db);
      const nextVersion = (current ? current.version : 0) + 1;
      cacheByDb.set(db, {
        data: null,
        expiresAt: 0,
        version: nextVersion,
      });
    },
  };
}

/**
 * 兼容旧版通用 KV 缓存工厂（移除全部 Promise in-flight 共享，严格遵守 Workers 跨请求安全）。
 */
export function createKVCache(kv, { defaultTtl = 300, executionCtx = null, kvPutLeaseMs = 5_000 } = {}) {
  if (!kv) {
    return {
      async get(_key, fetcher) {
        return fetcher();
      },
      async invalidate() {},
      async set() {},
    };
  }

  const kvPutLeases = new Map();

  return {
    async get(key, fetcher, { ttl = defaultTtl, executionCtx: callCtx = executionCtx } = {}) {
      try {
        const cached = await kv.get(key, 'json');
        if (cached !== null) return cached;
      } catch (err) {
        console.warn(`[KVCache] Read error for key "${key}":`, err?.message || err);
      }

      const data = await fetcher();

      if (data !== undefined) {
        const serialized = JSON.stringify(data);
        const now = Date.now();
        const leaseUntil = kvPutLeases.get(key) || 0;
        if (serialized !== undefined && now >= leaseUntil) {
          setBoundedEntry(kvPutLeases, key, now + kvPutLeaseMs, MAX_LEASE_ENTRIES);
          let putPromise;
          try {
            putPromise = Promise.resolve(kv.put(key, serialized, { expirationTtl: ttl })).catch(
              (err) => {
                if (kvPutLeases.get(key) === now + kvPutLeaseMs) {
                  kvPutLeases.delete(key);
                }
                throw err;
              }
            );
          } catch (err) {
            if (kvPutLeases.get(key) === now + kvPutLeaseMs) {
              kvPutLeases.delete(key);
            }
            putPromise = Promise.reject(err);
          }
          safeWaitUntil(callCtx, putPromise, `kv-cache:${key}`);
        }
      }

      return data;
    },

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

    async invalidate(keys) {
      const keyList = Array.isArray(keys) ? keys : [keys];
      for (const key of keyList) {
        kvPutLeases.delete(key);
      }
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
