#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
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

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--database' || arg === '-d') {
      options.database = argv[i + 1] || DEFAULT_DB;
      i += 1;
      continue;
    }
    if (arg === '--env' || arg === '-e') {
      options.env = argv[i + 1] || null;
      i += 1;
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
      const parsed = Number(argv[i + 1]);
      if (Number.isFinite(parsed) && parsed > 0) {
        options.limit = Math.floor(parsed);
      }
      i += 1;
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
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'kk-backfill-order-lines-'));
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

export function parseJsonLoose(raw, fallback = {}) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

export function pickSnapshotSpec(currentData) {
  if (currentData.specifications) return currentData.specifications;
  if (currentData.specs) return currentData.specs;
  if (currentData.options_values) return currentData.options_values;
  if (currentData.optionsValues) return currentData.optionsValues;
  return null;
}

function inferLegacyLineProgress(legacyOrder, orderedQty) {
  const status = String(legacyOrder.status || '')
    .trim()
    .toLowerCase();
  const procurementStatus = String(legacyOrder.procurement_status || '')
    .trim()
    .toLowerCase();
  const ordered = Number.isFinite(orderedQty) && orderedQty > 0 ? Math.trunc(orderedQty) : 1;

  const progress = {
    procured_qty: 0,
    received_qty: 0,
    reserved_qty: 0,
    shipped_qty: 0,
    cancelled_qty: 0,
    display_status: 'unprocured',
  };

  if (['void', 'rejected', 'cancelled'].includes(status)) {
    progress.cancelled_qty = ordered;
    progress.display_status = 'cancelled';
    return progress;
  }

  if (
    ['production', 'shipping', 'arrived', 'delivered'].includes(status) ||
    ['ordered', 'partially_arrived', 'arrived'].includes(procurementStatus)
  ) {
    progress.procured_qty = ordered;
  }

  if (status === 'delivered') {
    progress.received_qty = ordered;
    progress.shipped_qty = ordered;
    progress.display_status = 'completed';
    return progress;
  }

  if (status === 'arrived' || procurementStatus === 'arrived') {
    progress.received_qty = ordered;
    progress.display_status = 'ready';
    return progress;
  }

  if (procurementStatus === 'partially_arrived' && ordered > 1) {
    progress.display_status = 'fully_procured';
    return progress;
  }

  if (progress.procured_qty >= ordered) {
    progress.display_status = 'fully_procured';
  } else if (progress.procured_qty > 0) {
    progress.display_status = 'partially_procured';
  }

  return progress;
}

function hasOrdersColumn(options, columnName, deps = {}) {
  const tableInfoRows = runD1Json(options, "PRAGMA table_info('orders');", deps);
  return tableInfoRows.some((row) => String(row?.name || '').trim() === columnName);
}

function hasOrdersVariantIdColumn(options, deps = {}) {
  return hasOrdersColumn(options, 'variant_id', deps);
}

function hasOrdersProcurementStatusColumn(options, deps = {}) {
  return hasOrdersColumn(options, 'procurement_status', deps);
}

export function buildSelectLegacyOrdersSql({ hasVariantId, hasProcurementStatus, limit = null }) {
  const clauses = [
    `SELECT id, product_id, ${hasVariantId ? 'variant_id' : 'NULL AS variant_id'}, quantity, status, ${hasProcurementStatus ? 'procurement_status' : 'NULL AS procurement_status'}, current_data, main_image_id, created_at, updated_at`,
    'FROM orders o',
    'WHERE NOT EXISTS (SELECT 1 FROM order_lines ol WHERE ol.order_id = o.id)',
    'ORDER BY o.created_at ASC',
  ];
  if (limit) clauses.push(`LIMIT ${limit}`);
  return clauses.join(' ');
}

export function selectLegacyOrders(options, deps = {}) {
  const hasVariantId = hasOrdersVariantIdColumn(options, deps);
  const hasProcurementStatus = hasOrdersProcurementStatusColumn(options, deps);
  const sql = buildSelectLegacyOrdersSql({
    hasVariantId,
    hasProcurementStatus,
    limit: options.limit,
  });
  return runD1Json(options, sql, deps);
}

export function mapLegacyOrderToOrderLine(legacyOrder, timestamp = Date.now()) {
  const currentData = parseJsonLoose(legacyOrder.current_data, {});
  const snapshotSpec = pickSnapshotSpec(currentData);
  const createdAt = Number(legacyOrder.created_at) || timestamp;
  const updatedAt = Number(legacyOrder.updated_at) || createdAt;
  const snapshotImage =
    currentData.image || currentData.image_url || legacyOrder.main_image_id || null;
  const variantId =
    legacyOrder.variant_id || currentData.variant_id || currentData.variantId || null;
  const snapshotName = currentData.name || currentData.productName || '';
  const snapshotSku = currentData.sku || currentData.variantSku || '';
  const orderedQty = Number(legacyOrder.quantity || 1);
  const normalizedOrderedQty =
    Number.isFinite(orderedQty) && orderedQty > 0 ? Math.trunc(orderedQty) : 1;
  const progress = inferLegacyLineProgress(legacyOrder, normalizedOrderedQty);

  return {
    id: randomUUID(),
    order_id: legacyOrder.id,
    product_id: legacyOrder.product_id || null,
    variant_id: variantId,
    snapshot_name: snapshotName,
    snapshot_sku: snapshotSku || null,
    snapshot_specs: snapshotSpec ? JSON.stringify(snapshotSpec) : null,
    snapshot_image: snapshotImage,
    ordered_qty: normalizedOrderedQty,
    procured_qty: progress.procured_qty,
    received_qty: progress.received_qty,
    reserved_qty: progress.reserved_qty,
    shipped_qty: progress.shipped_qty,
    cancelled_qty: progress.cancelled_qty,
    display_status: progress.display_status,
    created_at: createdAt,
    updated_at: updatedAt,
  };
}

export function buildInsertOrderLineSql(legacyOrder, timestamp = Date.now()) {
  const row = mapLegacyOrderToOrderLine(legacyOrder, timestamp);

  return `
INSERT INTO order_lines (
  id,
  order_id,
  product_id,
  variant_id,
  snapshot_name,
  snapshot_sku,
  snapshot_specs,
  snapshot_image,
  ordered_qty,
  procured_qty,
  received_qty,
  reserved_qty,
  shipped_qty,
  cancelled_qty,
  display_status,
  created_at,
  updated_at
) VALUES (
  ${sqlString(row.id)},
  ${sqlString(row.order_id)},
  ${sqlNullableString(row.product_id)},
  ${sqlNullableString(row.variant_id)},
  ${sqlString(row.snapshot_name)},
  ${sqlNullableString(row.snapshot_sku)},
  ${sqlNullableString(row.snapshot_specs)},
  ${sqlNullableString(row.snapshot_image)},
  ${sqlNumber(row.ordered_qty, 1)},
  ${sqlNumber(row.procured_qty, 0)},
  ${sqlNumber(row.received_qty, 0)},
  ${sqlNumber(row.reserved_qty, 0)},
  ${sqlNumber(row.shipped_qty, 0)},
  ${sqlNumber(row.cancelled_qty, 0)},
  ${sqlString(row.display_status || 'unprocured')},
  ${sqlNumber(row.created_at, timestamp)},
  ${sqlNumber(row.updated_at, row.created_at)}
);`.trim();
}

export function buildInsertOrderLinesBatchSql(legacyOrders = [], timestamp = Date.now()) {
  return legacyOrders.map((order) => buildInsertOrderLineSql(order, timestamp)).join('\n');
}

export function main(deps = {}) {
  const options = deps.options || parseArgs(deps.argv || process.argv.slice(2));
  const legacyOrders = selectLegacyOrders(options, deps);

  if (!legacyOrders.length) {
    console.log('[backfill-order-lines] no legacy orders to backfill');
    return 0;
  }

  if (options.dryRun) {
    console.log(`[backfill-order-lines] dry-run matched ${legacyOrders.length} order(s)`);
    return legacyOrders.length;
  }

  const chunkSize =
    Number.isInteger(deps.batchSize) && deps.batchSize > 0 ? deps.batchSize : DEFAULT_BATCH_SIZE;
  let inserted = 0;

  for (let index = 0; index < legacyOrders.length; index += chunkSize) {
    const chunk = legacyOrders.slice(index, index + chunkSize);
    runD1SqlFile(options, buildInsertOrderLinesBatchSql(chunk), deps);
    inserted += chunk.length;
  }

  console.log(`[backfill-order-lines] inserted ${inserted} order_lines row(s)`);
  return inserted;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  try {
    main();
  } catch (error) {
    console.error(`[backfill-order-lines] failed: ${error.message}`);
    process.exit(1);
  }
}
