/**
 * 数据库 Schema 探测共享缓存（按 D1Database 实例 WeakMap 隔离）
 * ==============================================================
 *
 * 统一替代散落在 `fts.js`（全局 Map）、`ProductRepository`、`ProductProjectionRepository`、
 * `SalesCatalogPolicy` 的多套表/列探测缓存：
 * 1. 按 `db` 对象引用 `WeakMap` 隔离，杜绝多环境/测试交叉污染与内存泄漏；
 * 2. 严格遵守“瞬态异常绝不缓存 `false`”工程红线，避免 D1 抖动引发永久功能降级；
 * 3. 表名与列名均做严格标识符白名单校验，零 SQL 注入面。
 *
 * @module lib/db/schema-probe
 */

const SAFE_SQL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DEFAULT_MISSING_TABLE_TTL_MS = 30_000;

/** @type {WeakMap<object, Map<string, { exists: boolean, expiresAt: number }>>} */
let probeCacheByDb = new WeakMap();

function getDbCache(db) {
  if (!db || typeof db !== 'object') return null;
  let perDb = probeCacheByDb.get(db);
  if (!perDb) {
    perDb = new Map();
    probeCacheByDb.set(db, perDb);
  }
  return perDb;
}

/**
 * 清空指定 DB 实例（或全量重置，仅供测试隔离使用）的 Schema 探测缓存。
 * @param {object} [db]
 */
export function clearSchemaProbeCache(db) {
  if (db && typeof db === 'object') {
    probeCacheByDb.delete(db);
    return;
  }
  probeCacheByDb = new WeakMap();
}

/**
 * 探测指定表（含 FTS5 虚表）在当前 D1 实例中是否存在。
 * - 确认存在：永久缓存 `true`（同一 D1 实例生命周期内表不会被动态删除）；
 * - 正常查询确认不存在：短 TTL（默认 30s）缓存 `false`（`falseTtlMs = 0` 可关闭负缓存）；
 * - 查询抛异常（D1 瞬态错误）：绝不写入缓存，直接返回 `false` 以便下次请求自愈。
 *
 * @param {any} db
 * @param {string} tableName
 * @param {{ falseTtlMs?: number }} [options]
 * @returns {Promise<boolean>}
 */
export async function hasTable(db, tableName, { falseTtlMs = DEFAULT_MISSING_TABLE_TTL_MS } = {}) {
  if (!db || typeof db !== 'object' || typeof db.prepare !== 'function') {
    return false;
  }
  const normalizedTable = String(tableName || '').trim();
  if (!SAFE_SQL_IDENTIFIER.test(normalizedTable)) {
    return false;
  }

  const cacheKey = `table:${normalizedTable}`;
  const perDb = getDbCache(db);
  const now = Date.now();
  const cached = perDb?.get(cacheKey);
  if (cached) {
    if (cached.exists || cached.expiresAt > now) {
      return cached.exists;
    }
    perDb.delete(cacheKey);
  }

  try {
    const row = await db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
      .bind(normalizedTable)
      .first();
    const exists = Boolean(row);
    if (perDb) {
      if (exists) {
        perDb.set(cacheKey, { exists: true, expiresAt: Infinity });
      } else if (falseTtlMs > 0) {
        perDb.set(cacheKey, { exists: false, expiresAt: now + falseTtlMs });
      }
    }
    return exists;
  } catch {
    // 瞬态 D1 异常绝不缓存为 false，避免永久降级
    return false;
  }
}

/**
 * 探测指定表的若干列是否已在当前 D1 实例就绪（如 `0127` 新增投影列）。
 * - 仅缓存确认存在的 `true`；
 * - 任何缺失列或瞬态异常均绝不写入 `false` 缓存，确保迁移完成或故障恢复后立即生效。
 *
 * @param {any} db
 * @param {string} tableName
 * @param {string[]} columns
 * @returns {Promise<boolean>}
 */
export async function hasColumns(db, tableName, columns = []) {
  if (!db || typeof db !== 'object' || typeof db.prepare !== 'function') {
    return false;
  }
  const normalizedTable = String(tableName || '').trim();
  const normalizedCols = (Array.isArray(columns) ? columns : [columns])
    .map((c) => String(c || '').trim())
    .filter(Boolean);

  if (
    !SAFE_SQL_IDENTIFIER.test(normalizedTable) ||
    normalizedCols.length === 0 ||
    normalizedCols.some((c) => !SAFE_SQL_IDENTIFIER.test(c))
  ) {
    return false;
  }

  const cacheKey = `cols:${normalizedTable}:${normalizedCols.join(',')}`;
  const perDb = getDbCache(db);
  const cached = perDb?.get(cacheKey);
  if (cached?.exists === true) {
    return true;
  }

  try {
    await db
      .prepare(`SELECT ${normalizedCols.join(', ')} FROM ${normalizedTable} LIMIT 0`)
      .all();
    perDb?.set(cacheKey, { exists: true, expiresAt: Infinity });
    return true;
  } catch {
    // 缺失列或瞬态异常均绝不缓存为 false
    return false;
  }
}
