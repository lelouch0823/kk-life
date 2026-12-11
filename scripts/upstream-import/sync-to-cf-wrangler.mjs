#!/usr/bin/env node
/**
 * Stage 3B (Cloudflare Wrangler 直连版):
 * 将清洗归并后的商品目录与压缩 WebP 图片通过已登录的 Wrangler CLI 直接同步到远端 Cloudflare R2 + D1。
 *
 * 安全红线：
 * - 必须显式传入 --env <preview|production> 与 --confirm-remote
 * - 所有 ID 基于内容哈希 / SPU 确定性生成，支持断点续传与幂等重跑
 * - SQL 分块不包含显式 BEGIN/COMMIT（适配 Cloudflare D1 远端 --file 执行契约）
 *
 * 用法：
 *   node scripts/upstream-import/sync-to-cf-wrangler.mjs \
 *     --env preview \
 *     --bucket kk-life-storage-test \
 *     --catalog ".upstream-import-out/merged-catalog.json" \
 *     --images-manifest ".upstream-import-out/compressed-images/image-manifest.json" \
 *     --confirm-remote \
 *     [--r2-concurrency 14] [--skip-r2] [--skip-d1] [--dry-run]
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeLookupToken } from '../../shared/utils/upstream-code-normalizer.js';

const ENV_DEFAULT_BUCKETS = {
  preview: 'kk-life-storage-test',
  production: 'kk-life-storage',
};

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

function sqlVal(v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') {
    return Number.isFinite(v) ? String(v) : 'NULL';
  }
  if (typeof v === 'boolean') return v ? '1' : '0';
  return `'${String(v).replace(/'/g, "''")}'`;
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
        reject(new Error(`wrangler ${args.slice(0, 4).join(' ')} exited ${code}: ${(stderr || stdout).slice(-500)}`));
      }
    });
  });
}

async function runWithRetry(fn, retries = 3) {
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, attempt * 1500));
      }
    }
  }
  throw lastErr;
}

async function uploadImagesToR2({ wranglerBin, bucket, uniqueEntries, checkpointPath, concurrency }) {
  const uploaded = fs.existsSync(checkpointPath)
    ? JSON.parse(fs.readFileSync(checkpointPath, 'utf8'))
    : {};

  const pending = uniqueEntries.filter((entry) => !uploaded[entry.sha256]);
  if (pending.length === 0) {
    console.error(`[sync-cf] R2 bucket "${bucket}": all ${uniqueEntries.length} images already uploaded.`);
    return { total: uniqueEntries.length, newlyUploaded: 0 };
  }

  let cursor = 0;
  let completed = 0;
  const flushCheckpoint = () => {
    fs.writeFileSync(checkpointPath, JSON.stringify(uploaded), 'utf8');
  };

  const worker = async () => {
    while (cursor < pending.length) {
      const idx = cursor;
      cursor += 1;
      const entry = pending[idx];
      await runWithRetry(async () => {
        await runWranglerAsync(wranglerBin, [
          'r2',
          'object',
          'put',
          `${bucket}/${entry.sha256}`,
          '--file',
          entry.compressedPath,
          '--content-type',
          entry.mimeType || 'image/webp',
          '--remote',
        ]);
      }, 3);
      uploaded[entry.sha256] = true;
      completed += 1;
      if (completed % 50 === 0) {
        flushCheckpoint();
      }
      if (completed % 200 === 0 || completed === pending.length) {
        console.error(
          `[sync-cf] R2 "${bucket}" progress: ${completed}/${pending.length} (total tracked: ${Object.keys(uploaded).length}/${uniqueEntries.length})`
        );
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

  return { total: uniqueEntries.length, newlyUploaded: completed };
}

export function buildD1SqlStatements({ items, manifest, uniqueEntries, nowMs }) {
  const statements = [];

  // 0. 确保商品图片系统目录存在
  statements.push(
    `INSERT OR IGNORE INTO folders (id, parent_id, name, created_at, updated_at, is_deleted) VALUES ('sys_root', NULL, '_System', ${nowMs}, ${nowMs}, 0);`
  );
  statements.push(
    `INSERT OR IGNORE INTO folders (id, parent_id, name, created_at, updated_at, is_deleted) VALUES ('sys_products', 'sys_root', 'Products', ${nowMs}, ${nowMs}, 0);`
  );

  // 1. 写入 blobs 与 files（CAS 去重：每个唯一 sha256 对应 1 条 blob + 1 条 file）
  const fileIdByHash = new Map();
  for (const entry of uniqueEntries) {
    const fileId = deterministicUuid(`file:${entry.sha256}`);
    fileIdByHash.set(entry.sha256, fileId);

    statements.push(
      `INSERT INTO blobs (content_hash, size, mime_type, ref_count, created_at) VALUES (${sqlVal(entry.sha256)}, ${sqlVal(Number(entry.size) || 0)}, ${sqlVal(entry.mimeType || 'image/webp')}, 1, ${nowMs}) ON CONFLICT(content_hash) DO NOTHING;`
    );
    statements.push(
      `INSERT INTO files (id, folder_id, name, original_name, size, mime_type, storage_key, created_at, is_public, created_by, updated_at, content_hash, original_hash, status, is_deleted) VALUES (${sqlVal(fileId)}, 'sys_products', ${sqlVal(entry.fileName)}, ${sqlVal(entry.fileName)}, ${sqlVal(Number(entry.size) || 0)}, ${sqlVal(entry.mimeType || 'image/webp')}, ${sqlVal(entry.sha256)}, ${nowMs}, 0, 'admin', ${nowMs}, ${sqlVal(entry.sha256)}, ${sqlVal(entry.sha256)}, 'normal', 0) ON CONFLICT(id) DO UPDATE SET name = excluded.name, size = excluded.size, mime_type = excluded.mime_type, updated_at = excluded.updated_at, is_deleted = 0;`
    );
  }

  // 2. 写入 products / product_variants / variant_images / variant_upstream_codes / inventory_balances / product_projection
  let variantImagesCount = 0;
  let upstreamCodesCount = 0;

  for (const product of items) {
    const spu = String(product.spu || '').trim();
    if (!spu) continue;

    const productId = deterministicUuid(`product:${spu}`);
    const variantId = deterministicUuid(`variant:${spu}`);
    const productCode = `P${productId.replace(/-/g, '').slice(0, 12).toUpperCase()}`;
    const variantCode = `V${variantId.replace(/-/g, '').slice(0, 12).toUpperCase()}`;

    const fileIds = [];
    const seenIds = new Set();
    for (const img of product.matchedImages || []) {
      const mEntry = manifest[img.relPath];
      const fileId = mEntry?.sha256 ? fileIdByHash.get(mEntry.sha256) : null;
      if (!fileId || seenIds.has(fileId)) continue;
      seenIds.add(fileId);
      fileIds.push(fileId);
    }

    const price = Number(product.price) || 0;
    const costPrice = Number(product.cost_price) || 0;
    const primarySupplierSku = product.upstream_codes?.[0]?.supplier_code || null;

    statements.push(
      `INSERT INTO products (id, name, spu, product_code, slug, category, brand, series, description, images, specifications, options, created_at, updated_at, currency) VALUES (${sqlVal(productId)}, ${sqlVal(product.name)}, ${sqlVal(spu)}, ${sqlVal(productCode)}, NULL, ${sqlVal(product.category || '生活方式')}, ${sqlVal(product.brand || 'ASTIER DE VILLATTE')}, ${sqlVal(product.series || null)}, '', ${sqlVal(JSON.stringify(fileIds))}, '{}', '[]', ${nowMs}, ${nowMs}, 'CNY') ON CONFLICT(spu) DO UPDATE SET name = excluded.name, category = excluded.category, brand = excluded.brand, series = excluded.series, images = excluded.images, updated_at = excluded.updated_at;`
    );

    statements.push(
      `INSERT INTO product_variants (id, product_id, sku, price, cost_price, stock_quantity, options_values, image_id, status, created_at, updated_at, variant_code, alert_threshold, moq, pack_size, order_step, suggested_purchase_price, barcode, supplier_sku, variant_signature) VALUES (${sqlVal(variantId)}, (SELECT id FROM products WHERE spu = ${sqlVal(spu)}), ${sqlVal(spu)}, ${sqlVal(price)}, ${sqlVal(costPrice)}, 0, '{}', ${sqlVal(fileIds[0] || null)}, 'active', ${nowMs}, ${nowMs}, ${sqlVal(variantCode)}, 5, 1, 1, 1, 0, NULL, ${sqlVal(primarySupplierSku)}, '{}') ON CONFLICT(sku) DO UPDATE SET price = excluded.price, cost_price = excluded.cost_price, image_id = excluded.image_id, supplier_sku = excluded.supplier_sku, status = 'active', updated_at = excluded.updated_at;`
    );

    statements.push(
      `INSERT OR IGNORE INTO inventory_balances (variant_id, on_hand, reserved, available, updated_at) VALUES ((SELECT id FROM product_variants WHERE sku = ${sqlVal(spu)}), 0, 0, 0, ${nowMs});`
    );

    for (let idx = 0; idx < fileIds.length; idx += 1) {
      const fId = fileIds[idx];
      const vImgId = deterministicUuid(`vimg:${spu}:${fId}`);
      variantImagesCount += 1;
      statements.push(
        `INSERT INTO variant_images (id, variant_id, image_id, sort_order, is_primary, created_at, updated_at) VALUES (${sqlVal(vImgId)}, (SELECT id FROM product_variants WHERE sku = ${sqlVal(spu)}), ${sqlVal(fId)}, ${idx}, ${idx === 0 ? 1 : 0}, ${nowMs}, ${nowMs}) ON CONFLICT(variant_id, image_id) DO UPDATE SET sort_order = excluded.sort_order, is_primary = excluded.is_primary, updated_at = excluded.updated_at;`
      );
    }

    const upstreamList = Array.isArray(product.upstream_codes) ? product.upstream_codes : [];
    for (let idx = 0; idx < upstreamList.length; idx += 1) {
      const code = upstreamList[idx];
      const sysCode = String(code?.system_code || '').trim();
      if (!sysCode) continue;
      const supCode = code?.supplier_code ? String(code.supplier_code).trim() : null;
      const sysNorm = normalizeLookupToken(sysCode);
      const supNorm = supCode ? normalizeLookupToken(supCode) || null : null;
      const vucId = `vuc_${deterministicUuid(`vuc:${spu}:${sysCode}`)}`;
      upstreamCodesCount += 1;

      statements.push(
        `INSERT INTO variant_upstream_codes (id, product_id, variant_id, system_code, supplier_code, system_code_norm, supplier_code_norm, supplier_name, year, currency, purchase_price, standard_price, is_primary, sort_order, status, remark, created_at, updated_at) VALUES (${sqlVal(vucId)}, (SELECT id FROM products WHERE spu = ${sqlVal(spu)}), (SELECT id FROM product_variants WHERE sku = ${sqlVal(spu)}), ${sqlVal(sysCode)}, ${sqlVal(supCode)}, ${sqlVal(sysNorm)}, ${sqlVal(supNorm)}, ${sqlVal(code?.supplier_name || null)}, ${sqlVal(code?.year || null)}, ${sqlVal(code?.currency || 'CNY')}, ${sqlVal(code?.purchase_price ?? null)}, ${sqlVal(code?.standard_price ?? null)}, ${code?.is_primary ? 1 : 0}, ${Number.isFinite(Number(code?.sort_order)) ? Number(code.sort_order) : idx}, ${sqlVal(code?.status === 'archived' ? 'archived' : 'active')}, ${sqlVal(code?.remark || null)}, ${nowMs}, ${nowMs}) ON CONFLICT(id) DO UPDATE SET supplier_code = excluded.supplier_code, supplier_code_norm = excluded.supplier_code_norm, supplier_name = excluded.supplier_name, year = excluded.year, currency = excluded.currency, purchase_price = excluded.purchase_price, standard_price = excluded.standard_price, is_primary = excluded.is_primary, sort_order = excluded.sort_order, status = excluded.status, updated_at = excluded.updated_at;`
      );
    }

    statements.push(
      `INSERT INTO product_projection (product_id, min_price, min_cost_price, total_stock, total_available, min_alert_threshold, active_variant_count, updated_at) VALUES ((SELECT id FROM products WHERE spu = ${sqlVal(spu)}), ${sqlVal(price)}, ${sqlVal(costPrice)}, 0, 0, 5, 1, ${nowMs}) ON CONFLICT(product_id) DO UPDATE SET min_price = excluded.min_price, min_cost_price = excluded.min_cost_price, active_variant_count = excluded.active_variant_count, updated_at = excluded.updated_at;`
    );
  }

  // 3. 统一重建 FTS5 索引确保全文搜索完全一致
  statements.push(`INSERT INTO products_fts(products_fts) VALUES('rebuild');`);
  statements.push(`INSERT INTO files_fts(files_fts) VALUES('rebuild');`);

  return { statements, variantImagesCount, upstreamCodesCount };
}

async function executeD1Chunks({ wranglerBin, envName, statements, chunkDir, chunkSize }) {
  fs.mkdirSync(chunkDir, { recursive: true });
  const totalChunks = Math.ceil(statements.length / chunkSize);

  for (let i = 0; i < totalChunks; i += 1) {
    const slice = statements.slice(i * chunkSize, (i + 1) * chunkSize);
    const sqlPath = path.join(chunkDir, `chunk_${String(i + 1).padStart(3, '0')}.sql`);
    fs.writeFileSync(sqlPath, `${slice.join('\n')}\n`, 'utf8');

    await runWithRetry(async () => {
      await runWranglerAsync(wranglerBin, [
        'd1',
        'execute',
        'DB',
        '--env',
        envName,
        '--remote',
        '--yes',
        '--file',
        sqlPath,
      ]);
    }, 3);

    console.error(`[sync-cf] D1 "--env ${envName}" chunk ${i + 1}/${totalChunks} applied (${slice.length} stmts)`);
  }
}

async function main() {
  const args = parseArgs(process.argv);
  const envName = String(args.env || '').trim();
  const dryRun = Boolean(args['dry-run']);

  if (!envName || !ENV_DEFAULT_BUCKETS[envName]) {
    console.error('Missing or invalid --env (must be "preview" or "production").');
    process.exit(1);
  }

  if (!args['confirm-remote'] && !dryRun) {
    console.error(
      `[SECURITY GUARD] Refusing to write to remote Cloudflare env "${envName}" without --confirm-remote.`
    );
    process.exit(1);
  }

  const bucket = String(args.bucket || ENV_DEFAULT_BUCKETS[envName]).trim();
  const catalogPath = path.resolve(args.catalog || '.upstream-import-out/merged-catalog.json');
  const manifestPath = path.resolve(
    args['images-manifest'] || '.upstream-import-out/compressed-images/image-manifest.json'
  );
  const r2Concurrency = Math.min(
    Math.max(Number.parseInt(String(args['r2-concurrency'] || '14'), 10) || 14, 1),
    24
  );
  const sqlChunkSize = Math.min(
    Math.max(Number.parseInt(String(args['sql-chunk-size'] || '400'), 10) || 400, 50),
    1000
  );

  const catalogData = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
  const manifestData = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const items = catalogData.items || [];
  const manifest = manifestData.entries || {};

  const uniqueEntriesByHash = new Map();
  for (const product of items) {
    for (const img of product.matchedImages || []) {
      const mEntry = manifest[img.relPath];
      if (mEntry?.sha256 && !uniqueEntriesByHash.has(mEntry.sha256)) {
        uniqueEntriesByHash.set(mEntry.sha256, mEntry);
      }
    }
  }
  const uniqueEntries = [...uniqueEntriesByHash.values()];

  const nowMs = Date.now();
  const { statements, variantImagesCount, upstreamCodesCount } = buildD1SqlStatements({
    items,
    manifest,
    uniqueEntries,
    nowMs,
  });

  if (dryRun) {
    console.log(
      JSON.stringify(
        {
          dryRun: true,
          env: envName,
          bucket,
          products: items.length,
          uniqueWebpImages: uniqueEntries.length,
          variantImages: variantImagesCount,
          upstreamCodes: upstreamCodesCount,
          sqlStatements: statements.length,
          sqlChunks: Math.ceil(statements.length / sqlChunkSize),
        },
        null,
        2
      )
    );
    return;
  }

  const wranglerBin = path.resolve('node_modules/.bin/wrangler');
  const outRoot = path.dirname(catalogPath);

  let r2Result = { skipped: true };
  if (!args['skip-r2']) {
    const checkpointPath = path.join(outRoot, `r2-uploaded-${bucket}.json`);
    r2Result = await uploadImagesToR2({
      wranglerBin,
      bucket,
      uniqueEntries,
      checkpointPath,
      concurrency: r2Concurrency,
    });
  }

  let d1Result = { skipped: true };
  if (!args['skip-d1']) {
    const chunkDir = path.join(outRoot, `d1-sql-${envName}`);
    await executeD1Chunks({
      wranglerBin,
      envName,
      statements,
      chunkDir,
      chunkSize: sqlChunkSize,
    });
    d1Result = {
      statementsApplied: statements.length,
      chunks: Math.ceil(statements.length / sqlChunkSize),
    };
  }

  console.log(
    JSON.stringify(
      {
        success: true,
        env: envName,
        bucket,
        products: items.length,
        uniqueWebpImages: uniqueEntries.length,
        variantImages: variantImagesCount,
        upstreamCodes: upstreamCodesCount,
        r2: r2Result,
        d1: d1Result,
      },
      null,
      2
    )
  );
}

// 仅在直接执行时运行 main()，供 bootstrap-production-catalog.mjs 复用 buildD1SqlStatements
const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname;
if (isDirectExecution) {
  main().catch((err) => {
    console.error('[sync-cf] failed:', err);
    process.exit(1);
  });
}
