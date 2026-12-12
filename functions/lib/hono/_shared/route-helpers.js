/**
 * 路由层公共辅助函数
 * @module lib/hono/_shared/route-helpers
 */
import { inClause } from '../../../api/utils/sql.js';
import { chunkArray } from '../../db/batch.js';
import { normalizeListQuery, parseRepoPagination } from '../../../api/utils/pagination.js';
import { invalidateCache } from '../middleware/cache.js';

const DEFAULT_SALESPERSON_TOKEN_LIMIT = 500;
const MAX_SALESPERSON_TOKEN_LIMIT = 2000;

/**
 * 从请求中解析分页参数
 * @param {Object} c - Hono context
 * @param {{ page?: number, limit?: number }} defaults - 默认值
 * @returns {{ page: number, limit: number, offset: number }}
 */
export function parsePagination(c, { page: defaultPage = 1, limit: defaultLimit = 20 } = {}) {
  return parseRepoPagination(
    { page: c.req.query('page'), limit: c.req.query('limit') },
    { defaultPage, defaultLimit, maxLimit: 100 }
  );
}

/**
 * 在可选字段存在时追加 SQL 更新片段和值
 * @param {string[]} updates
 * @param {any[]} values
 * @param {string} assignment - SQL 赋值片段，如 "name = ?"
 * @param {any} value - 输入值；为 undefined 时不追加
 * @param {(value: any) => any} transform - 入库前转换
 * @returns {boolean} 是否发生追加
 */
export function appendOptionalUpdate(
  updates,
  values,
  assignment,
  value,
  transform = (next) => next
) {
  if (value === undefined) return false;
  updates.push(assignment);
  values.push(transform(value));
  return true;
}

/**
 * 断言异步查询结果存在，不存在时抛出调用方指定错误
 * @template T
 * @param {Promise<T | null | undefined>} entityPromise
 * @param {() => Error} createError
 * @returns {Promise<T>}
 */
export async function requireEntity(entityPromise, createError) {
  const entity = await entityPromise;
  if (!entity) throw createError();
  return entity;
}

function serializeQuery(query = {}) {
  return Object.entries(query)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join('&');
}

export function buildListCacheUrls(origin, basePath, config = {}) {
  const urls = [`${origin}${basePath}`];
  const variants = [];

  variants.push({});
  if (config.query && typeof config.query === 'object') {
    variants.push(config.query);
  }
  if (Array.isArray(config.queryVariants)) {
    variants.push(...config.queryVariants);
  }

  for (const variant of variants) {
    const normalized = normalizeListQuery(variant, config);
    const query = serializeQuery(normalized);
    if (query) {
      urls.push(`${origin}${basePath}?${query}`);
    }
  }

  return [...new Set(urls)];
}

export function createListCacheInvalidator(basePath, config = {}) {
  return (c) => buildListCacheUrls(new URL(c.req.url).origin, basePath, config);
}

/**
 * 根据销售员 ID 列表查询 access_token（按 <= 90 参数分块遵守 D1 参数上限，并记录异常日志）
 * @param {D1Database} db
 * @param {string[]} salespersonIds
 * @returns {Promise<string[]>}
 */
export async function getSalespersonAccessTokens(db, salespersonIds = []) {
  if (!db || typeof db.prepare !== 'function') return [];

  const ids = [...new Set((salespersonIds || []).filter(Boolean))];
  if (ids.length === 0) return [];

  const tokens = new Set();
  for (const idChunk of chunkArray(ids, 90)) {
    try {
      const query = `SELECT access_token FROM salespersons WHERE id IN ${inClause(idChunk)} AND access_token IS NOT NULL`;
      const prepared = db.prepare(query);
      if (!prepared || typeof prepared.bind !== 'function') return [...tokens];

      const bound = prepared.bind(...idChunk);
      if (!bound || typeof bound.all !== 'function') return [...tokens];

      const { results = [] } = await bound.all();
      for (const row of results) {
        if (row?.access_token) {
          tokens.add(row.access_token);
        }
      }
    } catch (err) {
      console.error(
        '[Cache] Failed to load salesperson access tokens:',
        err?.message || err
      );
    }
  }
  return [...tokens];
}

/**
 * 查询活跃销售 access_token（用于无法确定单一 token 的跨端缓存失效，带 is_active = 1 与硬上限）
 * @param {D1Database} db
 * @param {{ limit?: number }} [options]
 * @returns {Promise<string[]>}
 */
export async function getAllSalespersonAccessTokens(
  db,
  { limit = DEFAULT_SALESPERSON_TOKEN_LIMIT } = {}
) {
  if (!db || typeof db.prepare !== 'function') return [];

  const parsedLimit = Number(limit);
  const safeLimit =
    Number.isFinite(parsedLimit) && parsedLimit > 0
      ? Math.min(Math.floor(parsedLimit), MAX_SALESPERSON_TOKEN_LIMIT)
      : DEFAULT_SALESPERSON_TOKEN_LIMIT;

  try {
    const query =
      'SELECT access_token FROM salespersons WHERE is_active = 1 AND access_token IS NOT NULL LIMIT ?';
    const prepared = db.prepare(query);
    if (!prepared) return [];

    const executable = typeof prepared.bind === 'function' ? prepared.bind(safeLimit) : prepared;
    if (!executable || typeof executable.all !== 'function') return [];

    const { results = [] } = await executable.all();
    return [...new Set(results.map((row) => row.access_token).filter(Boolean))];
  } catch (err) {
    console.error(
      '[Cache] Failed to load all salesperson access tokens:',
      err?.message || err
    );
    return [];
  }
}

/**
 * 异步调度缓存失效任务（双层兜底：Promise.catch + executionCtx try/catch）
 * @param {Object} c - Hono context
 * @param {string|string[]} urls - 待失效 URL
 */
export function scheduleCacheInvalidation(c, urls) {
  const promise = Promise.resolve()
    .then(() => invalidateCache(urls, c?.env))
    .catch((err) => {
      console.error('[Cache] Background cache invalidation failed:', err?.message || err);
    });
  try {
    c?.executionCtx?.waitUntil?.(promise);
  } catch {
    // 非 Workers 上下文或 executionCtx 不可用时安全降级
  }
}

/**
 * 执行弱一致/非关键后置副作用（如登录时间打点、辅助清理等）：
 * 主业务已提交成功后，此类副作用失败仅记录结构化日志并执行可选降级，
 * 绝不把已提交成功的请求反手变成 500 诱发重复提交。
 * 强一致核心业务或安全状态写入严禁使用此封装（应使用同 batch 原子提交）。
 *
 * @template T
 * @param {string} label - 副作用标识（便于日志定位）
 * @param {() => Promise<T> | T} task - 待执行副作用
 * @param {{ fallback?: (error: unknown) => Promise<void> | void }} [options]
 * @returns {Promise<{ ok: true, value: T } | { ok: false, error: unknown }>}
 */
export async function runBestEffortSideEffect(label, task, { fallback = null } = {}) {
  try {
    const value = await task();
    return { ok: true, value };
  } catch (error) {
    console.error(`[BestEffort:${label}] Side effect degraded:`, error?.message || error);
    if (typeof fallback === 'function') {
      try {
        await fallback(error);
      } catch (fallbackError) {
        console.error(
          `[BestEffort:${label}] Fallback also failed:`,
          fallbackError?.message || fallbackError
        );
      }
    }
    return { ok: false, error };
  }
}
