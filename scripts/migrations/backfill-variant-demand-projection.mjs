#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_DB = 'DB';
const DEFAULT_BATCH_SIZE = 50;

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

function sqlNullableString(value) {
  if (value === null || value === undefined || value === '') return 'NULL';
  return sqlString(value);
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
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'kk-backfill-variant-demand-'));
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

export function buildSelectVariantDemandProjectionSql({ limit = null } = {}) {
  const clauses = [
    `SELECT
      ol.variant_id AS variant_id,
      COALESCE(SUM(CASE WHEN o.status = 'confirmed' THEN MAX(ol.ordered_qty - ol.cancelled_qty - ol.shipped_qty, 0) ELSE 0 END), 0) AS confirmed_qty,
      COALESCE(SUM(CASE WHEN o.status = 'production' THEN MAX(ol.ordered_qty - ol.cancelled_qty - ol.shipped_qty, 0) ELSE 0 END), 0) AS production_qty,
      COALESCE(SUM(CASE WHEN o.status = 'shipping' THEN MAX(ol.ordered_qty - ol.cancelled_qty - ol.shipped_qty, 0) ELSE 0 END), 0) AS shipping_qty,
      COALESCE(SUM(CASE WHEN o.status = 'arrived' THEN MAX(ol.ordered_qty - ol.cancelled_qty - ol.shipped_qty, 0) ELSE 0 END), 0) AS arrived_qty,
      COALESCE(SUM(MAX(ol.ordered_qty - ol.cancelled_qty - ol.shipped_qty, 0)), 0) AS total_demand,
      COUNT(DISTINCT o.id) AS order_count,
      GROUP_CONCAT(DISTINCT CASE WHEN o.status = 'confirmed' THEN o.id END) AS order_ids,
      MAX(COALESCE(o.updated_at, o.created_at, ol.updated_at, ol.created_at)) AS projection_updated_at
    FROM order_lines ol
    JOIN orders o ON o.id = ol.order_id
    WHERE o.status IN ('confirmed', 'production', 'shipping', 'arrived')
      AND o.archived_at IS NULL
      AND ol.variant_id IS NOT NULL
    GROUP BY ol.variant_id
    ORDER BY ol.variant_id ASC`,
  ];

  if (limit) {
    clauses.push(`LIMIT ${limit}`);
  }

  return clauses.join('\n');
}

/**
 * 全量模式（无 --limit）清理不在活跃需求集内的残留投影行，消除历史归零变体脏数据
 */
export function buildDeleteStaleVariantDemandProjectionSql() {
  return `
DELETE FROM variant_demand_projection
WHERE NOT EXISTS (
  SELECT 1
  FROM order_lines ol
  JOIN orders o ON o.id = ol.order_id
  WHERE ol.variant_id = variant_demand_projection.variant_id
    AND o.archived_at IS NULL
    AND o.status IN ('confirmed', 'production', 'shipping', 'arrived')
);`.trim();
}

export function mapVariantDemandProjectionRow(row = {}) {
  return {
    variant_id: row.variant_id,
    confirmed_qty: Number(row.confirmed_qty || 0),
    production_qty: Number(row.production_qty || 0),
    shipping_qty: Number(row.shipping_qty || 0),
    arrived_qty: Number(row.arrived_qty || 0),
    total_demand: Number(row.total_demand || 0),
    order_count: Number(row.order_count || 0),
    order_ids: row.order_ids || null,
    updated_at: Number(row.projection_updated_at || row.updated_at || 0),
  };
}

export function buildUpsertVariantDemandProjectionSql(row = {}) {
  return `
INSERT INTO variant_demand_projection (
  variant_id,
  confirmed_qty,
  production_qty,
  shipping_qty,
  arrived_qty,
  total_demand,
  order_count,
  order_ids,
  updated_at
) VALUES (
  ${sqlString(row.variant_id)},
  ${sqlNumber(row.confirmed_qty, 0)},
  ${sqlNumber(row.production_qty, 0)},
  ${sqlNumber(row.shipping_qty, 0)},
  ${sqlNumber(row.arrived_qty, 0)},
  ${sqlNumber(row.total_demand, 0)},
  ${sqlNumber(row.order_count, 0)},
  ${sqlNullableString(row.order_ids)},
  ${sqlNumber(row.updated_at, Date.now())}
)
ON CONFLICT(variant_id) DO UPDATE SET
  confirmed_qty = excluded.confirmed_qty,
  production_qty = excluded.production_qty,
  shipping_qty = excluded.shipping_qty,
  arrived_qty = excluded.arrived_qty,
  total_demand = excluded.total_demand,
  order_count = excluded.order_count,
  order_ids = excluded.order_ids,
  updated_at = excluded.updated_at;`.trim();
}

export function buildUpsertVariantDemandProjectionBatchSql(rows = []) {
  return rows.map((row) => buildUpsertVariantDemandProjectionSql(row)).join('\n');
}

export function selectVariantDemandProjectionRows(options, deps = {}) {
  return runD1Json(
    options,
    buildSelectVariantDemandProjectionSql({ limit: options.limit }),
    deps
  );
}

export function main(deps = {}) {
  const options = deps.options || parseArgs(deps.argv || process.argv.slice(2));
  const rows = selectVariantDemandProjectionRows(options, deps).map(mapVariantDemandProjectionRow);
  const isFullRun = !options.limit;

  if (options.dryRun) {
    console.log(
      `[backfill-variant-demand-projection] dry-run rows=${rows.length} fullCleanup=${isFullRun}`
    );
    return { upserted: rows.length, cleanedStale: false };
  }

  const chunkSize =
    Number.isInteger(deps.batchSize) && deps.batchSize > 0 ? deps.batchSize : DEFAULT_BATCH_SIZE;
  for (let index = 0; index < rows.length; index += chunkSize) {
    runD1SqlFile(
      options,
      buildUpsertVariantDemandProjectionBatchSql(rows.slice(index, index + chunkSize)),
      deps
    );
  }

  let cleanedStale = false;
  if (isFullRun) {
    runD1SqlFile(options, buildDeleteStaleVariantDemandProjectionSql(), deps);
    cleanedStale = true;
  }

  console.log(
    `[backfill-variant-demand-projection] upserted ${rows.length} rows (cleanedStale=${cleanedStale})`
  );
  return { upserted: rows.length, cleanedStale };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  try {
    main();
  } catch (error) {
    console.error(`[backfill-variant-demand-projection] failed: ${error.message}`);
    process.exit(1);
  }
}
