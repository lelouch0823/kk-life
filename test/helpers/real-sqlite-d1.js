/**
 * 真实 `node:sqlite` (DatabaseSync) Cloudflare D1 仿真测试夹具
 *
 * 用于仓储、服务与迁移契约测试：
 * - 完整仿真 D1 API：`prepare().bind().first()/all()/run()/raw()`、`db.batch(stmts)` 原子回滚、`db.exec(sql)`；
 * - 默认开启 `PRAGMA foreign_keys = ON`，顺序重放全量 `migrations/*.sql`；
 * - 强制执行 D1 硬上限（单句 ≤ 100 绑定参数、单次 `batch` ≤ 100 语句）与严格 SQL 检查（拒绝双引号空串 `""`、拒绝 `undefined`/`NaN` 绑定）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const DEFAULT_MIGRATIONS_DIR = path.resolve(process.cwd(), 'migrations');
const DEFAULT_MAX_BIND_PARAMS = 100;
const DEFAULT_MAX_BATCH_SIZE = 100;

const migrationFilesCache = new Map();

/**
 * 列出指定目录下按文件名升序排列的 `.sql` 迁移文件
 * @param {string} [migrationsDir]
 * @returns {string[]}
 */
export function listMigrationFiles(migrationsDir = DEFAULT_MIGRATIONS_DIR) {
  return fs
    .readdirSync(migrationsDir)
    .filter((file) => file.endsWith('.sql'))
    .sort();
}

function loadMigrationScripts(migrationsDir) {
  const resolvedDir = path.resolve(migrationsDir);
  if (migrationFilesCache.has(resolvedDir)) {
    return migrationFilesCache.get(resolvedDir);
  }
  const files = listMigrationFiles(resolvedDir).map((file) => ({
    file,
    sql: fs.readFileSync(path.join(resolvedDir, file), 'utf8'),
  }));
  migrationFilesCache.set(resolvedDir, files);
  return files;
}

/**
 * 词法扫描 SQL，检测是否存在非法的双引号空串 `""`（跳过单引号字符串与 SQL 注释）。
 * SQLite 严格模式与 D1 均不允许双引号字符串字面量，空双引号标识符永远非法。
 * @param {string} sql
 * @returns {boolean}
 */
export function hasForbiddenDoubleQuotedEmptyString(sql) {
  const text = String(sql || '');
  let i = 0;
  const len = text.length;

  while (i < len) {
    const ch = text[i];
    const next = i + 1 < len ? text[i + 1] : '';

    // 跳过单行注释 -- ...
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < len && text[i] !== '\n') i += 1;
      continue;
    }

    // 跳过块注释 /* ... */
    if (ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < len && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i = i + 1 < len ? i + 2 : len;
      continue;
    }

    // 跳过单引号字符串 '...'（含 '' 转义）
    if (ch === "'") {
      i += 1;
      while (i < len) {
        if (text[i] === "'") {
          if (i + 1 < len && text[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    // 检查双引号标识符/字面量 "..."
    if (ch === '"') {
      if (next === '"') {
        // 连续两个双引号且不在已有双引号标识内部，为空双引号 ""
        return true;
      }
      i += 1;
      while (i < len) {
        if (text[i] === '"') {
          if (i + 1 < len && text[i + 1] === '"') {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    i += 1;
  }

  return false;
}

function assertStrictSql(sql, strictSql) {
  if (typeof sql !== 'string' || sql.trim().length === 0) {
    throw new TypeError('D1_ERROR: SQL statement must be a non-empty string');
  }
  if (strictSql && hasForbiddenDoubleQuotedEmptyString(sql)) {
    throw new Error(
      'D1_ERROR: Empty double-quoted literal "" is forbidden in strict SQL; use single quotes \'\''
    );
  }
}

function normalizeBindingValue(value, index) {
  if (value === undefined) {
    throw new TypeError(
      `D1_TYPE_ERROR: Type 'undefined' not supported for value at bind index ${index + 1}`
    );
  }
  if (value === null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError(
        `D1_TYPE_ERROR: Non-finite number (${value}) not supported at bind index ${index + 1}`
      );
    }
    return value;
  }
  if (typeof value === 'string' || typeof value === 'bigint') return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new TypeError(
    `D1_TYPE_ERROR: Unsupported bind parameter type '${typeof value}' at bind index ${index + 1}`
  );
}

function toPlainRow(row) {
  if (!row || typeof row !== 'object') return row;
  return Object.assign({}, row);
}

function buildMeta({ changes = 0, lastRowId = 0, duration = 0, rowsRead = 0, rowsWritten = 0 }) {
  return {
    changes: Number(changes || 0),
    duration,
    last_row_id: Number(lastRowId || 0),
    rows_read: Number(rowsRead || 0),
    rows_written: Number(rowsWritten || 0),
    size_after: 0,
  };
}

/**
 * 创建真实 `node:sqlite` D1 仿真实例
 * @param {Object} [options]
 * @param {boolean} [options.applyMigrations=true] - 是否自动顺序回放全量 `migrations/*.sql`
 * @param {string} [options.migrationsDir] - 自定义迁移目录
 * @param {boolean} [options.foreignKeys=true] - 是否开启 `PRAGMA foreign_keys = ON`
 * @param {boolean} [options.strictSql=true] - 是否拦截 `""` 双引号空串等严格 SQL 错误
 * @param {number} [options.maxBindParams=100] - 单句最大绑定参数上限（D1 默认 100）
 * @param {number} [options.maxBatchSize=100] - 单次 `batch` 最大语句数上限（D1 默认 100）
 * @param {(info: { sql: string, params: unknown[], method: string }) => void} [options.onQuery]
 */
export function createRealSqliteD1(options = {}) {
  const {
    applyMigrations = true,
    migrationsDir = DEFAULT_MIGRATIONS_DIR,
    foreignKeys = true,
    strictSql = true,
    maxBindParams = DEFAULT_MAX_BIND_PARAMS,
    maxBatchSize = DEFAULT_MAX_BATCH_SIZE,
    onQuery = null,
  } = options;

  const sqlite = new DatabaseSync(':memory:');
  if (foreignKeys) {
    sqlite.exec('PRAGMA foreign_keys = ON;');
  }

  if (applyMigrations) {
    for (const { file, sql } of loadMigrationScripts(migrationsDir)) {
      try {
        sqlite.exec(sql);
      } catch (error) {
        sqlite.close();
        throw new Error(`Migration ${file} failed in real-sqlite-d1: ${error.message}`);
      }
    }
    if (foreignKeys) {
      // 某些历史迁移包含 PRAGMA foreign_keys = OFF，重放后重新强制开启外键约束
      sqlite.exec('PRAGMA foreign_keys = ON;');
    }
  }

  function executeSync(sql, params, method) {
    assertStrictSql(sql, strictSql);
    if (params.length > maxBindParams) {
      throw new Error(
        `D1_ERROR: too many SQL variables (${params.length} > ${maxBindParams})`
      );
    }
    if (typeof onQuery === 'function') {
      onQuery({ sql, params: [...params], method });
    }

    const startedAt = performance.now();
    const stmt = sqlite.prepare(sql);
    const columnDefs = typeof stmt.columns === 'function' ? stmt.columns() : [];
    const returnsRows = columnDefs.length > 0;

    if (returnsRows) {
      const rawRows = stmt.all(...params);
      const rows = rawRows.map(toPlainRow);
      const duration = performance.now() - startedAt;
      const isMutationReturning = /^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql);
      let changes = 0;
      let lastRowId = 0;
      if (isMutationReturning) {
        const metaRow = sqlite
          .prepare('SELECT changes() AS changes, last_insert_rowid() AS last_row_id')
          .get();
        changes = Number(metaRow?.changes || 0);
        lastRowId = Number(metaRow?.last_row_id || 0);
      }
      return {
        results: rows,
        columnNames: columnDefs.map((col) => col.name),
        meta: buildMeta({
          changes,
          lastRowId,
          duration,
          rowsRead: rows.length,
          rowsWritten: changes,
        }),
      };
    }

    const info = stmt.run(...params);
    const duration = performance.now() - startedAt;
    const changes = Number(info?.changes || 0);
    const lastRowId = Number(info?.lastInsertRowid || 0);
    return {
      results: [],
      columnNames: [],
      meta: buildMeta({
        changes,
        lastRowId,
        duration,
        rowsRead: 0,
        rowsWritten: changes,
      }),
    };
  }

  function createPreparedStatement(sql, boundParams = []) {
    assertStrictSql(sql, strictSql);

    const statement = {
      _sql: sql,
      _params: boundParams,

      bind(...values) {
        if (values.length > maxBindParams) {
          throw new Error(
            `D1_ERROR: too many SQL variables (${values.length} > ${maxBindParams})`
          );
        }
        const normalized = values.map((val, idx) => normalizeBindingValue(val, idx));
        return createPreparedStatement(sql, normalized);
      },

      async first(colName) {
        const { results } = executeSync(sql, boundParams, 'first');
        const firstRow = results.length > 0 ? results[0] : null;
        if (firstRow === null) return null;
        if (colName !== undefined) {
          if (!Object.prototype.hasOwnProperty.call(firstRow, colName)) {
            throw new Error(`D1_COLUMN_NOTFOUND: Column '${colName}' not found in result`);
          }
          return firstRow[colName];
        }
        return firstRow;
      },

      async all() {
        const { results, meta } = executeSync(sql, boundParams, 'all');
        return { success: true, results, meta };
      },

      async run() {
        const { results, meta } = executeSync(sql, boundParams, 'run');
        return { success: true, results, meta };
      },

      async raw(rawOptions = {}) {
        const { results, columnNames } = executeSync(sql, boundParams, 'raw');
        const matrix = results.map((row) => columnNames.map((name) => row[name]));
        if (rawOptions && rawOptions.columnNames) {
          return [columnNames, ...matrix];
        }
        return matrix;
      },
    };

    return statement;
  }

  const db = {
    sqlite,

    prepare(sql) {
      return createPreparedStatement(sql, []);
    },

    async batch(statements) {
      if (!Array.isArray(statements)) {
        throw new TypeError('D1_ERROR: batch() expects an array of prepared statements');
      }
      if (statements.length === 0) return [];
      if (statements.length > maxBatchSize) {
        throw new Error(
          `D1_ERROR: too many statements in batch (${statements.length} > ${maxBatchSize})`
        );
      }

      const outputs = [];
      sqlite.exec('BEGIN IMMEDIATE;');
      try {
        for (const stmt of statements) {
          if (!stmt || typeof stmt._sql !== 'string' || !Array.isArray(stmt._params)) {
            throw new TypeError(
              'D1_ERROR: batch() received an invalid prepared statement instance'
            );
          }
          const { results, meta } = executeSync(stmt._sql, stmt._params, 'batch');
          outputs.push({ success: true, results, meta });
        }
        sqlite.exec('COMMIT;');
        return outputs;
      } catch (error) {
        try {
          sqlite.exec('ROLLBACK;');
        } catch {
          // SQLite 可能已在语句级自动回滚事务，忽略二次 ROLLBACK 报错
        }
        throw error;
      }
    },

    async exec(sql) {
      assertStrictSql(sql, strictSql);
      const startedAt = performance.now();
      sqlite.exec(sql);
      return {
        count: 1,
        duration: performance.now() - startedAt,
      };
    },

    close() {
      sqlite.close();
    },

    [Symbol.dispose]() {
      sqlite.close();
    },
  };

  return db;
}
