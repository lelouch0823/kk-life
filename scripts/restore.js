#!/usr/bin/env node
/**
 * 数据库灾备恢复脚本
 * 从 R2 备份文件 (backup_xxx.json.gz) 恢复数据到 D1 数据库
 *
 * 特性：
 * - 基于 scripts/init-database.sql + SQLite PRAGMA foreign_key_list 动态构建全业务表拓扑排序
 * - 对自引用表（categories / folders / spaces 等）按父先子后拓扑排序
 * - --clear-first 删表后自动重放 scripts/init-database.sql 重建完整 Schema 再灌数据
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
 * 生成 INSERT OR IGNORE 语句（表名与列名严格双引号转义；可选按目标表可写列白名单自动跳过生成列）
 */
export function generateInsertSql(tableName, row, allowedColumns = null) {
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
  return `INSERT OR IGNORE INTO ${quotedTable} (${quotedCols}) VALUES (${values});`;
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
        `SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL`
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
    for (const table of orderedTables) {
      // PRAGMA table_info 仅返回可写入的常规列，自动排除 SQLite VIRTUAL/STORED 生成列（如 spaces.sku 等）
      const colRows = db.prepare(`PRAGMA table_info(${quoteSqlIdentifier(table)})`).all();
      insertableColumns.set(
        table,
        new Set(colRows.map((col) => col.name).filter(Boolean))
      );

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
        ...REQUIRED_FTS5_REBUILD_TABLES.filter(
          (name) => ftsTablesSet.size === 0 || ftsTablesSet.has(name)
        ),
        ...[...ftsTablesSet].sort(),
      ]),
    ];

    return {
      tables: orderedTables,
      selfForeignKeys,
      insertableColumns,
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
  const tables = ftsTables && ftsTables.length > 0 ? ftsTables : REQUIRED_FTS5_REBUILD_TABLES;
  return tables
    .map((table) => {
      const q = quoteSqlIdentifier(table);
      return `INSERT INTO ${q}(${q}) VALUES('rebuild');`;
    })
    .join('\n');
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
  --clear-first           恢复前清空目标库并自动重放 scripts/init-database.sql 重建 Schema (危险!)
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
      ? options.batchSize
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

    // 2. 清空数据库并重放 init-database.sql 重建完整 Schema
    if (parsed.clearFirst) {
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

      logImpl(`正在重放 Schema 初始化脚本: ${path.basename(initSqlPath)}...`, 'info');
      try {
        runWranglerSqlFile(initSqlPath);
      } catch (e) {
        logImpl(`重建 Schema 失败，已中止恢复: ${e.message}`, 'error');
        return 1;
      }
      logImpl('Schema 重建完成', 'success');
    }

    for (const table of unknownTables) {
      logImpl(`未知表 "${table}" 不在当前 Schema 中，将被跳过`, 'warn');
    }

    // 3. 按动态拓扑顺序恢复全部有效业务表
    const tmpBatchFile = path.join(tempDir, 'restore_batch.sql');

    for (const table of schemaPlan.tables) {
      const info = backup.data[table];
      if (!info || !Array.isArray(info.rows) || info.rows.length === 0) {
        continue;
      }

      let orderedRows;
      try {
        orderedRows = prepareTableRowsForRestore(
          table,
          info.rows,
          schemaPlan.selfForeignKeys.get(table)
        );
      } catch (e) {
        logImpl(`表 ${table} 行排序失败，已中止恢复: ${e.message}`, 'error');
        return 1;
      }

      const allowedColumns = schemaPlan.insertableColumns?.get(table) || null;
      logImpl(`恢复表 ${table}: ${orderedRows.length} 条...`);
      let restoredCount = 0;

      for (let i = 0; i < orderedRows.length; i += batchSize) {
        const batch = orderedRows.slice(i, i + batchSize);
        const batchNo = Math.floor(i / batchSize) + 1;

        let sqlStatements;
        try {
          sqlStatements = batch
            .map((row) => generateInsertSql(table, row, allowedColumns))
            .join('\n');
        } catch (e) {
          logImpl(`表 ${table} 批次 ${batchNo} 生成 SQL 失败，已中止恢复: ${e.message}`, 'error');
          return 1;
        }

        writeFileSyncImpl(tmpBatchFile, `${sqlStatements}\n`, 'utf-8');

        try {
          runWranglerSqlFile(tmpBatchFile);
          restoredCount += batch.length;
        } catch (e) {
          logImpl(`表 ${table} 批次 ${batchNo} 执行失败，已中止恢复: ${e.message}`, 'error');
          return 1;
        }
      }

      logImpl(`${table}: ${restoredCount}/${orderedRows.length} 条恢复成功`, 'success');
    }

    // 4. 恢复末尾重建全部 FTS5 虚表索引
    const ftsTables =
      schemaPlan.ftsTables && schemaPlan.ftsTables.length > 0
        ? schemaPlan.ftsTables
        : REQUIRED_FTS5_REBUILD_TABLES;
    const tmpFtsFile = path.join(tempDir, 'restore_fts_rebuild.sql');
    writeFileSyncImpl(tmpFtsFile, `${buildFtsRebuildSql(ftsTables)}\n`, 'utf-8');

    logImpl(`正在重建 FTS5 全文索引 (${ftsTables.join(', ')})...`, 'info');
    try {
      runWranglerSqlFile(tmpFtsFile);
    } catch (e) {
      logImpl(`重建 FTS5 索引失败，已中止恢复: ${e.message}`, 'error');
      return 1;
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
