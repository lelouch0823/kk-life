#!/usr/bin/env node
/**
 * 导入 lali.db 数据到本地或指定 D1 数据库
 *
 * 加固（P1-28）：
 * - 使用 ON CONFLICT DO UPDATE（严禁 INSERT OR REPLACE 触发外键级联删除）
 * - 严禁硬编码或覆写已有变体库存（新变体默认 stock_quantity = 0，冲突更新跳过库存列）
 * - 变体状态仅写合法枚举 'active' / 'archived'（符合 CHECK 约束）
 * - 先为有效图片写入 files 记录再写 variant_images，跳过缺失/无效 variant_id 避免 FK 失败
 * - 严格过滤 NaN / Infinity 与非法日期，标识符双引号转义
 * - 临时 SQL 一律写入 os.tmpdir() 并在 finally 清理，通过 pnpm wrangler 参数数组执行，遇错即中止
 *
 * 使用方法:
 *   node scripts/import-lali-db.mjs [--source lali.db] [--database kk-life-db] [--env preview] [--dry-run]
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const DEFAULT_DB_NAME = 'kk-life-db';
const DEFAULT_BATCH_SIZE = 80;
const SYSTEM_PRODUCTS_FOLDER_ID = 'sys_products';

export function parseArgs(argv = []) {
  const options = {
    source: path.resolve(process.cwd(), 'lali.db'),
    database: DEFAULT_DB_NAME,
    env: null,
    remote: false,
    dryRun: false,
    output: null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg === '--remote' || arg === '-r') {
      options.remote = true;
    } else if ((arg === '--database' || arg === '-d') && i + 1 < argv.length) {
      options.database = argv[i + 1];
      i += 1;
    } else if ((arg === '--env' || arg === '-e') && i + 1 < argv.length) {
      options.env = argv[i + 1];
      i += 1;
    } else if (arg === '--source' && i + 1 < argv.length) {
      options.source = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg === '--output' && i + 1 < argv.length) {
      options.output = path.resolve(argv[i + 1]);
      i += 1;
    }
  }

  return options;
}

export function quoteSqlIdentifier(identifier) {
  return `"${String(identifier).replace(/"/g, '""')}"`;
}

export function parseFiniteNumber(raw, fallback = null) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  const num = Number(raw);
  return Number.isFinite(num) ? num : fallback;
}

export function parseFiniteTimestamp(raw, fallback) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? Math.trunc(raw) : fallback;
  }
  const asNum = Number(raw);
  if (Number.isFinite(asNum) && String(raw).trim() !== '') {
    return Math.trunc(asNum);
  }
  const parsed = new Date(raw).getTime();
  return Number.isFinite(parsed) ? Math.trunc(parsed) : fallback;
}

/**
 * 将 JavaScript 值安全转换为 SQLite 字面量（过滤 NaN / Infinity）
 */
export function escapeSql(value) {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : 'NULL';
  }
  if (value instanceof Uint8Array) {
    return `X'${Buffer.from(value).toString('hex')}'`;
  }
  if (ArrayBuffer.isView(value)) {
    return `X'${Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('hex')}'`;
  }
  if (value instanceof ArrayBuffer) {
    return `X'${Buffer.from(value).toString('hex')}'`;
  }
  if (typeof value === 'object') {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) return 'NULL';
    return `'${serialized.replace(/'/g, "''")}'`;
  }
  return `'${String(value).replace(/'/g, "''")}'`;
}

export function buildUpsertSql(table, row, conflictTarget, updateColumns) {
  const columns = Object.keys(row);
  const quotedTable = quoteSqlIdentifier(table);
  const quotedCols = columns.map(quoteSqlIdentifier).join(', ');
  const values = columns.map((col) => escapeSql(row[col])).join(', ');
  const conflictClause = Array.isArray(conflictTarget)
    ? conflictTarget.map(quoteSqlIdentifier).join(', ')
    : quoteSqlIdentifier(conflictTarget);

  if (!updateColumns || updateColumns.length === 0) {
    return `INSERT INTO ${quotedTable} (${quotedCols}) VALUES (${values}) ON CONFLICT(${conflictClause}) DO NOTHING;`;
  }

  const assignments = updateColumns
    .map((col) => `${quoteSqlIdentifier(col)} = excluded.${quoteSqlIdentifier(col)}`)
    .join(', ');
  return `INSERT INTO ${quotedTable} (${quotedCols}) VALUES (${values}) ON CONFLICT(${conflictClause}) DO UPDATE SET ${assignments};`;
}

// ============================================================================
// 字段映射配置
// ============================================================================

/**
 * lali.db.products → D1.products 映射
 */
export function mapProduct(row, now = Date.now()) {
  const createdAt = parseFiniteTimestamp(row.scraped_at, now);
  const updatedAt = parseFiniteTimestamp(row.published_at, createdAt);
  const rawSlug = row.url ? String(row.url).split('/').filter(Boolean).pop() : null;

  return {
    id: String(row.product_id || '').trim(),
    name: String(row.title || 'Untitled').trim() || 'Untitled',
    spu: row.sku || null,
    product_code: row.sku || null,
    slug: rawSlug || null,
    category: row.product_type || row.collection || null,
    brand: row.source || null,
    series: null,
    description: row.description || null,
    images: '[]',
    specifications: row.extra || '{}',
    options: '[]',
    created_at: createdAt,
    updated_at: updatedAt,
    currency: 'CNY',
  };
}

/**
 * lali.db.variants → D1.product_variants 映射
 * 红线：新变体库存默认 0 且冲突更新严禁覆写已有 stock_quantity；状态仅使用 active / archived
 */
export function mapVariant(row, now = Date.now()) {
  let optionsValues = '{}';
  if (row.attributes) {
    try {
      const attrs = JSON.parse(row.attributes);
      optionsValues = JSON.stringify(attrs);
    } catch {
      optionsValues = String(row.attributes);
    }
  }

  const variantId = String(row.variant_id || '').trim();
  const price = Math.max(0, parseFiniteNumber(row.price, 0));
  const costPrice = parseFiniteNumber(row.compare_at_price, null);
  const suggestedPurchasePrice = price > 0 ? Number((price * 0.6).toFixed(2)) : 0;

  return {
    id: variantId,
    product_id: String(row.product_id || '').trim(),
    sku: row.sku || `SKU-${variantId.slice(0, 8)}`,
    price,
    cost_price: costPrice,
    stock_quantity: 0,
    options_values: optionsValues,
    image_id: row.image_id || null,
    status: row.available ? 'active' : 'archived',
    created_at: now,
    updated_at: now,
    variant_code: row.sku || null,
    alert_threshold: 10,
    moq: 1,
    pack_size: 1,
    order_step: 1,
    suggested_purchase_price: suggestedPurchasePrice,
    barcode: row.barcode || null,
    supplier_sku: null,
    variant_signature: null,
  };
}

/**
 * lali.db.images → D1.files 映射（满足 variant_images.image_id -> files(id) 外键约束）
 */
export function mapImageFile(row, now = Date.now()) {
  const imageId = String(row.image_id || '').trim();
  const storageKey = String(row.storage_key || row.url || imageId).trim();
  const rawName = String(row.filename || row.name || storageKey.split('/').pop() || imageId).trim();

  return {
    id: imageId,
    folder_id: SYSTEM_PRODUCTS_FOLDER_ID,
    name: rawName || imageId,
    original_name: rawName || imageId,
    size: Math.max(0, Math.trunc(parseFiniteNumber(row.size, 0))),
    mime_type: row.mime_type || 'image/jpeg',
    storage_key: storageKey,
    is_public: 1,
    is_deleted: 0,
    created_at: now,
    updated_at: now,
  };
}

/**
 * lali.db.images → D1.variant_images 映射
 */
export function mapVariantImage(row, index, now = Date.now()) {
  const sortOrder = Math.max(0, Math.trunc(parseFiniteNumber(row.position, index)));
  return {
    id: `${row.variant_id}:${row.image_id}`,
    variant_id: String(row.variant_id || '').trim(),
    image_id: String(row.image_id || '').trim(),
    sort_order: sortOrder,
    is_primary: index === 0 ? 1 : 0,
    created_at: now,
    updated_at: now,
  };
}

const PRODUCT_UPDATE_COLUMNS = [
  'name',
  'spu',
  'product_code',
  'slug',
  'category',
  'brand',
  'series',
  'description',
  'specifications',
  'updated_at',
  'currency',
];

// 红线：严禁在 ON CONFLICT DO UPDATE 中包含 stock_quantity（不可覆写已有变体库存）
const VARIANT_UPDATE_COLUMNS = [
  'sku',
  'price',
  'cost_price',
  'options_values',
  'image_id',
  'status',
  'updated_at',
  'variant_code',
  'suggested_purchase_price',
  'barcode',
];

const FILE_UPDATE_COLUMNS = ['name', 'original_name', 'mime_type', 'storage_key', 'updated_at'];

const VARIANT_IMAGE_UPDATE_COLUMNS = ['sort_order', 'is_primary', 'updated_at'];

/**
 * 构建全量安全导入 SQL（拓扑顺序：products → product_variants → inventory_balances → files → variant_images）
 */
export function buildImportStatements({ products = [], variants = [], images = [], now = Date.now() }) {
  const statements = [];
  const validProductIds = new Set();
  const validVariantIds = new Set();
  let skippedVariants = 0;
  let skippedImages = 0;

  // 1. products
  for (const row of products) {
    const mapped = mapProduct(row, now);
    if (!mapped.id) continue;
    validProductIds.add(mapped.id);
    statements.push(buildUpsertSql('products', mapped, 'id', PRODUCT_UPDATE_COLUMNS));
  }

  // 2. product_variants + 0 余额初始化（INSERT OR IGNORE 不覆写既有库存）
  for (const row of variants) {
    const mapped = mapVariant(row, now);
    if (!mapped.id || !mapped.product_id || !validProductIds.has(mapped.product_id)) {
      skippedVariants += 1;
      continue;
    }
    validVariantIds.add(mapped.id);
    statements.push(buildUpsertSql('product_variants', mapped, 'id', VARIANT_UPDATE_COLUMNS));
    statements.push(
      `INSERT OR IGNORE INTO "inventory_balances" ("variant_id", "on_hand", "reserved", "available", "updated_at") VALUES (${escapeSql(mapped.id)}, 0, 0, 0, ${escapeSql(now)});`
    );
  }

  // 3. 过滤出具备有效 variant_id 与 image_id 的图片记录，先写 files，再按 variant_id 写 variant_images
  const imagesByVariant = new Map();
  const filesById = new Map();

  for (const img of images) {
    const variantId = String(img?.variant_id || '').trim();
    const imageId = String(img?.image_id || '').trim();
    if (!variantId || !imageId || !validVariantIds.has(variantId)) {
      skippedImages += 1;
      continue;
    }
    if (!filesById.has(imageId)) {
      filesById.set(imageId, mapImageFile(img, now));
    }
    if (!imagesByVariant.has(variantId)) {
      imagesByVariant.set(variantId, []);
    }
    imagesByVariant.get(variantId).push(img);
  }

  for (const fileRow of filesById.values()) {
    statements.push(buildUpsertSql('files', fileRow, 'id', FILE_UPDATE_COLUMNS));
  }

  let variantImagesCount = 0;
  for (const groupImages of imagesByVariant.values()) {
    const sorted = [...groupImages].sort(
      (a, b) => parseFiniteNumber(a.position, 0) - parseFiniteNumber(b.position, 0)
    );
    const seenImageIds = new Set();
    let orderIdx = 0;
    for (const img of sorted) {
      const imageId = String(img.image_id).trim();
      if (seenImageIds.has(imageId)) continue;
      seenImageIds.add(imageId);
      const mapped = mapVariantImage({ ...img, position: orderIdx }, orderIdx, now);
      statements.push(
        buildUpsertSql(
          'variant_images',
          mapped,
          ['variant_id', 'image_id'],
          VARIANT_IMAGE_UPDATE_COLUMNS
        )
      );
      orderIdx += 1;
      variantImagesCount += 1;
    }
  }

  return {
    statements,
    stats: {
      products: validProductIds.size,
      variants: validVariantIds.size,
      files: filesById.size,
      variantImages: variantImagesCount,
      skippedVariants,
      skippedImages,
    },
  };
}

function buildWranglerArgs(options, modeArgs = []) {
  const args = ['wrangler', 'd1', 'execute', options.database || DEFAULT_DB_NAME];
  if (options.env) {
    args.push('--env', options.env);
  }
  args.push(options.remote ? '--remote' : '--local');
  args.push(...modeArgs);
  return args;
}

export function runImportCli(deps = {}) {
  const options = deps.options || parseArgs(deps.argv || process.argv.slice(2));
  const execFileSyncImpl = deps.execFileSyncImpl || execFileSync;
  const pnpmBin = deps.pnpmBin || (process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm');
  const mkdtempSyncImpl = deps.mkdtempSyncImpl || fs.mkdtempSync;
  const writeFileSyncImpl = deps.writeFileSyncImpl || fs.writeFileSync;
  const rmSyncImpl = deps.rmSyncImpl || fs.rmSync;
  const batchSize =
    Number.isInteger(deps.batchSize) && deps.batchSize > 0 ? deps.batchSize : DEFAULT_BATCH_SIZE;

  let products;
  let variants;
  let images;

  if (deps.sourceData) {
    products = deps.sourceData.products || [];
    variants = deps.sourceData.variants || [];
    images = deps.sourceData.images || [];
  } else {
    if (!fs.existsSync(options.source)) {
      console.error(`❌ 源数据库不存在: ${options.source}`);
      return 1;
    }
    const laliDb = new DatabaseSync(options.source, { readOnly: true });
    try {
      products = laliDb.prepare('SELECT * FROM products').all();
      variants = laliDb.prepare('SELECT * FROM variants').all();
      images = laliDb
        .prepare('SELECT * FROM images ORDER BY product_id, variant_id, position')
        .all();
    } finally {
      laliDb.close();
    }
  }

  const { statements, stats } = buildImportStatements({
    products,
    variants,
    images,
    now: deps.now ?? Date.now(),
  });

  console.log(
    `📊 准备导入: products=${stats.products}, variants=${stats.variants} (skipped=${stats.skippedVariants}), files=${stats.files}, variant_images=${stats.variantImages} (skipped=${stats.skippedImages}), sql=${statements.length}`
  );

  if (options.dryRun) {
    if (options.output) {
      writeFileSyncImpl(options.output, `${statements.join('\n')}\n`, 'utf8');
      console.log(`💾 Dry-run SQL 已保存到: ${options.output}`);
    }
    console.log('⚠️  干跑模式，未执行 SQL');
    return 0;
  }

  const tempDir = mkdtempSyncImpl(path.join(os.tmpdir(), 'kk-lali-import-'));
  try {
    const totalBatches = Math.ceil(statements.length / batchSize);
    for (let i = 0; i < statements.length; i += batchSize) {
      const batchIndex = Math.floor(i / batchSize) + 1;
      const batchSql = `${statements.slice(i, i + batchSize).join('\n')}\n`;
      const batchFile = path.join(tempDir, `lali-batch-${batchIndex}.sql`);
      writeFileSyncImpl(batchFile, batchSql, 'utf8');

      try {
        execFileSyncImpl(pnpmBin, buildWranglerArgs(options, ['--file', batchFile]), {
          stdio: 'pipe',
          cwd: process.cwd(),
          encoding: 'utf8',
          maxBuffer: 64 * 1024 * 1024,
        });
      } catch (err) {
        const details = err?.stderr?.toString?.() || err?.message || String(err);
        console.error(`❌ 批次 ${batchIndex}/${totalBatches} 执行失败，已中止导入: ${details}`);
        return 1;
      } finally {
        try {
          rmSyncImpl(batchFile, { force: true });
        } catch {
          // 忽略单批文件删除失败
        }
      }
    }

    console.log('✨ 导入完成！');
    return 0;
  } finally {
    try {
      rmSyncImpl(tempDir, { recursive: true, force: true });
    } catch {
      // 忽略临时目录清理异常
    }
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  const exitCode = runImportCli();
  process.exit(exitCode);
}
