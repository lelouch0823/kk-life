#!/usr/bin/env node
/**
 * 数据库灾备恢复脚本
 * 从 R2 备份文件 (backup_xxx.json.gz) 恢复数据到 D1 数据库
 *
 * 特性：
 * - 基于 scripts/init-database.sql + SQLite PRAGMA foreign_key_list 动态构建全业务表拓扑排序
 * - 对自引用表（categories / folders / spaces 等）按父先子后拓扑排序
 * - --clear-first 从初始化脚本提取空结构，严格导入、核对行数后再补缺省项
 * - 任一批次或阶段失败立即中止并返回非 0，绝不吞错报告成功
 * - 通过 execFileSync('pnpm', ['wrangler', ...]) 参数数组调用，杜绝 shell 注入
 * - 完整转义 SQL 标识符，过滤 NaN/Infinity，支持 BLOB ({ __d1_blob_base64__ } / Uint8Array) 无损还原
 * - 恢复末尾自动对 FTS5 虚表执行 VALUES('rebuild')
 *
 * 使用方法:
 *   node scripts/restore.js <backup-file.json.gz> [--database kk-life-db] [--env production] [--remote]
 */

import { execFileSync } from 'node:child_process';
import {
  createReadStream,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createGunzip } from 'node:zlib';

const __filename = fileURLToPath(import.meta.url);
const ROOT_DIR = path.resolve(path.dirname(__filename), '..');

export const DEFAULT_INIT_SQL_PATH = path.join(ROOT_DIR, 'scripts/init-database.sql');
export const BLOB_BASE64_MARKER = '__d1_blob_base64__';
export const REQUIRED_FTS5_REBUILD_TABLES = Object.freeze([
  'files_fts',
  'customers_fts',
  'products_fts',
  'orders_fts',
]);

const DEFAULT_BATCH_SIZE = 100;
const FTS5_SHADOW_SUFFIXES = ['_data', '_idx', '_content', '_docsize', '_config'];
const FTS5_NAME_PATTERN = /_fts(?:_(?:data|idx|content|docsize|config))?$/i;

// ============================================================================
// 基础工具函数
// ============================================================================

export function log(message, type = 'info') {
  const prefix = {
    info: '\x1b[36m[INFO]\x1b[0m',
    success: '\x1b[32m[OK]\x1b[0m',
    warn: '\x1b[33m[WARN]\x1b[0m',
    error: '\x1b[31m[ERROR]\x1b[0m',
  };
  console.log(`${prefix[type] || prefix.info} ${message}`);
}

export function parseArgs(args = []) {
  const options = {
    backupFile: null,
    database: 'kk-life-db',
    env: null,
    remote: false,
    dryRun: false,
    clearFirst: false,
    initSql: null,
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--database' || arg === '-d') {
      if (i + 1 < args.length) {
        options.database = args[i + 1];
        i += 1;
      }
    } else if (arg === '--env' || arg === '-e') {
      if (i + 1 < args.length) {
        options.env = args[i + 1];
        i += 1;
      }
    } else if (arg === '--init-sql') {
      if (i + 1 < args.length) {
        options.initSql = args[i + 1];
        i += 1;
      }
    } else if (arg === '--remote' || arg === '-r') {
      options.remote = true;
    } else if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg === '--clear-first') {
      options.clearFirst = true;
    } else if (!arg.startsWith('-')) {
      options.backupFile = arg;
    }
  }

  return options;
}

export function quoteSqlIdentifier(identifier) {
  return `"${String(identifier).replace(/"/g, '""')}"`;
}

export function isIgnoredRestoreTable(tableName, virtualTables = new Set()) {
  const name = String(tableName || '');
  if (!name) return true;
  if (name === 'd1_migrations' || name.startsWith('sqlite_') || name.startsWith('_cf_')) {
    return true;
  }
  if (virtualTables.has(name)) return true;
  for (const vt of virtualTables) {
    if (FTS5_SHADOW_SUFFIXES.some((suffix) => name === `${vt}${suffix}`)) {
      return true;
    }
  }
  if (FTS5_NAME_PATTERN.test(name)) return true;
  return false;
}

export async function readGzipJson(filePath) {
  return new Promise((resolvePromise, reject) => {
    const chunks = [];
    const readStream = createReadStream(filePath);
    const gunzip = createGunzip();

    readStream.on('error', reject);
    gunzip.on('error', reject);

    const stream = readStream.pipe(gunzip);
    stream.on('data', (chunk) => chunks.push(chunk));
    stream.on('end', () => {
      try {
        const json = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
        resolvePromise(json);
      } catch (e) {
        reject(new Error(`JSON 解析失败: ${e.message}`));
      }
    });
  });
}

function isBlobBase64Wrapper(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const keys = Object.keys(value);
  return keys.length === 1 && typeof value[BLOB_BASE64_MARKER] === 'string';
}

function bytesToSqlHexLiteral(bytes) {
  const hex = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('hex');
  return `X'${hex}'`;
}

/**
 * 将 JavaScript 值转换为安全 SQLite 字面量
 * - NaN / Infinity 过滤为 NULL
 * - { __d1_blob_base64__: '...' } / Uint8Array / ArrayBuffer 编码为 SQLite X'...' 十六进制字面量
 * - 字符串转义单引号
 */
export function toSqlValue(value) {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : 'NULL';
  }
  if (value instanceof Uint8Array) {
    return bytesToSqlHexLiteral(value);
  }
  if (ArrayBuffer.isView(value)) {
    return bytesToSqlHexLiteral(
      new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    );
  }
  if (value instanceof ArrayBuffer) {
    return bytesToSqlHexLiteral(new Uint8Array(value));
  }
  if (isBlobBase64Wrapper(value)) {
    const decoded = Buffer.from(value[BLOB_BASE64_MARKER], 'base64');
    return `X'${decoded.toString('hex')}'`;
  }
  if (typeof value === 'object') {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) return 'NULL';
    return `'${serialized.replace(/'/g, "''")}'`;
  }
  const escaped = String(value).replace(/'/g, "''");
  return `'${escaped}'`;
}

/**
 * 增量导入保留目标记录；全量导入不允许静默跳过冲突。生成列由 SQLite 计算。
 */
export function generateInsertSql(tableName, row, allowedColumns = null, { strict = false } = {}) {
  const rawColumns = Object.keys(row);
  const columns =
    allowedColumns instanceof Set && allowedColumns.size > 0
      ? rawColumns.filter((col) => allowedColumns.has(col))
      : rawColumns;
  if (columns.length === 0) {
    throw new Error(`表 "${tableName}" 存在空列记录，无法生成 INSERT 语句`);
  }
  const quotedTable = quoteSqlIdentifier(tableName);
  const quotedCols = columns.map((col) => quoteSqlIdentifier(col)).join(', ');
  const values = columns.map((col) => toSqlValue(row[col])).join(', ');
  const insert = strict ? 'INSERT' : 'INSERT OR IGNORE';
  return `${insert} INTO ${quotedTable} (${quotedCols}) VALUES (${values});`;
}

// ============================================================================
// 动态 Schema 解析与拓扑排序
// ============================================================================

/**
 * 基于 SQLite PRAGMA foreign_key_list 计算业务表动态拓扑排序
 * @param {DatabaseSync} db
 * @param {string[]} tables
 * @returns {string[]}
 */
export function computeTopologicalTableOrder(db, tables) {
  const tableSet = new Set(tables);
  const deps = new Map(tables.map((t) => [t, new Set()]));

  for (const table of tables) {
    const fks = db.prepare(`PRAGMA foreign_key_list(${quoteSqlIdentifier(table)})`).all();
    for (const fk of fks) {
      if (fk.table && fk.table !== table && tableSet.has(fk.table)) {
        deps.get(table).add(fk.table);
      }
    }
  }

  const ordered = [];
  const visiting = new Set();
  const visited = new Set();

  const visit = (table) => {
    if (visited.has(table)) return;
    if (visiting.has(table)) {
      throw new Error(`检测到外键循环依赖，无法拓扑排序: ${table}`);
    }
    visiting.add(table);
    const parentTables = [...deps.get(table)].sort();
    for (const parentTable of parentTables) {
      visit(parentTable);
    }
    visiting.delete(table);
    visited.add(table);
    ordered.push(table);
  };

  for (const table of [...tables].sort()) {
    visit(table);
  }

  return ordered;
}

/**
 * 解析 init-database.sql 构建完整恢复计划元数据：
 * - tables: 动态外键拓扑排序后的全部有效业务表
 * - selfForeignKeys: Map<tableName, Array<{ from: string, to: string }>>
 * - ftsTables: 需要执行 VALUES('rebuild') 的 FTS5 虚表列表
 * - views: Schema 中的视图名称（供 --clear-first 清理）
 */
export function loadSchemaRestorePlan(initSqlPath = DEFAULT_INIT_SQL_PATH) {
  const resolvedPath = path.resolve(initSqlPath);
  const initSql = readFileSync(resolvedPath, 'utf-8');
  return buildSchemaRestorePlanFromSql(initSql);
}

export function buildSchemaRestorePlanFromSql(initSql) {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec(initSql);

    const masterRows = db
      .prepare(
        `SELECT type, name, tbl_name, sql FROM sqlite_master
         WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL ORDER BY rowid`
      )
      .all();

    const virtualTables = new Set();
    const ftsTablesSet = new Set();
    const views = [];
    const candidateTables = [];

    for (const row of masterRows) {
      if (row.type === 'view') {
        views.push(row.name);
        continue;
      }
      if (row.type !== 'table') continue;
      if (/^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.test(row.sql)) {
        virtualTables.add(row.name);
        if (/\bUSING\s+fts5\b/i.test(row.sql)) {
          ftsTablesSet.add(row.name);
        }
        continue;
      }
      candidateTables.push(row.name);
    }

    const businessTables = candidateTables.filter(
      (name) => !isIgnoredRestoreTable(name, virtualTables)
    );
    const orderedTables = computeTopologicalTableOrder(db, businessTables);

    const selfForeignKeys = new Map();
    const insertableColumns = new Map();
    const generatedColumns = new Map();
    const seeds = new Map();
    for (const table of orderedTables) {
      const quoted = quoteSqlIdentifier(table);
      const columns = db.prepare(`PRAGMA table_xinfo(${quoted})`).all();
      const writable = columns.filter((col) => !col.hidden).map((col) => col.name);
      insertableColumns.set(table, new Set(writable));
      generatedColumns.set(table, new Set(columns.filter((col) => col.hidden).map((col) => col.name)));

      // 这里只读初始化脚本创建的内存库，不读取目标库或执行备份里的 schema。
      const rows = db.prepare(`SELECT ${writable.map(quoteSqlIdentifier).join(', ')} FROM ${quoted}`).all();
      if (rows.length) seeds.set(table, rows);

      const fks = db
        .prepare(`PRAGMA foreign_key_list(${quoteSqlIdentifier(table)})`)
        .all()
        .filter((fk) => fk.table === table && fk.from && fk.to)
        .map((fk) => ({ from: fk.from, to: fk.to }));
      if (fks.length > 0) {
        selfForeignKeys.set(table, fks);
      }
    }

    const ftsTables = [
      ...new Set([
        ...REQUIRED_FTS5_REBUILD_TABLES.filter((name) => ftsTablesSet.has(name)),
        ...[...ftsTablesSet].sort(),
      ]),
    ];

    // 不能按分号或种子段落切分原 SQL：触发器内有分号，种子之后仍有 DDL。
    // 只重放显式结构，FTS 影子表和自动索引由 SQLite 自行生成。
    const owners = new Set([...businessTables, ...virtualTables, ...views]);
    return {
      tables: orderedTables,
      selfForeignKeys,
      insertableColumns,
      generatedColumns,
      seeds,
      ddl: masterRows.filter((row) => owners.has(row.tbl_name)),
      ftsTables,
      views: views.sort(),
      virtualTables: [...virtualTables].sort(),
    };
  } finally {
    db.close();
  }
}

/**
 * 对自引用表（如 folders / spaces / categories）执行父先子后拓扑排序
 */
export function sortSelfReferencingRows(tableName, rows = [], selfFks = []) {
  if (!Array.isArray(rows) || rows.length <= 1 || !selfFks || selfFks.length === 0) {
    return Array.isArray(rows) ? [...rows] : [];
  }

  const fkConstraints = selfFks.map(({ from, to }) => ({
    from,
    to,
    present: new Set(rows.map((row) => row?.[to]).filter((v) => v !== null && v !== undefined)),
    placed: new Set(),
  }));

  let pending = [...rows];
  const ordered = [];

  while (pending.length > 0) {
    const nextPending = [];
    let progress = 0;

    for (const row of pending) {
      const ready = fkConstraints.every(({ from, to, present, placed }) => {
        const parentVal = row?.[from];
        const ownVal = row?.[to];
        if (parentVal === null || parentVal === undefined) return true;
        if (parentVal === ownVal) return true;
        if (placed.has(parentVal)) return true;
        if (!present.has(parentVal)) return true;
        return false;
      });

      if (ready) {
        ordered.push(row);
        for (const constraint of fkConstraints) {
          const ownVal = row?.[constraint.to];
          if (ownVal !== null && ownVal !== undefined) {
            constraint.placed.add(ownVal);
          }
        }
        progress += 1;
      } else {
        nextPending.push(row);
      }
    }

    if (progress === 0) {
      throw new Error(`自引用表 "${tableName}" 存在循环依赖，无法完成父先子后排序`);
    }

    pending = nextPending;
  }

  return ordered;
}

/**
 * 按表级约束预处理待恢复行（自引用父先子后 + variant_images 主图优先避免触发器冲突）
 */
export function prepareTableRowsForRestore(tableName, rows = [], selfFks = []) {
  let prepared = Array.isArray(rows) ? [...rows] : [];
  if (tableName === 'variant_images' && prepared.length > 1) {
    prepared.sort((a, b) => {
      const primaryDiff = Number(b?.is_primary || 0) - Number(a?.is_primary || 0);
      if (primaryDiff !== 0) return primaryDiff;
      return Number(a?.sort_order ?? 0) - Number(b?.sort_order ?? 0);
    });
  }
  if (selfFks && selfFks.length > 0) {
    prepared = sortSelfReferencingRows(tableName, prepared, selfFks);
  }
  return prepared;
}

export function buildDropSchemaSql(schemaPlan) {
  const statements = [];
  for (const view of schemaPlan.views || []) {
    statements.push(`DROP VIEW IF EXISTS ${quoteSqlIdentifier(view)};`);
  }
  for (const vt of schemaPlan.virtualTables || schemaPlan.ftsTables || []) {
    statements.push(`DROP TABLE IF EXISTS ${quoteSqlIdentifier(vt)};`);
  }
  for (const table of [...(schemaPlan.tables || [])].reverse()) {
    statements.push(`DROP TABLE IF EXISTS ${quoteSqlIdentifier(table)};`);
  }
  return statements.join('\n');
}

export function buildFtsRebuildSql(ftsTables = REQUIRED_FTS5_REBUILD_TABLES) {
  return ftsTables
    .map((table) => {
      const q = quoteSqlIdentifier(table);
      return `INSERT INTO ${q}(${q}) VALUES('rebuild');`;
    })
    .join('\n');
}

// 只延后会抢写备份关联行的触发器，保留业务校验。旧备份缺少投影表时仍由触发器派生。
const TRIGGER_TARGETS = [
  ['trg_order_summary_projection_', 'order_summary_projection'],
  ['trg_webhook_event_subscriptions_', 'webhook_event_subscriptions'],
  ['trg_ura_sync_salesperson_active_', 'salespersons'],
];

function planFullRestore(plan, data) {
  const schema = [];
  const deferred = [];
  for (const { type, name, sql } of plan.ddl) {
    const delay = type === 'trigger' && TRIGGER_TARGETS.some(
      ([prefix, table]) => name.startsWith(prefix) && Object.hasOwn(data, table)
    );
    (delay ? deferred : schema).push(`${sql};`);
  }

  const checks = [];
  const defaults = [];
  const supplementalFolders = [];
  for (const table of plan.tables) {
    if (!Object.hasOwn(data, table)) continue;
    const rows = data[table]?.rows;
    if (!Array.isArray(rows)) throw new Error(`表 ${table} 缺少有效 rows 数组`);
    const writable = plan.insertableColumns.get(table);
    const generated = plan.generatedColumns.get(table);
    for (const row of rows) {
      const columns = row && typeof row === 'object' && !Array.isArray(row) ? Object.keys(row) : [];
      if (!columns.some((key) => writable.has(key))) throw new Error(`表 ${table} 存在无效记录`);
      const unknown = columns.find((key) => !writable.has(key) && !generated.has(key));
      if (unknown) throw new Error(`表 ${table} 存在未知列 ${unknown}`);
    }

    // 已备份的品类（包括空表）完全以快照为准，不复活用户删除的品类。
    // 保留目录可能被子目录、文件引用，缺失的必须参与父先子后排序；设置仍在核验后补。
    if (table === 'folders' || table === 'SystemSettings') {
      const key = table === 'folders' ? 'id' : 'key';
      const supplied = new Set(rows.map((row) => row[key]));
      for (const seed of plan.seeds.get(table) || []) {
        if (supplied.has(seed[key])) continue;
        if (table === 'folders') supplementalFolders.push(seed);
        else defaults.push(generateInsertSql(table, seed, writable, { strict: true }));
      }
    }

    // 在目标库断言实际行数，不能把 Wrangler 文件执行成功当作所有行均已写入。
    const expectedCount = rows.length + (table === 'folders' ? supplementalFolders.length : 0);
    checks.push(
      `SELECT json_extract(CASE WHEN (SELECT COUNT(*) FROM ${quoteSqlIdentifier(table)}) = ${expectedCount} THEN '{}' ELSE 'not-json' END, '$');`
    );
  }
  if (!checks.length) throw new Error('备份中没有可恢复的业务表');
  return { schema, checks, defaults, deferred, supplementalFolders };
}

function buildWranglerExecuteArgs(parsed, filePath) {
  const args = ['wrangler', 'd1', 'execute', parsed.database];
  if (parsed.env) {
    args.push('--env', parsed.env);
  }
  args.push(parsed.remote ? '--remote' : '--local');
  args.push('--file', filePath);
  return args;
}

// ============================================================================
// 主流程
// ============================================================================

const USAGE_TEXT = `
数据库灾备恢复脚本

使用方法:
  node scripts/restore.js <backup-file.json.gz> [选项]

选项:
  -d, --database <name>   目标数据库 (默认: kk-life-db)
  -e, --env <name>        Wrangler 环境名称 (如 preview / production)
  -r, --remote            恢复到远程生产环境
  --dry-run               仅解析校验并打印拓扑恢复计划，不执行
  --clear-first           清空目标库，重建空结构并严格恢复、核对备份 (危险!)
  --init-sql <path>       自定义 init-database.sql 路径

示例:
  node scripts/restore.js backup_2026-01-01.json.gz --remote
`;

export async function runRestoreCli(options = {}) {
  const args = options.args || process.argv.slice(2);
  const parsed = options.parsedOptions || parseArgs(args);
  const existsSyncImpl = options.existsSyncImpl || existsSync;
  const readGzipJsonImpl = options.readGzipJsonImpl || readGzipJson;
  const writeFileSyncImpl = options.writeFileSyncImpl || writeFileSync;
  const mkdtempSyncImpl = options.mkdtempSyncImpl || mkdtempSync;
  const rmSyncImpl = options.rmSyncImpl || rmSync;
  const execFileSyncImpl = options.execFileSyncImpl || execFileSync;
  const pnpmBin = options.pnpmBin || (process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm');
  const sleepImpl =
    options.sleepImpl || ((ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms)));
  const logImpl = options.logImpl || log;
  const printLine = options.printLine || console.log;
  const initSqlPath = path.resolve(
    options.initSqlPath || parsed.initSql || DEFAULT_INIT_SQL_PATH
  );
  const batchSize =
    Number.isInteger(options.batchSize) && options.batchSize > 0
      ? Math.min(options.batchSize, DEFAULT_BATCH_SIZE)
      : DEFAULT_BATCH_SIZE;

  // 1. 参数与文件校验
  if (!parsed.backupFile) {
    printLine(USAGE_TEXT);
    return 1;
  }

  if (!existsSyncImpl(parsed.backupFile)) {
    logImpl(`备份文件不存在: ${parsed.backupFile}`, 'error');
    return 1;
  }

  let schemaPlan;
  try {
    schemaPlan = options.schemaPlan || loadSchemaRestorePlan(initSqlPath);
  } catch (e) {
    logImpl(`无法加载 Schema 拓扑计划 (${initSqlPath}): ${e.message}`, 'error');
    return 1;
  }

  logImpl(`正在读取备份文件: ${path.basename(parsed.backupFile)}`);
  const backup = await readGzipJsonImpl(parsed.backupFile);

  if (!backup || !backup.metadata || !backup.data || typeof backup.data !== 'object') {
    logImpl('备份文件格式无效 (缺少 metadata 或 data)', 'error');
    return 1;
  }

  const schemaTableSet = new Set(schemaPlan.tables);
  const virtualTableSet = new Set(schemaPlan.virtualTables || schemaPlan.ftsTables || []);
  const backupTableNames = Object.keys(backup.data);

  logImpl(`备份时间: ${backup.metadata.createdAt}`);
  logImpl(`备份版本: ${backup.metadata.version}`);
  logImpl(`包含表: ${backupTableNames.length} 个（Schema 业务表 ${schemaPlan.tables.length} 个）`);

  let totalRows = 0;
  const tableStats = {};
  for (const [table, info] of Object.entries(backup.data)) {
    const count = Array.isArray(info?.rows) ? info.rows.length : 0;
    tableStats[table] = count;
    totalRows += count;
  }
  logImpl(`总记录数: ${totalRows}`);

  const skippedIgnoredTables = [];
  const unknownTables = [];
  for (const table of backupTableNames) {
    if (schemaTableSet.has(table)) continue;
    if (isIgnoredRestoreTable(table, virtualTableSet)) {
      skippedIgnoredTables.push(table);
    } else {
      unknownTables.push(table);
    }
  }

  let fullRestore;
  if (parsed.clearFirst) {
    try {
      if (unknownTables.length) throw new Error(`备份中存在未知表: ${unknownTables.join(', ')}`);
      fullRestore = planFullRestore(schemaPlan, backup.data);
    } catch (e) {
      logImpl(`全量恢复预检失败: ${e.message}`, 'error');
      return 1;
    }
  }

  if (parsed.dryRun) {
    logImpl('Dry-run 模式，以下是动态拓扑恢复计划:', 'info');
    for (const table of schemaPlan.tables) {
      if (tableStats[table] !== undefined) {
        printLine(`  ${table}: ${tableStats[table]} 条`);
      }
    }
    for (const table of skippedIgnoredTables) {
      logImpl(`内部/FTS 表 "${table}" 将自动跳过`, 'info');
    }
    for (const table of unknownTables) {
      logImpl(`未知表 "${table}" 不在当前 Schema 中，将被跳过`, 'warn');
    }
    return 0;
  }

  if (parsed.remote) {
    logImpl(`⚠️  即将恢复到 远程生产数据库: ${parsed.database}`, 'warn');
    logImpl('按 Ctrl+C 取消，或等待 5 秒继续...', 'warn');
    await sleepImpl(5000);
  }

  const tempDir = mkdtempSyncImpl(path.join(os.tmpdir(), 'kk-life-restore-'));

  try {
    const runWranglerSqlFile = (sqlFilePath) => {
      const wranglerArgs = buildWranglerExecuteArgs(parsed, sqlFilePath);
      execFileSyncImpl(pnpmBin, wranglerArgs, {
        stdio: 'pipe',
        encoding: 'utf8',
      });
    };

    const runStatements = (filename, statements) => {
      const file = path.join(tempDir, filename);
      for (let i = 0; i < statements.length; i += DEFAULT_BATCH_SIZE) {
        writeFileSyncImpl(file, `${statements.slice(i, i + DEFAULT_BATCH_SIZE).join('\n')}\n`, 'utf-8');
        runWranglerSqlFile(file);
      }
    };

    // 2. 清空数据库，只重建空结构
    if (fullRestore) {
      if (!existsSyncImpl(initSqlPath)) {
        logImpl(`无法重建 Schema：未找到初始化脚本 ${initSqlPath}`, 'error');
        return 1;
      }

      logImpl('正在清空目标数据库...', 'warn');
      const tmpDropFile = path.join(tempDir, 'restore_drop.sql');
      writeFileSyncImpl(tmpDropFile, `${buildDropSchemaSql(schemaPlan)}\n`, 'utf-8');

      try {
        runWranglerSqlFile(tmpDropFile);
      } catch (e) {
        logImpl(`清空数据库失败，已中止恢复: ${e.message}`, 'error');
        return 1;
      }

      logImpl(`正在从 ${path.basename(initSqlPath)} 重建空结构...`, 'info');
      try {
        runStatements('restore_schema.sql', fullRestore.schema);
      } catch (e) {
        logImpl(`重建 Schema 失败，已中止恢复: ${e.message}`, 'error');
        return 1;
      }
      logImpl('空结构重建完成', 'info');
    }

    for (const table of unknownTables) {
      logImpl(`未知表 "${table}" 不在当前 Schema 中，将被跳过`, 'warn');
    }

    // 3. 按动态拓扑顺序恢复全部有效业务表
    for (const table of schemaPlan.tables) {
      // 旧备份整表缺失时，在该表的拓扑位置补种子，以便后续子表能引用默认父行。
      const missing = fullRestore && !Object.hasOwn(backup.data, table);
      let rows = missing ? schemaPlan.seeds.get(table) : backup.data[table]?.rows;
      if (table === 'folders' && fullRestore?.supplementalFolders.length) {
        rows = [...rows, ...fullRestore.supplementalFolders];
      }
      if (!Array.isArray(rows) || rows.length === 0) {
        continue;
      }

      let orderedRows;
      try {
        orderedRows = prepareTableRowsForRestore(
          table,
          rows,
          schemaPlan.selfForeignKeys.get(table)
        );
      } catch (e) {
        logImpl(`表 ${table} 行排序失败，已中止恢复: ${e.message}`, 'error');
        return 1;
      }

      const allowedColumns = schemaPlan.insertableColumns?.get(table) || null;
      logImpl(`${missing ? '补齐缺表种子' : '恢复表'} ${table}: ${orderedRows.length} 条...`);

      for (let i = 0; i < orderedRows.length; i += batchSize) {
        const batch = orderedRows.slice(i, i + batchSize);
        const batchNo = Math.floor(i / batchSize) + 1;

        let sqlStatements;
        try {
          sqlStatements = batch.map((row) =>
            generateInsertSql(table, row, allowedColumns, { strict: parsed.clearFirst })
          );
        } catch (e) {
          logImpl(`表 ${table} 批次 ${batchNo} 生成 SQL 失败，已中止恢复: ${e.message}`, 'error');
          return 1;
        }

        try {
          runStatements(missing ? 'restore_seeds.sql' : 'restore_batch.sql', sqlStatements);
        } catch (e) {
          logImpl(`表 ${table} 批次 ${batchNo} 执行失败，已中止恢复: ${e.message}`, 'error');
          return 1;
        }
      }

      if (!fullRestore) {
        logImpl(`${table}: 增量提交 ${orderedRows.length} 条，冲突行保留原值`, 'info');
      }
    }

    if (fullRestore) {
      try {
        runStatements('restore_verify.sql', fullRestore.checks);
        logImpl(`已核对 ${fullRestore.checks.length} 张备份表的实际行数`, 'info');
        runStatements('restore_defaults.sql', fullRestore.defaults);
        runStatements('restore_triggers.sql', fullRestore.deferred);
      } catch (e) {
        logImpl(`全量恢复核验或补齐缺省项、触发器失败，已中止恢复: ${e.message}`, 'error');
        return 1;
      }
    }

    // 4. 恢复末尾重建全部 FTS5 虚表索引
    const ftsTables = schemaPlan.ftsTables ?? REQUIRED_FTS5_REBUILD_TABLES;
    if (ftsTables.length) {
      logImpl(`正在重建 FTS5 全文索引 (${ftsTables.join(', ')})...`, 'info');
      try {
        runStatements('restore_fts_rebuild.sql', ftsTables.map((table) => buildFtsRebuildSql([table])));
      } catch (e) {
        logImpl(`重建 FTS5 索引失败，已中止恢复: ${e.message}`, 'error');
        return 1;
      }
    }

    logImpl('🎉 数据库恢复完成!', 'success');
    return 0;
  } finally {
    try {
      rmSyncImpl(tempDir, { recursive: true, force: true });
    } catch {
      // 临时目录清理失败不掩盖主流程退出码
    }
  }
}

export async function main() {
  const exitCode = await runRestoreCli();
  process.exit(exitCode);
}

const isMain = process.argv[1] && __filename === path.resolve(process.argv[1]);
if (isMain) {
  main().catch((e) => {
    log(`恢复失败: ${e.message}`, 'error');
    process.exit(1);
  });
}
