#!/usr/bin/env node
/**
 * Astier de Villatte 官网商品数据全量幂等执行脚本（支持 --local 与安全护栏保护下的 --remote）
 *
 * 用法：
 *   node scripts/upstream-import/apply-adv-official-sync.mjs --dry-run
 *   node scripts/upstream-import/apply-adv-official-sync.mjs --local
 *   node scripts/upstream-import/apply-adv-official-sync.mjs --remote --env production --dry-run --plan <plan.json>
 *   node scripts/upstream-import/apply-adv-official-sync.mjs --remote --env production --confirm-remote --plan <plan.json>
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const DEFAULT_PLAN_PATH =
  '/Users/bjw/.gemini/antigravity/brain/410fb27b-2112-4690-a329-83593d716ec1/scratch/adv-official-sync/adv_official_sync_plan.json';
const DEFAULT_R2_META_DB =
  '/Users/bjw/Code/KK-Image/.wrangler/state/v3/r2/miniflare-R2BucketObject/c423fb34ef03703b712949e64727c70e16c651f98700173ca3a92e789e52e782.sqlite';
const ENV_BUCKETS = {
  local: 'kk-life-storage',
  preview: 'kk-life-storage-test',
  production: 'kk-life-storage',
};
const MAX_STATEMENTS_PER_CHUNK = 80;

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i += 1) {
    const key = argv[i];
    if (!key.startsWith('--')) continue;
    const name = key.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) {
      args[name] = true;
    } else {
      args[name] = next;
      i += 1;
    }
  }
  return args;
}

function deterministicUuid(seed) {
  const hex = crypto.createHash('sha256').update(String(seed)).digest('hex').slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function sqlVal(value) {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : 'NULL';
  }
  if (typeof value === 'boolean') return value ? '1' : '0';
  return `'${String(value).replace(/'/g, "''")}'`;
}

function resolveWranglerBin() {
  const localBin = path.resolve('node_modules/.bin/wrangler');
  return fs.existsSync(localBin) ? localBin : 'wrangler';
}

function runWranglerAsync(wranglerBin, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(wranglerBin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, CI: 'true' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(
          new Error(
            `wrangler ${args.slice(0, 5).join(' ')} exited ${code}: ${(stderr || stdout).slice(-500)}`
          )
        );
      }
    });
  });
}

async function runWithRetry(fn, retries = 4) {
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
      }
    }
  }
  throw lastErr;
}

function packStatementGroups(groups, maxStatements = MAX_STATEMENTS_PER_CHUNK) {
  const chunks = [];
  let current = [];
  for (const group of groups) {
    if (!Array.isArray(group) || group.length === 0) continue;
    if (group.length > maxStatements) {
      if (current.length > 0) {
        chunks.push(current);
        current = [];
      }
      for (let i = 0; i < group.length; i += maxStatements) {
        chunks.push(group.slice(i, i + maxStatements));
      }
      continue;
    }
    if (current.length + group.length > maxStatements && current.length > 0) {
      chunks.push(current);
      current = [];
    }
    current.push(...group);
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

function buildStatementGroups({ plan, nowMs }) {
  const groups = [];
  const stats = {
    newCategories: 0,
    imageBlobs: 0,
    existingUpdates: 0,
    multiVariantUpgrades: 0,
    newChildVariants: 0,
    newProducts88: 0,
    costCleanups: 0,
    totalStatements: 0,
  };

  // 1. 系统图片目录
  groups.push([
    `INSERT OR IGNORE INTO folders (id, parent_id, name, created_at, updated_at, is_deleted) VALUES ('sys_root', NULL, '_System', ${nowMs}, ${nowMs}, 0);`,
    `INSERT OR IGNORE INTO folders (id, parent_id, name, created_at, updated_at, is_deleted) VALUES ('sys_products', 'sys_root', 'Products', ${nowMs}, ${nowMs}, 0);`,
  ]);

  // 2. 新增 3 个二级分类
  for (const cat of plan.newCategories || []) {
    stats.newCategories += 1;
    groups.push([
      `INSERT INTO categories (id, name, parent_id, sort_order, created_at) VALUES (${sqlVal(cat.id)}, ${sqlVal(cat.name)}, ${sqlVal(cat.parent_id)}, ${sqlVal(cat.sort_order)}, ${nowMs}) ON CONFLICT(id) DO UPDATE SET name = excluded.name, parent_id = excluded.parent_id, sort_order = excluded.sort_order;`,
    ]);
  }

  // 3. 新增高清图 CAS 元数据（blobs + files）
  for (const blob of plan.uniqueImageBlobs || []) {
    stats.imageBlobs += 1;
    groups.push([
      `INSERT INTO blobs (content_hash, size, mime_type, ref_count, created_at) VALUES (${sqlVal(blob.sha256)}, ${sqlVal(blob.size)}, ${sqlVal(blob.mimeType || 'image/webp')}, 1, ${nowMs}) ON CONFLICT(content_hash) DO UPDATE SET size = excluded.size, mime_type = excluded.mime_type;`,
      `INSERT INTO files (id, folder_id, name, original_name, size, mime_type, storage_key, created_at, is_public, created_by, updated_at, width, height, content_hash, original_hash, status, is_deleted, deleted_at) VALUES (${sqlVal(blob.fileId)}, 'sys_products', ${sqlVal(blob.fileName)}, ${sqlVal(blob.fileName)}, ${sqlVal(blob.size)}, ${sqlVal(blob.mimeType || 'image/webp')}, ${sqlVal(blob.sha256)}, ${nowMs}, 0, 'admin', ${nowMs}, ${sqlVal(blob.width || null)}, ${sqlVal(blob.height || null)}, ${sqlVal(blob.sha256)}, ${sqlVal(blob.sha256)}, 'normal', 0, NULL) ON CONFLICT(id) DO UPDATE SET name = excluded.name, original_name = excluded.original_name, size = excluded.size, mime_type = excluded.mime_type, width = excluded.width, height = excluded.height, updated_at = excluded.updated_at, is_deleted = 0, deleted_at = NULL;`,
    ]);
  }

  // 4. 存量 1,429 件商品更新（严守库存/上游历史码零触碰）
  for (const item of plan.existingUpdates || []) {
    stats.existingUpdates += 1;
    const stmts = [];
    const setCols = [
      `specifications = ${sqlVal(JSON.stringify(item.specifications || {}))}`,
      `description = ${sqlVal(item.description || '')}`,
      `updated_at = ${nowMs}`,
    ];
    if (item.nextName) setCols.push(`name = ${sqlVal(item.nextName)}`);
    if (item.nextCategory) setCols.push(`category = ${sqlVal(item.nextCategory)}`);
    if (item.nextSeries) setCols.push(`series = ${sqlVal(item.nextSeries)}`);
    if (Array.isArray(item.imageOverrideFileIds)) {
      setCols.push(`images = ${sqlVal(JSON.stringify(item.imageOverrideFileIds))}`);
    }
    stmts.push(`UPDATE products SET ${setCols.join(', ')} WHERE id = ${sqlVal(item.productId)};`);

    if (Array.isArray(item.nextCategoryIds) && item.nextCategoryIds.length > 0) {
      stmts.push(`DELETE FROM product_categories WHERE product_id = ${sqlVal(item.productId)};`);
      for (const cid of item.nextCategoryIds) {
        stmts.push(
          `INSERT OR IGNORE INTO product_categories (product_id, category_id) VALUES (${sqlVal(item.productId)}, ${sqlVal(cid)});`
        );
      }
    }

    if (Array.isArray(item.imageOverrideFileIds) && item.imageOverrideFileIds.length > 0) {
      stmts.push(
        `UPDATE product_variants SET image_id = ${sqlVal(item.imageOverrideFileIds[0])}, updated_at = ${nowMs} WHERE id = ${sqlVal(item.variantId)};`
      );
      stmts.push(`DELETE FROM variant_images WHERE variant_id = ${sqlVal(item.variantId)};`);
      item.imageOverrideFileIds.forEach((fid, idx) => {
        const vImgId = deterministicUuid(`vimg:${item.spu}:${fid}`);
        stmts.push(
          `INSERT INTO variant_images (id, variant_id, image_id, sort_order, is_primary, created_at, updated_at) VALUES (${sqlVal(vImgId)}, ${sqlVal(item.variantId)}, ${sqlVal(fid)}, ${idx}, ${idx === 0 ? 1 : 0}, ${nowMs}, ${nowMs}) ON CONFLICT(variant_id, image_id) DO UPDATE SET sort_order = excluded.sort_order, is_primary = excluded.is_primary, updated_at = excluded.updated_at;`
        );
      });
    }

    groups.push(stmts);
  }

  // 5. 7 个多封面同 SKU 文具升级多变体
  for (const mv of plan.multiVariantUpgrades || []) {
    stats.multiVariantUpgrades += 1;
    const stmts = [];
    stmts.push(
      `UPDATE products SET images = ${sqlVal(JSON.stringify(mv.allProductFileIds))}, updated_at = ${nowMs} WHERE id = ${sqlVal(mv.productId)};`
    );
    stmts.push(
      `INSERT INTO product_dimensions (id, product_id, name, status, sort_order, created_at, updated_at) VALUES (${sqlVal(mv.dimensionId)}, ${sqlVal(mv.productId)}, ${sqlVal(mv.dimensionName)}, 'active', 0, ${nowMs}, ${nowMs}) ON CONFLICT(id) DO UPDATE SET name = excluded.name, status = 'active', sort_order = 0, updated_at = excluded.updated_at;`
    );

    for (const v of mv.variants) {
      stmts.push(
        `INSERT INTO product_dimension_values (id, dimension_id, value, status, sort_order, created_at, updated_at, meta) VALUES (${sqlVal(v.dimValId)}, ${sqlVal(mv.dimensionId)}, ${sqlVal(v.label)}, 'active', ${v.sortOrder}, ${nowMs}, ${nowMs}, NULL) ON CONFLICT(id) DO UPDATE SET value = excluded.value, status = 'active', sort_order = excluded.sort_order, updated_at = excluded.updated_at;`
      );
      if (v.isPrimaryExisting) {
        stmts.push(
          `UPDATE product_variants SET options_values = ${sqlVal(v.optionsValuesJson)}, variant_signature = ${sqlVal(v.variantSignature)}, image_id = ${sqlVal(v.fileIds[0] || null)}, updated_at = ${nowMs} WHERE id = ${sqlVal(v.variantId)};`
        );
      } else {
        stats.newChildVariants += 1;
        const vCode = `V${v.variantId.replace(/-/g, '').slice(0, 12).toUpperCase()}`;
        stmts.push(
          `INSERT INTO product_variants (id, product_id, sku, price, cost_price, stock_quantity, options_values, image_id, status, created_at, updated_at, variant_code, alert_threshold, moq, pack_size, order_step, suggested_purchase_price, barcode, supplier_sku, variant_signature) VALUES (${sqlVal(v.variantId)}, ${sqlVal(mv.productId)}, ${sqlVal(v.sku)}, ${sqlVal(v.price)}, ${sqlVal(v.costPrice)}, 0, ${sqlVal(v.optionsValuesJson)}, ${sqlVal(v.fileIds[0] || null)}, 'active', ${nowMs}, ${nowMs}, ${sqlVal(vCode)}, ${sqlVal(v.alertThreshold)}, ${sqlVal(v.moq)}, ${sqlVal(v.packSize)}, ${sqlVal(v.orderStep)}, ${sqlVal(v.suggestedPurchasePrice)}, NULL, ${sqlVal(v.supplierSku)}, ${sqlVal(v.variantSignature)}) ON CONFLICT(sku) DO UPDATE SET options_values = excluded.options_values, variant_signature = excluded.variant_signature, image_id = excluded.image_id, price = excluded.price, cost_price = excluded.cost_price, status = 'active', updated_at = excluded.updated_at;`
        );
        stmts.push(
          `INSERT OR IGNORE INTO inventory_balances (variant_id, on_hand, reserved, available, updated_at) VALUES (${sqlVal(v.variantId)}, 0, 0, 0, ${nowMs});`
        );
      }
      stmts.push(`DELETE FROM variant_images WHERE variant_id = ${sqlVal(v.variantId)};`);
      v.fileIds.forEach((fid, idx) => {
        const vImgId = deterministicUuid(`vimg:${v.sku}:${fid}`);
        stmts.push(
          `INSERT INTO variant_images (id, variant_id, image_id, sort_order, is_primary, created_at, updated_at) VALUES (${sqlVal(vImgId)}, ${sqlVal(v.variantId)}, ${sqlVal(fid)}, ${idx}, ${idx === 0 ? 1 : 0}, ${nowMs}, ${nowMs}) ON CONFLICT(variant_id, image_id) DO UPDATE SET sort_order = excluded.sort_order, is_primary = excluded.is_primary, updated_at = excluded.updated_at;`
        );
      });
    }
    groups.push(stmts);
  }

  // 6. 导入 88 件官网新增商品（不向 variant_upstream_codes 写伪造系统款号）
  for (const np of plan.newProducts88 || []) {
    stats.newProducts88 += 1;
    const productId = deterministicUuid(`product:${np.spu}`);
    const variantId = deterministicUuid(`variant:${np.spu}`);
    const productCode = `P${productId.replace(/-/g, '').slice(0, 12).toUpperCase()}`;
    const variantCode = `V${variantId.replace(/-/g, '').slice(0, 12).toUpperCase()}`;

    const stmts = [
      `INSERT INTO products (id, name, spu, product_code, slug, category, brand, series, description, images, specifications, options, created_at, updated_at, currency) VALUES (${sqlVal(productId)}, ${sqlVal(np.name)}, ${sqlVal(np.spu)}, ${sqlVal(productCode)}, NULL, ${sqlVal(np.minorCategoryName)}, 'ASTIER DE VILLATTE', ${sqlVal(np.series)}, ${sqlVal(np.description)}, ${sqlVal(JSON.stringify(np.fileIds))}, ${sqlVal(JSON.stringify(np.specifications))}, '[]', ${nowMs}, ${nowMs}, 'CNY') ON CONFLICT(spu) DO UPDATE SET name = excluded.name, category = excluded.category, brand = excluded.brand, series = excluded.series, description = excluded.description, images = excluded.images, specifications = excluded.specifications, updated_at = excluded.updated_at;`,
      `INSERT INTO product_variants (id, product_id, sku, price, cost_price, stock_quantity, options_values, image_id, status, created_at, updated_at, variant_code, alert_threshold, moq, pack_size, order_step, suggested_purchase_price, barcode, supplier_sku, variant_signature) VALUES (${sqlVal(variantId)}, (SELECT id FROM products WHERE spu = ${sqlVal(np.spu)}), ${sqlVal(np.spu)}, ${sqlVal(np.price)}, 0, 0, '{}', ${sqlVal(np.fileIds[0] || null)}, 'active', ${nowMs}, ${nowMs}, ${sqlVal(variantCode)}, 5, 1, 1, 1, ${sqlVal(np.suggestedPurchasePrice)}, NULL, ${sqlVal(np.spu)}, '{}') ON CONFLICT(sku) DO UPDATE SET price = excluded.price, suggested_purchase_price = excluded.suggested_purchase_price, image_id = excluded.image_id, supplier_sku = excluded.supplier_sku, status = 'active', updated_at = excluded.updated_at;`,
      `INSERT OR IGNORE INTO inventory_balances (variant_id, on_hand, reserved, available, updated_at) SELECT id, 0, 0, 0, ${nowMs} FROM product_variants WHERE sku = ${sqlVal(np.spu)};`,
      `DELETE FROM product_categories WHERE product_id IN (SELECT id FROM products WHERE spu = ${sqlVal(np.spu)});`,
    ];

    for (const cid of np.categoryIds || []) {
      stmts.push(
        `INSERT OR IGNORE INTO product_categories (product_id, category_id) SELECT id, ${sqlVal(cid)} FROM products WHERE spu = ${sqlVal(np.spu)};`
      );
    }

    stmts.push(
      `DELETE FROM variant_images WHERE variant_id IN (SELECT id FROM product_variants WHERE sku = ${sqlVal(np.spu)});`
    );
    np.fileIds.forEach((fid, idx) => {
      const vImgId = deterministicUuid(`vimg:${np.spu}:${fid}`);
      stmts.push(
        `INSERT INTO variant_images (id, variant_id, image_id, sort_order, is_primary, created_at, updated_at) SELECT ${sqlVal(vImgId)}, pv.id, ${sqlVal(fid)}, ${idx}, ${idx === 0 ? 1 : 0}, ${nowMs}, ${nowMs} FROM product_variants pv WHERE pv.sku = ${sqlVal(np.spu)} ON CONFLICT(variant_id, image_id) DO UPDATE SET sort_order = excluded.sort_order, is_primary = excluded.is_primary, updated_at = excluded.updated_at;`
      );
    });

    groups.push(stmts);
  }

  // 7. 全库 cost_price 精确清洗与 suggested_purchase_price 补全
  for (const c of plan.costCleanups || []) {
    stats.costCleanups += 1;
    const setCols = [`updated_at = ${nowMs}`];
    if (c.updateCost) setCols.push(`cost_price = ${sqlVal(c.newCost)}`);
    if (c.updateSuggested) {
      setCols.push(`suggested_purchase_price = ${sqlVal(c.suggestedPurchasePrice)}`);
    }
    groups.push([
      `UPDATE product_variants SET ${setCols.join(', ')} WHERE id = ${sqlVal(c.variantId)};`,
    ]);
  }

  // 8. 全量重算 ADV product_projection、校准 blobs.ref_count、重建 FTS5
  groups.push([
    `INSERT INTO product_projection (product_id, min_price, min_cost_price, total_stock, total_available, min_alert_threshold, active_variant_count, updated_at)
     SELECT p.id,
            COALESCE(MIN(CASE WHEN pv.status = 'active' THEN pv.price END), 0),
            COALESCE(MIN(CASE WHEN pv.status = 'active' THEN pv.cost_price END), 0),
            COALESCE(SUM(CASE WHEN pv.status = 'active' THEN COALESCE(ib.on_hand, pv.stock_quantity, 0) ELSE 0 END), 0),
            COALESCE(SUM(CASE WHEN pv.status = 'active' THEN COALESCE(ib.available, COALESCE(ib.on_hand, pv.stock_quantity, 0)) ELSE 0 END), 0),
            COALESCE(MIN(CASE WHEN pv.status = 'active' THEN pv.alert_threshold END), 10),
            SUM(CASE WHEN pv.status = 'active' THEN 1 ELSE 0 END),
            ${nowMs}
     FROM products p
     LEFT JOIN product_variants pv ON pv.product_id = p.id
     LEFT JOIN inventory_balances ib ON ib.variant_id = pv.id
     WHERE UPPER(p.brand) LIKE '%ASTIER%'
     GROUP BY p.id
     ON CONFLICT(product_id) DO UPDATE SET
       min_price = excluded.min_price,
       min_cost_price = excluded.min_cost_price,
       total_stock = excluded.total_stock,
       total_available = excluded.total_available,
       min_alert_threshold = excluded.min_alert_threshold,
       active_variant_count = excluded.active_variant_count,
       updated_at = excluded.updated_at;`,
    `UPDATE blobs SET ref_count = (SELECT COUNT(*) FROM files f WHERE f.content_hash = blobs.content_hash AND COALESCE(f.is_deleted, 0) = 0) WHERE ref_count != (SELECT COUNT(*) FROM files f WHERE f.content_hash = blobs.content_hash AND COALESCE(f.is_deleted, 0) = 0);`,
    `INSERT INTO products_fts(products_fts) VALUES('rebuild');`,
    `INSERT INTO files_fts(files_fts) VALUES('rebuild');`,
  ]);

  for (const g of groups) {
    stats.totalStatements += g.length;
  }
  return { groups, stats };
}

function getExistingLocalR2Keys(r2MetaPath) {
  if (!fs.existsSync(r2MetaPath)) return new Set();
  const db = new DatabaseSync(r2MetaPath, { readOnly: true });
  const keys = new Set(
    db
      .prepare(`SELECT key FROM _mf_objects`)
      .all()
      .map((r) => r.key)
  );
  db.close();
  return keys;
}

async function uploadMissingBlobsToR2({
  wranglerBin,
  bucket,
  blobs,
  isLocal,
  r2MetaPath,
  checkpointPath,
  concurrency,
}) {
  const existingInR2 = isLocal ? getExistingLocalR2Keys(r2MetaPath) : new Set();
  const uploaded = fs.existsSync(checkpointPath)
    ? JSON.parse(fs.readFileSync(checkpointPath, 'utf8'))
    : {};

  const pending = blobs.filter(
    (b) => b?.sha256 && !existingInR2.has(b.sha256) && !uploaded[b.sha256]
  );

  const label = isLocal ? 'sync-local' : 'sync-remote';
  if (pending.length === 0) {
    console.error(`[${label}] R2 "${bucket}": all ${blobs.length} blobs already present.`);
    return { total: blobs.length, skippedExistingOrCheckpoint: blobs.length, newlyUploaded: 0 };
  }

  let cursor = 0;
  let completed = 0;
  const flushCheckpoint = () => {
    fs.mkdirSync(path.dirname(checkpointPath), { recursive: true });
    fs.writeFileSync(checkpointPath, JSON.stringify(uploaded), 'utf8');
  };

  const worker = async () => {
    while (cursor < pending.length) {
      const idx = cursor;
      cursor += 1;
      const blob = pending[idx];
      await runWithRetry(async () => {
        await runWranglerAsync(wranglerBin, [
          'r2',
          'object',
          'put',
          `${bucket}/${blob.sha256}`,
          '--file',
          blob.webpPath,
          '--content-type',
          blob.mimeType || 'image/webp',
          isLocal ? '--local' : '--remote',
        ]);
      }, 4);
      uploaded[blob.sha256] = true;
      completed += 1;
      if (completed % 50 === 0) flushCheckpoint();
      if (completed % 200 === 0 || completed === pending.length) {
        console.error(`[${label}] R2 "${bucket}" uploaded ${completed}/${pending.length}`);
      }
    }
  };

  try {
    await Promise.all(
      Array.from({ length: Math.min(concurrency, pending.length) }, () => worker())
    );
  } finally {
    flushCheckpoint();
  }

  return {
    total: blobs.length,
    skippedExistingOrCheckpoint: blobs.length - pending.length,
    newlyUploaded: completed,
  };
}

async function applyD1Chunks({ wranglerBin, chunks, chunkDir, isLocal, envName, startChunk = 1 }) {
  fs.mkdirSync(chunkDir, { recursive: true });
  const label = isLocal ? 'sync-local' : `sync-${envName}`;
  const startIdx = Math.max(0, startChunk - 1);
  for (let i = startIdx; i < chunks.length; i += 1) {
    const slice = chunks[i];
    const sqlPath = path.join(chunkDir, `sync_chunk_${String(i + 1).padStart(3, '0')}.sql`);
    fs.writeFileSync(sqlPath, `${slice.join('\n')}\n`, 'utf8');

    const d1Args = ['d1', 'execute', 'DB'];
    if (isLocal) {
      d1Args.push('--local');
    } else {
      d1Args.push('--env', envName, '--remote');
    }
    d1Args.push('--yes', '--file', sqlPath);

    await runWithRetry(async () => {
      await runWranglerAsync(wranglerBin, d1Args);
    }, 4);

    if ((i + 1) % 25 === 0 || i + 1 === chunks.length) {
      console.error(`[${label}] D1 applied chunk ${i + 1}/${chunks.length}`);
    }
  }
}

async function bumpKvKeys({ wranglerBin, keys, nowMs, isLocal, envName }) {
  for (const key of keys) {
    const kvArgs = ['kv', 'key', 'put', key, String(nowMs), '--binding', 'KV'];
    if (isLocal) {
      kvArgs.push('--local');
    } else {
      kvArgs.push('--env', envName, '--remote');
    }
    await runWithRetry(async () => {
      await runWranglerAsync(wranglerBin, kvArgs);
    }, 3);
  }
}

async function main() {
  const args = parseArgs(process.argv);
  const isLocal = Boolean(args.local);
  const isRemote = Boolean(args.remote);

  if (isLocal && isRemote) {
    console.error('[ERROR] Cannot specify both --local and --remote.');
    process.exit(1);
  }

  const envName = String(args.env || '').trim();
  if (isRemote && !['preview', 'production'].includes(envName)) {
    console.error('[ERROR] --remote requires --env <preview|production>.');
    process.exit(1);
  }

  const dryRun = Boolean(args['dry-run']) || (!isLocal && !isRemote);
  if (isRemote && !dryRun && !args['confirm-remote']) {
    console.error(
      '[SECURITY GUARD] Refusing to execute against remote Cloudflare without explicit --remote --env <preview|production> --confirm-remote.'
    );
    process.exit(1);
  }

  const effectiveLocal = isLocal || (!isRemote && dryRun);
  const bucket = String(args.bucket || (effectiveLocal ? ENV_BUCKETS.local : ENV_BUCKETS[envName]));

  const planPath = path.resolve(String(args.plan || DEFAULT_PLAN_PATH));
  if (!fs.existsSync(planPath)) {
    throw new Error(`Sync plan JSON not found: ${planPath}`);
  }
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));

  const blobs = plan.uniqueImageBlobs || [];
  const missingOnDisk = blobs.filter((b) => !b.webpPath || !fs.existsSync(b.webpPath));
  if (missingOnDisk.length > 0) {
    throw new Error(`Missing ${missingOnDisk.length} converted WebP file(s) on disk.`);
  }

  const nowMs = Date.now();
  const { groups, stats } = buildStatementGroups({ plan, nowMs });
  const chunks = packStatementGroups(groups, MAX_STATEMENTS_PER_CHUNK);

  const scratchDir = path.dirname(planPath);
  const checkpointPath = effectiveLocal
    ? path.join(scratchDir, 'r2_local_upload_checkpoint.json')
    : path.join(scratchDir, `r2_remote_upload_checkpoint_${envName}_${bucket}.json`);
  const r2MetaPath = path.resolve(String(args['r2-meta'] || DEFAULT_R2_META_DB));

  if (dryRun) {
    const existingCount = effectiveLocal
      ? blobs.filter((b) => getExistingLocalR2Keys(r2MetaPath).has(b.sha256)).length
      : 0;
    const cpCount = fs.existsSync(checkpointPath)
      ? Object.keys(JSON.parse(fs.readFileSync(checkpointPath, 'utf8'))).length
      : 0;
    console.log(
      JSON.stringify(
        {
          dryRun: true,
          mode: effectiveLocal ? 'local-dry-run' : `remote-dry-run:${envName}`,
          planPath,
          r2Bucket: bucket,
          totalBlobsInPlan: blobs.length,
          alreadyPresentOrCheckpointed: effectiveLocal ? existingCount : cpCount,
          pendingR2Uploads: blobs.length - (effectiveLocal ? existingCount : cpCount),
          d1ChunksCount: chunks.length,
          maxStatementsPerChunk: MAX_STATEMENTS_PER_CHUNK,
          kvKeysToBump: plan.kvCacheGenerationKeys || [],
          stats,
        },
        null,
        2
      )
    );
    return;
  }

  const wranglerBin = resolveWranglerBin();
  const chunkDir = path.join(os.tmpdir(), `adv-official-sync-sql-${effectiveLocal ? 'local' : envName}`);
  const concurrency = effectiveLocal
    ? Math.min(Math.max(Number.parseInt(String(args['r2-concurrency'] || '4'), 10) || 4, 1), 8)
    : Math.min(Math.max(Number.parseInt(String(args['r2-concurrency'] || '12'), 10) || 12, 1), 16);
  const startChunk = Math.max(1, Number.parseInt(String(args['d1-start-chunk'] || '1'), 10) || 1);

  const r2Result = args['skip-r2']
    ? { skipped: true }
    : await uploadMissingBlobsToR2({
        wranglerBin,
        bucket,
        blobs,
        isLocal: effectiveLocal,
        r2MetaPath,
        checkpointPath,
        concurrency,
      });

  if (!args['skip-d1']) {
    await applyD1Chunks({
      wranglerBin,
      chunks,
      chunkDir,
      isLocal: effectiveLocal,
      envName,
      startChunk,
    });
  }

  if (!args['skip-kv']) {
    await bumpKvKeys({
      wranglerBin,
      keys: plan.kvCacheGenerationKeys || [],
      nowMs,
      isLocal: effectiveLocal,
      envName,
    });
  }

  console.log(
    JSON.stringify(
      {
        dryRun: false,
        mode: effectiveLocal ? 'local' : `remote:${envName}`,
        r2Bucket: bucket,
        r2Result,
        d1ChunksApplied: args['skip-d1'] ? 0 : chunks.length - (startChunk - 1),
        kvKeysBumped: args['skip-kv'] ? 0 : (plan.kvCacheGenerationKeys || []).length,
        stats,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error('[apply-adv-official-sync] failed:', err);
  process.exit(1);
});
