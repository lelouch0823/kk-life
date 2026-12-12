#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_DB = 'DB';
// 每行输出 2 条 SQL（order_payloads upsert + orders summary update），每批 40 行 = 80 条语句
const DEFAULT_BATCH_SIZE = 40;

export function parseArgs(argv = []) {
  const options = {
    database: DEFAULT_DB,
    env: null,
    remote: false,
    dryRun: false,
    limit: null,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--database' || arg === '-d') {
      options.database = argv[index + 1] || DEFAULT_DB;
      index += 1;
      continue;
    }
    if (arg === '--env' || arg === '-e') {
      options.env = argv[index + 1] || null;
      index += 1;
      continue;
    }
    if (arg === '--remote' || arg === '-r') {
      options.remote = true;
      continue;
    }
    if (arg === '--dry-run') {
      options.dryRun = true;
      continue;
    }
    if (arg === '--limit') {
      const parsed = Number(argv[index + 1]);
      if (Number.isFinite(parsed) && parsed > 0) {
        options.limit = Math.floor(parsed);
      }
      index += 1;
    }
  }

  return options;
}

function sqlString(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function sqlNumber(value, fallback = 0) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return String(fallback);
  return String(Math.trunc(numeric));
}

function getPnpmBin(deps = {}) {
  return deps.pnpmBin || (process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm');
}

export function buildWranglerArgs(options, modeArgs = []) {
  const args = ['wrangler', 'd1', 'execute', options.database || DEFAULT_DB];
  if (options.env) {
    args.push('--env', options.env);
  }
  args.push(options.remote ? '--remote' : '--local');
  args.push(...modeArgs);
  return args;
}

export function runD1Json(options, command, deps = {}) {
  const exec = deps.execFileSyncImpl || execFileSync;
  const args = buildWranglerArgs(options, ['--command', command, '--json']);
  const output = exec(getPnpmBin(deps), args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const parsed = JSON.parse(output);

  if (!Array.isArray(parsed)) return [];
  const firstWithResults = parsed.find((entry) => Array.isArray(entry?.results));
  return firstWithResults?.results || [];
}

export function runD1SqlFile(options, sql, deps = {}) {
  const exec = deps.execFileSyncImpl || execFileSync;
  const mkdtempSync = deps.mkdtempSyncImpl || fs.mkdtempSync;
  const writeFileSync = deps.writeFileSyncImpl || fs.writeFileSync;
  const rmSync = deps.rmSyncImpl || fs.rmSync;
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'kk-backfill-order-payloads-'));
  const sqlFile = path.join(tempDir, 'batch.sql');

  try {
    writeFileSync(sqlFile, `${sql}\n`, 'utf8');
    const args = buildWranglerArgs(options, ['--file', sqlFile]);
    return exec(getPnpmBin(deps), args, {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
  } finally {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // 忽略临时文件清理异常
    }
  }
}

export function buildSelectOrderPayloadRowsSql({ limit = null } = {}) {
  const clauses = [
    `SELECT
      o.id AS order_id,
      o.original_data,
      o.current_data,
      COALESCE(NULLIF(json_extract(o.current_data, '$.name'), ''), NULLIF(json_extract(o.original_data, '$.name'), ''), '') AS summary_name,
      COALESCE(NULLIF(json_extract(o.current_data, '$.brand'), ''), NULLIF(json_extract(o.original_data, '$.brand'), ''), '') AS summary_brand,
      COALESCE(
        NULLIF(json_extract(o.current_data, '$.sku'), ''),
        NULLIF(json_extract(o.current_data, '$.variant_sku'), ''),
        NULLIF(json_extract(o.current_data, '$.spu'), ''),
        NULLIF(json_extract(o.original_data, '$.sku'), ''),
        NULLIF(json_extract(o.original_data, '$.variant_sku'), ''),
        NULLIF(json_extract(o.original_data, '$.spu'), ''),
        ''
      ) AS summary_sku,
      o.updated_at
    FROM orders o
    ORDER BY o.created_at ASC`,
  ];

  if (limit) clauses.push(`LIMIT ${limit}`);
  return clauses.join('\n');
}

export function mapOrderPayloadRow(row = {}) {
  return {
    order_id: row.order_id,
    original_data: row.original_data || '{}',
    current_data: row.current_data || '{}',
    summary_name: row.summary_name || '',
    summary_brand: row.summary_brand || '',
    summary_sku: row.summary_sku || '',
    updated_at: Number(row.updated_at || 0),
  };
}

export function buildUpsertOrderPayloadSql(row = {}) {
  return `
INSERT INTO order_payloads (order_id, original_data, current_data, created_at, updated_at)
VALUES (
  ${sqlString(row.order_id)},
  ${sqlString(row.original_data || '{}')},
  ${sqlString(row.current_data || '{}')},
  ${sqlNumber(row.updated_at, Date.now())},
  ${sqlNumber(row.updated_at, Date.now())}
)
ON CONFLICT(order_id) DO UPDATE SET
  original_data = excluded.original_data,
  current_data = excluded.current_data,
  updated_at = excluded.updated_at;

UPDATE orders
SET
  summary_name = ${sqlString(row.summary_name || '')},
  summary_brand = ${sqlString(row.summary_brand || '')},
  summary_sku = ${sqlString(row.summary_sku || '')}
WHERE id = ${sqlString(row.order_id)};
`.trim();
}

export function buildUpsertOrderPayloadsBatchSql(rows = []) {
  return rows.map((row) => buildUpsertOrderPayloadSql(row)).join('\n');
}

export function main(deps = {}) {
  const options = deps.options || parseArgs(deps.argv || process.argv.slice(2));
  const rows = runD1Json(
    options,
    buildSelectOrderPayloadRowsSql({ limit: options.limit }),
    deps
  ).map(mapOrderPayloadRow);

  if (!rows.length) {
    console.log('[backfill-order-payloads] no orders to backfill');
    return 0;
  }

  if (options.dryRun) {
    console.log(`[backfill-order-payloads] dry-run rows=${rows.length}`);
    return rows.length;
  }

  const chunkSize =
    Number.isInteger(deps.batchSize) && deps.batchSize > 0 ? deps.batchSize : DEFAULT_BATCH_SIZE;

  for (let index = 0; index < rows.length; index += chunkSize) {
    const chunk = rows.slice(index, index + chunkSize);
    runD1SqlFile(options, buildUpsertOrderPayloadsBatchSql(chunk), deps);
  }

  console.log(`[backfill-order-payloads] upserted ${rows.length} rows`);
  return rows.length;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  try {
    main();
  } catch (error) {
    console.error(`[backfill-order-payloads] failed: ${error.message}`);
    process.exit(1);
  }
}
