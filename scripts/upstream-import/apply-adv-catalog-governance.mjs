#!/usr/bin/env node
/**
 * Astier de Villatte 商品目录一体化数据治理与新品补齐幂等执行脚本
 *
 * 核心能力：
 * 1. 幂等写入 7 大类 -> 34 细类权威二级分类树（本地模式额外保留开发演示种子分类）；
 * 2. 原位归并 2 款渠道/尾缀分裂重复商品（TSSSRN160-、PLTSCA2D-DL），归档 3 款无原厂码旧残留；
 * 3. 更新存量商品二级细类、product_categories（含 46 款真金缮孤品双挂）、官方规格 specifications、
 *    双语 description、起订量 moq/order_step/pack_size；严格保护 1,684 款已译好中文名原字不动，
 *    仅重译 164 款极简占位/外文残留名，支持 --skip-bucket-b 控制 46 款末尾编码尾巴清洗，
 *    且严守 23 款价差原价不动及 B1 库存（inventory_balances.on_hand/reserved、stock_quantity）零触碰红线；
 * 4. 补齐导入官方 Excel 独有的 235 款新品，将本机三大图片库与 Excel 内嵌兜底图按 SHA-256 CAS 写入
 *    R2 + blobs + files（同步纠偏 16 款前导零错绑图并按活跃 files 精确对账 blobs.ref_count）；
 * 5. 重建 products_fts / files_fts 全文索引并刷新 4 个 cache:gen:* KV 代际缓存键。
 *
 * 安全红线：
 * - 默认仅执行 --dry-run（零写入）；
 * - 本地执行：node scripts/upstream-import/apply-adv-catalog-governance.mjs --local
 * - 远端执行：必须显式同时传入 --remote --env <preview|production> --confirm-remote，否则一律拒绝。
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeLookupToken } from '../../shared/utils/upstream-code-normalizer.js';

const DEFAULT_PLAN_PATH =
  '/Users/bjw/.gemini/antigravity/brain/f0665991-9e47-4928-b39f-ad90d065abf6/scratch/catalog_governance_final.json';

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

/**
 * 将原子语句组打包为 <= maxStatements 的 SQL 分块，确保同一商品的 DELETE + INSERT 不跨块劈裂，
 * 且不包含显式 BEGIN/COMMIT 以满足 Cloudflare D1 --file 执行契约。
 */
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

function buildGovernanceStatementGroups({ plan, isLocal, skipBucketB, nowMs }) {
  const groups = [];
  const stats = {
    categoriesUpserted: 0,
    imageBlobsUpserted: 0,
    duplicateMerges: 0,
    legacyArchives: 0,
    existingBucketAKeptNameUnchanged: 0,
    existingBucketBTailCleaned: 0,
    existingBucketBSkipped: 0,
    existingBucketCRetranslated: 0,
    existingImageOverrides: 0,
    newProducts235Inserted: 0,
    totalStatements: 0,
  };

  // 1. 系统图片目录保障
  groups.push([
    `INSERT OR IGNORE INTO folders (id, parent_id, name, created_at, updated_at, is_deleted) VALUES ('sys_root', NULL, '_System', ${nowMs}, ${nowMs}, 0);`,
    `INSERT OR IGNORE INTO folders (id, parent_id, name, created_at, updated_at, is_deleted) VALUES ('sys_products', 'sys_root', 'Products', ${nowMs}, ${nowMs}, 0);`,
  ]);

  // 2. 权威二级分类树（41 个正式节点；本地模式附加 2 个开发演示种子节点）
  const categoriesToApply = [
    ...(plan.formalCategories || []),
    ...(isLocal ? plan.localDevCategories || [] : []),
  ];
  for (const cat of categoriesToApply) {
    stats.categoriesUpserted += 1;
    groups.push([
      `INSERT INTO categories (id, name, parent_id, sort_order, created_at) VALUES (${sqlVal(cat.id)}, ${sqlVal(cat.name)}, ${sqlVal(cat.parent_id)}, ${sqlVal(cat.sort_order)}, ${nowMs}) ON CONFLICT(id) DO UPDATE SET name = excluded.name, parent_id = excluded.parent_id, sort_order = excluded.sort_order;`,
    ]);
  }

  // 3. 新增与纠偏商品图片 CAS 元数据（blobs + files）
  for (const blob of plan.uniqueImageBlobs || []) {
    if (!blob?.sha256 || !blob?.fileId) continue;
    stats.imageBlobsUpserted += 1;
    groups.push([
      `INSERT INTO blobs (content_hash, size, mime_type, ref_count, created_at) VALUES (${sqlVal(blob.sha256)}, ${sqlVal(Number(blob.size) || 0)}, ${sqlVal(blob.mimeType || 'image/webp')}, 1, ${nowMs}) ON CONFLICT(content_hash) DO UPDATE SET size = excluded.size, mime_type = excluded.mime_type;`,
      `INSERT INTO files (id, folder_id, name, original_name, size, mime_type, storage_key, created_at, is_public, created_by, updated_at, content_hash, original_hash, status, is_deleted, deleted_at) VALUES (${sqlVal(blob.fileId)}, 'sys_products', ${sqlVal(blob.fileName)}, ${sqlVal(blob.fileName)}, ${sqlVal(Number(blob.size) || 0)}, ${sqlVal(blob.mimeType || 'image/webp')}, ${sqlVal(blob.sha256)}, ${nowMs}, 0, 'admin', ${nowMs}, ${sqlVal(blob.sha256)}, ${sqlVal(blob.sha256)}, 'normal', 0, NULL) ON CONFLICT(id) DO UPDATE SET name = excluded.name, original_name = excluded.original_name, size = excluded.size, mime_type = excluded.mime_type, updated_at = excluded.updated_at, is_deleted = 0, deleted_at = NULL;`,
    ]);
  }

  // 4. 原位合并 2 款分裂重复商品（TSSSRN160- -> TSSSRN160、PLTSCA2D-DL -> PLTSCA2D）
  for (const merge of plan.duplicateMerges || []) {
    const dupSpu = String(merge?.duplicateSpu || '').trim();
    const targetSpu = String(merge?.targetSpu || '').trim();
    if (!dupSpu || !targetSpu) continue;
    stats.duplicateMerges += 1;
    groups.push([
      `UPDATE variant_upstream_codes SET product_id = (SELECT id FROM products WHERE spu = ${sqlVal(targetSpu)}), variant_id = (SELECT id FROM product_variants WHERE sku = ${sqlVal(targetSpu)}), is_primary = 0, sort_order = sort_order + 10, updated_at = ${nowMs} WHERE product_id IN (SELECT id FROM products WHERE spu = ${sqlVal(dupSpu)}) AND EXISTS (SELECT 1 FROM products WHERE spu = ${sqlVal(targetSpu)}) AND EXISTS (SELECT 1 FROM product_variants WHERE sku = ${sqlVal(targetSpu)});`,
      `UPDATE product_variants SET status = 'archived', updated_at = ${nowMs} WHERE sku = ${sqlVal(dupSpu)} OR product_id IN (SELECT id FROM products WHERE spu = ${sqlVal(dupSpu)});`,
      `UPDATE product_projection SET active_variant_count = 0, updated_at = ${nowMs} WHERE product_id IN (SELECT id FROM products WHERE spu = ${sqlVal(dupSpu)});`,
      `DELETE FROM product_categories WHERE product_id IN (SELECT id FROM products WHERE spu = ${sqlVal(dupSpu)});`,
    ]);
  }

  // 5. 归档无原厂编码旧残留记录（AST20000188 / AST20000199 / LS23113，若库内存在则安全归档）
  for (const legacySpu of plan.legacyPreviewArchives || []) {
    const spu = String(legacySpu || '').trim();
    if (!spu) continue;
    stats.legacyArchives += 1;
    groups.push([
      `UPDATE product_variants SET status = 'archived', updated_at = ${nowMs} WHERE sku = ${sqlVal(spu)} OR product_id IN (SELECT id FROM products WHERE spu = ${sqlVal(spu)});`,
      `UPDATE product_projection SET active_variant_count = 0, updated_at = ${nowMs} WHERE product_id IN (SELECT id FROM products WHERE spu = ${sqlVal(spu)});`,
      `DELETE FROM product_categories WHERE product_id IN (SELECT id FROM products WHERE spu = ${sqlVal(spu)});`,
    ]);
  }

  // 6. 存量商品分类、补译与规格入库（严守 Bucket A 原名不触碰、23 款价差原价不触碰、库存 on_hand/stock_quantity 零触碰）
  for (const item of plan.existingProducts || []) {
    if (!isLocal && item.isLocalDevSeed) continue;
    const spu = String(item.spu || '').trim();
    if (!spu) continue;

    const stmts = [];
    const setCols = [
      `category = ${sqlVal(item.minorCategoryName)}`,
      `updated_at = ${nowMs}`,
    ];

    if (item.normalizedSeries) {
      setCols.push(`series = ${sqlVal(item.normalizedSeries)}`);
    }
    if (item.specifications && Object.keys(item.specifications).length > 0) {
      setCols.push(`specifications = ${sqlVal(JSON.stringify(item.specifications))}`);
    }
    if (item.description !== null && item.description !== undefined) {
      setCols.push(`description = ${sqlVal(item.description)}`);
    }

    // 命名更新策略：A 档在 SQL 层直接省略 name 赋值，物理杜绝任何改名可能
    if (item.namingBucket === 'A_already_translated_keep_as_is') {
      if (!item.isLocalDevSeed) stats.existingBucketAKeptNameUnchanged += 1;
    } else if (item.namingBucket === 'B_keep_translation_strip_code_tail_optional') {
      if (skipBucketB) {
        stats.existingBucketBSkipped += 1;
      } else {
        setCols.push(`name = ${sqlVal(item.proposedName)}`);
        stats.existingBucketBTailCleaned += 1;
      }
    } else if (String(item.namingBucket || '').startsWith('C')) {
      setCols.push(`name = ${sqlVal(item.proposedName)}`);
      stats.existingBucketCRetranslated += 1;
    }

    if (Array.isArray(item.imageOverrideFileIds)) {
      stats.existingImageOverrides += 1;
      setCols.push(`images = ${sqlVal(JSON.stringify(item.imageOverrideFileIds))}`);
    }

    stmts.push(`UPDATE products SET ${setCols.join(', ')} WHERE spu = ${sqlVal(spu)};`);

    // 同步 product_categories 多对多关联（支持金缮孤品与凯撒笔盘双挂）
    stmts.push(
      `DELETE FROM product_categories WHERE product_id IN (SELECT id FROM products WHERE spu = ${sqlVal(spu)});`
    );
    for (const catId of item.categoryIds || []) {
      stmts.push(
        `INSERT OR IGNORE INTO product_categories (product_id, category_id) SELECT id, ${sqlVal(catId)} FROM products WHERE spu = ${sqlVal(spu)};`
      );
    }

    // 更新变体批发订货起订量与箱规（绝不修改 price / cost_price / stock_quantity）
    const variantSetCols = [];
    if (Number.isInteger(item.moq) && item.moq > 0) {
      variantSetCols.push(`moq = ${item.moq}`);
    }
    if (Number.isInteger(item.multiples) && item.multiples > 0) {
      variantSetCols.push(`order_step = ${item.multiples}`, `pack_size = ${item.multiples}`);
    }
    if (Array.isArray(item.imageOverrideFileIds)) {
      variantSetCols.push(`image_id = ${sqlVal(item.imageOverrideFileIds[0] || null)}`);
    }
    if (variantSetCols.length > 0) {
      variantSetCols.push(`updated_at = ${nowMs}`);
      stmts.push(
        `UPDATE product_variants SET ${variantSetCols.join(', ')} WHERE sku = ${sqlVal(spu)};`
      );
    }

    // 若属于 16 款前导零错绑纠偏或 4 款缺图补救，先删旧关联防 idx_variant_images_single_primary 冲突再重绑
    if (Array.isArray(item.imageOverrideFileIds)) {
      stmts.push(
        `DELETE FROM variant_images WHERE variant_id IN (SELECT id FROM product_variants WHERE sku = ${sqlVal(spu)});`
      );
      for (let idx = 0; idx < item.imageOverrideFileIds.length; idx += 1) {
        const fid = item.imageOverrideFileIds[idx];
        const vImgId = deterministicUuid(`vimg:${spu}:${fid}`);
        stmts.push(
          `INSERT INTO variant_images (id, variant_id, image_id, sort_order, is_primary, created_at, updated_at) SELECT ${sqlVal(vImgId)}, pv.id, ${sqlVal(fid)}, ${idx}, ${idx === 0 ? 1 : 0}, ${nowMs}, ${nowMs} FROM product_variants pv WHERE pv.sku = ${sqlVal(spu)} ON CONFLICT(variant_id, image_id) DO UPDATE SET sort_order = excluded.sort_order, is_primary = excluded.is_primary, updated_at = excluded.updated_at;`
        );
      }
    }

    groups.push(stmts);
  }

  // 7. 补齐导入官方 Excel 独有的 235 款新品
  for (const item of plan.newProducts235 || []) {
    const spu = String(item.spu || '').trim();
    if (!spu) continue;
    stats.newProducts235Inserted += 1;

    const productId = deterministicUuid(`product:${spu}`);
    const variantId = deterministicUuid(`variant:${spu}`);
    const productCode = `P${productId.replace(/-/g, '').slice(0, 12).toUpperCase()}`;
    const variantCode = `V${variantId.replace(/-/g, '').slice(0, 12).toUpperCase()}`;
    const fileIds = Array.isArray(item.fileIds) ? item.fileIds : [];
    const price = Number(item.price) || 0;
    const moq = Number.isInteger(item.moq) && item.moq > 0 ? item.moq : 1;
    const multiples = Number.isInteger(item.multiples) && item.multiples > 0 ? item.multiples : 1;
    const spuNorm = normalizeLookupToken(spu);
    const vucId = `vuc_${deterministicUuid(`vuc:${spu}:${spu}`)}`;

    const stmts = [
      `INSERT INTO products (id, name, spu, product_code, slug, category, brand, series, description, images, specifications, options, created_at, updated_at, currency) VALUES (${sqlVal(productId)}, ${sqlVal(item.name)}, ${sqlVal(spu)}, ${sqlVal(productCode)}, NULL, ${sqlVal(item.minorCategoryName)}, ${sqlVal(item.brand || 'ASTIER DE VILLATTE')}, ${sqlVal(item.series || null)}, ${sqlVal(item.description || '')}, ${sqlVal(JSON.stringify(fileIds))}, ${sqlVal(JSON.stringify(item.specifications || {}))}, '[]', ${nowMs}, ${nowMs}, 'CNY') ON CONFLICT(spu) DO UPDATE SET name = excluded.name, category = excluded.category, brand = excluded.brand, series = excluded.series, description = excluded.description, images = excluded.images, specifications = excluded.specifications, updated_at = excluded.updated_at;`,
      `INSERT INTO product_variants (id, product_id, sku, price, cost_price, stock_quantity, options_values, image_id, status, created_at, updated_at, variant_code, alert_threshold, moq, pack_size, order_step, suggested_purchase_price, barcode, supplier_sku, variant_signature) VALUES (${sqlVal(variantId)}, (SELECT id FROM products WHERE spu = ${sqlVal(spu)}), ${sqlVal(spu)}, ${sqlVal(price)}, 0, 0, '{}', ${sqlVal(fileIds[0] || null)}, 'active', ${nowMs}, ${nowMs}, ${sqlVal(variantCode)}, 5, ${moq}, ${multiples}, ${multiples}, 0, NULL, ${sqlVal(spu)}, '{}') ON CONFLICT(sku) DO UPDATE SET price = excluded.price, image_id = excluded.image_id, moq = excluded.moq, pack_size = excluded.pack_size, order_step = excluded.order_step, supplier_sku = excluded.supplier_sku, status = 'active', updated_at = excluded.updated_at;`,
      `INSERT OR IGNORE INTO inventory_balances (variant_id, on_hand, reserved, available, updated_at) SELECT id, 0, 0, 0, ${nowMs} FROM product_variants WHERE sku = ${sqlVal(spu)};`,
      `DELETE FROM product_categories WHERE product_id IN (SELECT id FROM products WHERE spu = ${sqlVal(spu)});`,
    ];

    for (const catId of item.categoryIds || []) {
      stmts.push(
        `INSERT OR IGNORE INTO product_categories (product_id, category_id) SELECT id, ${sqlVal(catId)} FROM products WHERE spu = ${sqlVal(spu)};`
      );
    }

    stmts.push(
      `DELETE FROM variant_images WHERE variant_id IN (SELECT id FROM product_variants WHERE sku = ${sqlVal(spu)});`
    );
    for (let idx = 0; idx < fileIds.length; idx += 1) {
      const fid = fileIds[idx];
      const vImgId = deterministicUuid(`vimg:${spu}:${fid}`);
      stmts.push(
        `INSERT INTO variant_images (id, variant_id, image_id, sort_order, is_primary, created_at, updated_at) SELECT ${sqlVal(vImgId)}, pv.id, ${sqlVal(fid)}, ${idx}, ${idx === 0 ? 1 : 0}, ${nowMs}, ${nowMs} FROM product_variants pv WHERE pv.sku = ${sqlVal(spu)} ON CONFLICT(variant_id, image_id) DO UPDATE SET sort_order = excluded.sort_order, is_primary = excluded.is_primary, updated_at = excluded.updated_at;`
      );
    }

    stmts.push(
      `INSERT INTO variant_upstream_codes (id, product_id, variant_id, system_code, supplier_code, system_code_norm, supplier_code_norm, supplier_name, year, currency, purchase_price, standard_price, is_primary, sort_order, status, remark, created_at, updated_at) SELECT ${sqlVal(vucId)}, p.id, pv.id, ${sqlVal(spu)}, ${sqlVal(spu)}, ${sqlVal(spuNorm)}, ${sqlVal(spuNorm)}, 'ASTIER DE VILLATTE', '2026', 'CNY', NULL, ${sqlVal(price > 0 ? price : null)}, 1, 0, 'active', 'Official Sept 09 Catalog', ${nowMs}, ${nowMs} FROM products p JOIN product_variants pv ON pv.product_id = p.id AND pv.sku = ${sqlVal(spu)} WHERE p.spu = ${sqlVal(spu)} AND NOT EXISTS (SELECT 1 FROM variant_upstream_codes existing WHERE existing.system_code = ${sqlVal(spu)} AND existing.status = 'active' AND existing.id != ${sqlVal(vucId)}) ON CONFLICT(id) DO UPDATE SET standard_price = excluded.standard_price, status = 'active', updated_at = excluded.updated_at;`
    );

    stmts.push(
      `INSERT INTO product_projection (product_id, min_price, min_cost_price, total_stock, total_available, min_alert_threshold, active_variant_count, updated_at) SELECT id, ${sqlVal(price)}, 0, 0, 0, 5, 1, ${nowMs} FROM products WHERE spu = ${sqlVal(spu)} ON CONFLICT(product_id) DO UPDATE SET min_price = excluded.min_price, active_variant_count = 1, updated_at = excluded.updated_at;`
    );

    groups.push(stmts);
  }

  // 8. 按活跃 files 全表精准校准 blobs.ref_count（修复历史 ON CONFLICT DO NOTHING 漏增隐患）并重建 FTS5
  groups.push([
    `UPDATE blobs SET ref_count = (SELECT COUNT(*) FROM files f WHERE f.content_hash = blobs.content_hash AND COALESCE(f.is_deleted, 0) = 0) WHERE ref_count != (SELECT COUNT(*) FROM files f WHERE f.content_hash = blobs.content_hash AND COALESCE(f.is_deleted, 0) = 0);`,
    `INSERT INTO products_fts(products_fts) VALUES('rebuild');`,
    `INSERT INTO files_fts(files_fts) VALUES('rebuild');`,
  ]);

  for (const g of groups) {
    stats.totalStatements += g.length;
  }

  return { groups, stats };
}

async function uploadBlobsToR2({
  wranglerBin,
  bucket,
  blobs,
  isLocal,
  checkpointPath,
  concurrency,
}) {
  const uploaded = fs.existsSync(checkpointPath)
    ? JSON.parse(fs.readFileSync(checkpointPath, 'utf8'))
    : {};

  const pending = blobs.filter((b) => {
    if (!b?.sha256 || !b?.compressedPath) return false;
    if (uploaded[b.sha256]) return false;
    if (!fs.existsSync(b.compressedPath)) {
      throw new Error(`Missing compressed image file for R2 upload: ${b.compressedPath}`);
    }
    return true;
  });

  if (pending.length === 0) {
    console.error(`[governance] R2 "${bucket}" (${isLocal ? 'local' : 'remote'}): all ${blobs.length} blobs already present.`);
    return { total: blobs.length, newlyUploaded: 0 };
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
          blob.compressedPath,
          '--content-type',
          blob.mimeType || 'image/webp',
          isLocal ? '--local' : '--remote',
        ]);
      }, 4);
      uploaded[blob.sha256] = true;
      completed += 1;
      if (completed % 40 === 0) {
        flushCheckpoint();
      }
      if (completed % 100 === 0 || completed === pending.length) {
        console.error(
          `[governance] R2 "${bucket}" (${isLocal ? 'local' : 'remote'}) uploaded ${completed}/${pending.length}`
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

  return { total: blobs.length, newlyUploaded: completed };
}

async function applyD1SqlChunks({ wranglerBin, chunks, chunkDir, isLocal, envName }) {
  fs.mkdirSync(chunkDir, { recursive: true });
  for (let i = 0; i < chunks.length; i += 1) {
    const slice = chunks[i];
    const sqlPath = path.join(chunkDir, `gov_chunk_${String(i + 1).padStart(3, '0')}.sql`);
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
    }, 3);

    if ((i + 1) % 25 === 0 || i + 1 === chunks.length) {
      console.error(
        `[governance] D1 (${isLocal ? 'local' : envName}) applied chunk ${i + 1}/${chunks.length} (${slice.length} stmts)`
      );
    }
  }
}

async function bumpKvCacheGenerations({ wranglerBin, keys, isLocal, envName, nowMs }) {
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
  const dryRun = Boolean(args['dry-run']) || (!isLocal && !isRemote);
  const skipBucketB = Boolean(args['skip-bucket-b']);

  if (isLocal && isRemote) {
    console.error('[ERROR] Cannot specify both --local and --remote.');
    process.exit(1);
  }

  const envName = String(args.env || '').trim();
  if (isRemote && !dryRun) {
    if (!envName || !['preview', 'production'].includes(envName) || !args['confirm-remote']) {
      console.error(
        '[SECURITY GUARD] Refusing to execute against remote Cloudflare without explicit --remote --env <preview|production> --confirm-remote.'
      );
      process.exit(1);
    }
  }

  const planPath = path.resolve(
    String(args.plan || process.env.ADV_GOVERNANCE_PLAN || DEFAULT_PLAN_PATH)
  );
  if (!fs.existsSync(planPath)) {
    console.error(`Governance plan JSON not found: ${planPath}`);
    process.exit(1);
  }

  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  const targetMode = dryRun ? 'dry-run' : isLocal ? 'local' : `remote:${envName}`;
  const effectiveLocalScope = isLocal || (!isRemote && dryRun);
  const bucket = String(
    args.bucket || (effectiveLocalScope ? ENV_BUCKETS.local : ENV_BUCKETS[envName] || ENV_BUCKETS.local)
  );

  // 校验全部待上传压缩图片文件真实可读
  const blobs = plan.uniqueImageBlobs || [];
  let missingFiles = 0;
  for (const blob of blobs) {
    if (!blob?.compressedPath || !fs.existsSync(blob.compressedPath)) {
      missingFiles += 1;
    }
  }
  if (missingFiles > 0) {
    throw new Error(`Found ${missingFiles} missing compressed image file(s) referenced in plan.`);
  }

  const nowMs = Date.now();
  const { groups, stats } = buildGovernanceStatementGroups({
    plan,
    isLocal: effectiveLocalScope,
    skipBucketB,
    nowMs,
  });
  const chunks = packStatementGroups(groups, MAX_STATEMENTS_PER_CHUNK);

  const chunkDir = path.resolve(
    String(
      args['sql-dir'] ||
        path.join(os.tmpdir(), `adv-catalog-governance-sql-${effectiveLocalScope ? 'local' : envName}`)
    )
  );

  if (args['dump-sql-only']) {
    fs.mkdirSync(chunkDir, { recursive: true });
    chunks.forEach((slice, idx) => {
      const p = path.join(chunkDir, `gov_chunk_${String(idx + 1).padStart(3, '0')}.sql`);
      fs.writeFileSync(p, `${slice.join('\n')}\n`, 'utf8');
    });
  }

  if (dryRun) {
    console.log(
      JSON.stringify(
        {
          dryRun: true,
          mode: targetMode,
          planPath,
          r2Bucket: bucket,
          skipBucketB,
          verifiedCompressedImageBlobsOnDisk: blobs.length,
          d1ChunksCount: chunks.length,
          maxStatementsPerChunk: MAX_STATEMENTS_PER_CHUNK,
          kvCacheKeysToBump: plan.kvCacheGenerationKeys || [],
          stats,
        },
        null,
        2
      )
    );
    return;
  }

  const wranglerBin = resolveWranglerBin();
  const scratchDir = path.dirname(planPath);
  const checkpointPath = path.join(
    scratchDir,
    `r2-uploaded-${isLocal ? 'local' : envName}-${bucket}.json`
  );
  const r2Concurrency = isLocal
    ? Math.min(Math.max(Number.parseInt(String(args['r2-concurrency'] || '4'), 10) || 4, 1), 8)
    : Math.min(Math.max(Number.parseInt(String(args['r2-concurrency'] || '12'), 10) || 12, 1), 20);

  let r2Result = { skipped: true };
  if (!args['skip-r2']) {
    r2Result = await uploadBlobsToR2({
      wranglerBin,
      bucket,
      blobs,
      isLocal,
      checkpointPath,
      concurrency: r2Concurrency,
    });
  }

  if (!args['skip-d1']) {
    await applyD1SqlChunks({
      wranglerBin,
      chunks,
      chunkDir,
      isLocal,
      envName,
    });
  }

  if (!args['skip-kv']) {
    await bumpKvCacheGenerations({
      wranglerBin,
      keys: plan.kvCacheGenerationKeys || [],
      isLocal,
      envName,
      nowMs,
    });
  }

  console.log(
    JSON.stringify(
      {
        dryRun: false,
        mode: targetMode,
        r2Bucket: bucket,
        r2Result,
        d1ChunksApplied: args['skip-d1'] ? 0 : chunks.length,
        kvCacheKeysBumped: args['skip-kv'] ? 0 : (plan.kvCacheGenerationKeys || []).length,
        stats,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error('[apply-adv-catalog-governance] failed:', err);
  process.exit(1);
});
