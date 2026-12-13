// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRealSqliteD1 } from '../../../test/helpers/real-sqlite-d1.js';
import { ProductCatalogService } from '../ProductCatalogService.js';
import { validateProductPayload } from '../_shared/product-schema.js';

const closers = [];

afterEach(() => {
  while (closers.length > 0) {
    const close = closers.pop();
    try {
      close();
    } catch {
      // ignore cleanup errors
    }
  }
});

function createTestDb() {
  const db = createRealSqliteD1();
  closers.push(() => db.close());
  return db;
}

async function seedFile(db, id, name = `${id}.jpg`) {
  const ts = Date.now();
  await db
    .prepare(
      `INSERT INTO files (id, folder_id, name, original_name, size, mime_type, storage_key, created_at, updated_at, is_deleted)
       VALUES (?, NULL, ?, ?, 1024, 'image/jpeg', ?, ?, ?, 0)`
    )
    .bind(id, name, name, `key-${id}`, ts, ts)
    .run();
}

function makeCtx(db) {
  return {
    env: { DB: db },
    executionCtx: { waitUntil: vi.fn() },
  };
}

describe('ProductCatalogService batchImport real-SQLite contracts (B-P1-1 & B-P1-2)', () => {
  it('[B-P1-1] syncs variant multi-images into variant_images, archives by folder via env, and shares one findByProductId query with upstream codes', async () => {
    const db = createTestDb();
    await seedFile(db, 'img-red-1');
    await seedFile(db, 'img-red-2');
    await seedFile(db, 'img-blue-1');

    const service = new ProductCatalogService(db);
    const findByProductIdSpy = vi.spyOn(service.variantRepo, 'findByProductId');

    const result = await service.batchImport(
      makeCtx(db),
      {
        import_mode: 'safe_merge',
        items: [
          {
            name: 'Silk Scarf',
            spu: 'SPU-IMG-001',
            currency: 'CNY',
            variants: [
              {
                sku: 'SKU-IMG-RED',
                price: 299,
                cost_price: 120,
                options_values: { Color: 'Red' },
                image_id: 'img-red-1',
                images: ['img-red-1', 'img-red-2'],
                upstream_codes: [{ system_code: 'SYS-RED-01', supplier_code: 'SUP-RED-01' }],
              },
              {
                sku: 'SKU-IMG-BLUE',
                price: 319,
                cost_price: 130,
                options_values: { Color: 'Blue' },
                image_id: 'img-blue-1',
                images: ['img-blue-1'],
              },
            ],
          },
        ],
      },
      { skipCacheInvalidation: true }
    );

    expect(result.success).toBe(true);
    expect(result.summary.createdProducts).toBe(1);
    expect(result.summary.failedProducts).toBe(0);
    expect(result.errors).toEqual([]);
    // 同时含 images 与 upstream_codes 时仅查库一次（复用 persistedVariants）
    expect(findByProductIdSpy).toHaveBeenCalledTimes(1);

    const product = await db.prepare('SELECT id FROM products WHERE spu = ?').bind('SPU-IMG-001').first();
    expect(product?.id).toBeTruthy();

    const variants = (
      await db
        .prepare('SELECT id, sku, stock_quantity FROM product_variants WHERE product_id = ? ORDER BY sku ASC')
        .bind(product.id)
        .all()
    ).results;
    expect(variants).toHaveLength(2);
    // B-P1-2: 新建商品省略 stock_quantity 时安全初始化为 0
    expect(variants.every((v) => Number(v.stock_quantity) === 0)).toBe(true);

    const redVariant = variants.find((v) => v.sku === 'SKU-IMG-RED');
    const blueVariant = variants.find((v) => v.sku === 'SKU-IMG-BLUE');

    const redImages = (
      await db
        .prepare('SELECT image_id, sort_order, is_primary FROM variant_images WHERE variant_id = ? ORDER BY sort_order ASC')
        .bind(redVariant.id)
        .all()
    ).results;
    expect(redImages).toEqual([
      { image_id: 'img-red-1', sort_order: 0, is_primary: 1 },
      { image_id: 'img-red-2', sort_order: 1, is_primary: 0 },
    ]);

    const blueImages = (
      await db
        .prepare('SELECT image_id, sort_order, is_primary FROM variant_images WHERE variant_id = ? ORDER BY sort_order ASC')
        .bind(blueVariant.id)
        .all()
    ).results;
    expect(blueImages).toEqual([{ image_id: 'img-blue-1', sort_order: 0, is_primary: 1 }]);

    // 上游款号同样成功落库
    const upstreamRows = (
      await db
        .prepare('SELECT system_code, supplier_code FROM variant_upstream_codes WHERE variant_id = ?')
        .bind(redVariant.id)
        .all()
    ).results;
    expect(upstreamRows).toEqual([{ system_code: 'SYS-RED-01', supplier_code: 'SUP-RED-01' }]);

    // env 透传触发 archiveVariantImagesByFolder 将图片归档至商品变体目录
    const archivedRedFile = await db.prepare('SELECT folder_id FROM files WHERE id = ?').bind('img-red-1').first();
    expect(archivedRedFile?.folder_id).toBeTruthy();
  });

  it('[B-P1-1] updates variant_images in safe_merge mode and rolls back cleanly when variant image sync fails', async () => {
    const db = createTestDb();
    await seedFile(db, 'img-old');
    await seedFile(db, 'img-new-1');
    await seedFile(db, 'img-new-2');

    const service = new ProductCatalogService(db);

    // 1. 首次创建商品并写入旧图
    const created = await service.batchImport(
      makeCtx(db),
      {
        import_mode: 'safe_merge',
        items: [
          {
            name: 'Ceramic Cup',
            spu: 'SPU-IMG-UPD',
            variants: [
              {
                sku: 'SKU-CUP-1',
                price: 100,
                cost_price: 40,
                stock_quantity: 12,
                options_values: { Color: 'White' },
                image_id: 'img-old',
                images: ['img-old'],
              },
            ],
          },
        ],
      },
      { skipCacheInvalidation: true }
    );
    expect(created.success).toBe(true);

    // 2. safe_merge 更新多图（即使省略 stock_quantity 也不丢 images）
    const updated = await service.batchImport(
      makeCtx(db),
      {
        import_mode: 'safe_merge',
        items: [
          {
            name: 'Ceramic Cup',
            spu: 'SPU-IMG-UPD',
            variants: [
              {
                sku: 'SKU-CUP-1',
                price: 100,
                cost_price: 40,
                options_values: { Color: 'White' },
                image_id: 'img-new-1',
                images: ['img-new-1', 'img-new-2'],
              },
            ],
          },
        ],
      },
      { skipCacheInvalidation: true }
    );
    expect(updated.success).toBe(true);
    expect(updated.summary.updatedProducts).toBe(1);
    expect(updated.summary.ignoredStockVariants).toBe(0);

    const variant = await db
      .prepare('SELECT id FROM product_variants WHERE sku = ?')
      .bind('SKU-CUP-1')
      .first();
    const afterUpdateImages = (
      await db
        .prepare('SELECT image_id, sort_order, is_primary FROM variant_images WHERE variant_id = ? ORDER BY sort_order ASC')
        .bind(variant.id)
        .all()
    ).results;
    expect(afterUpdateImages).toEqual([
      { image_id: 'img-new-1', sort_order: 0, is_primary: 1 },
      { image_id: 'img-new-2', sort_order: 1, is_primary: 0 },
    ]);

    // 3. 当图片同步失败（超过 49 张限制）时，failAndRollbackPlan 回滚整行并保留更新前图片快照
    const tooManyImages = Array.from({ length: 50 }, (_, idx) => `img-over-${idx}`);
    const failed = await service.batchImport(
      makeCtx(db),
      {
        import_mode: 'replace',
        items: [
          {
            name: 'Ceramic Cup Corrupted',
            spu: 'SPU-IMG-UPD',
            variants: [
              {
                sku: 'SKU-CUP-1',
                price: 999,
                cost_price: 500,
                options_values: { Color: 'White' },
                images: tooManyImages,
              },
            ],
          },
        ],
      },
      { skipCacheInvalidation: true }
    );
    expect(failed.success).toBe(false);
    expect(failed.summary.failedProducts).toBe(1);
    expect(failed.errors[0]).toContain('at most 49 images');

    const rolledBackProduct = await db
      .prepare('SELECT name FROM products WHERE spu = ?')
      .bind('SPU-IMG-UPD')
      .first();
    expect(rolledBackProduct.name).toBe('Ceramic Cup');

    const rolledBackImages = (
      await db
        .prepare('SELECT image_id FROM variant_images WHERE variant_id = ? ORDER BY sort_order ASC')
        .bind(variant.id)
        .all()
    ).results;
    expect(rolledBackImages.map((r) => r.image_id)).toEqual(['img-new-1', 'img-new-2']);
  });

  it('[B-P1-2] reports ignoredStockVariants=0 when stock_quantity is omitted on updates (safe_merge & replace) and counts accurately when explicitly provided', async () => {
    const db = createTestDb();
    const service = new ProductCatalogService(db);

    // 1. 预置已有商品（含 2 个变体，库存分别为 15 和 25）
    const seedRes = await service.batchImport(
      makeCtx(db),
      {
        import_mode: 'replace',
        items: [
          {
            name: 'Linen Shirt',
            spu: 'SPU-STOCK-01',
            variants: [
              {
                sku: 'SKU-SHIRT-S',
                price: 200,
                cost_price: 90,
                stock_quantity: 15,
                options_values: { Size: 'S' },
              },
              {
                sku: 'SKU-SHIRT-M',
                price: 200,
                cost_price: 90,
                stock_quantity: 25,
                options_values: { Size: 'M' },
              },
            ],
          },
        ],
      },
      { skipCacheInvalidation: true }
    );
    expect(seedRes.success).toBe(true);
    expect(seedRes.summary.ignoredStockVariants).toBe(0);

    // 2. safe_merge 更新仅传 S 码且省略 stock_quantity -> 0 误报，且保留未匹配 M 码不误报，库存完好
    const safeOmitRes = await service.batchImport(
      makeCtx(db),
      {
        import_mode: 'safe_merge',
        items: [
          {
            name: 'Linen Shirt',
            spu: 'SPU-STOCK-01',
            variants: [
              {
                sku: 'SKU-SHIRT-S',
                price: 200,
                cost_price: 90,
                options_values: { Size: 'S' },
              },
            ],
          },
        ],
      },
      { skipCacheInvalidation: true }
    );
    expect(safeOmitRes.success).toBe(true);
    expect(safeOmitRes.summary.updatedProducts).toBe(1);
    expect(safeOmitRes.summary.ignoredStockVariants).toBe(0);

    // 3. replace 更新省略 stock_quantity -> 0 误报，价格更新生效但库存不变
    const replaceOmitRes = await service.batchImport(
      makeCtx(db),
      {
        import_mode: 'replace',
        items: [
          {
            name: 'Linen Shirt',
            spu: 'SPU-STOCK-01',
            variants: [
              {
                sku: 'SKU-SHIRT-S',
                price: 220,
                cost_price: 95,
                options_values: { Size: 'S' },
              },
              {
                sku: 'SKU-SHIRT-M',
                price: 230,
                cost_price: 95,
                options_values: { Size: 'M' },
              },
            ],
          },
        ],
      },
      { skipCacheInvalidation: true }
    );
    expect(replaceOmitRes.success).toBe(true);
    expect(replaceOmitRes.summary.ignoredStockVariants).toBe(0);

    const stockAfterOmit = (
      await db
        .prepare(
          `SELECT pv.sku, pv.price, COALESCE(ib.on_hand, pv.stock_quantity) AS on_hand
           FROM product_variants pv
           LEFT JOIN inventory_balances ib ON ib.variant_id = pv.id
           WHERE pv.sku IN ('SKU-SHIRT-S', 'SKU-SHIRT-M')
           ORDER BY pv.sku ASC`
        )
        .all()
    ).results;
    expect(stockAfterOmit).toEqual([
      { sku: 'SKU-SHIRT-M', price: 230, on_hand: 25 },
      { sku: 'SKU-SHIRT-S', price: 220, on_hand: 15 },
    ]);

    // 4. 显式提供 stock_quantity（仅 S 码）-> ignoredStockVariants === 1，库存仍不被覆写
    const explicitStockRes = await service.batchImport(
      makeCtx(db),
      {
        import_mode: 'safe_merge',
        items: [
          {
            name: 'Linen Shirt',
            spu: 'SPU-STOCK-01',
            variants: [
              {
                sku: 'SKU-SHIRT-S',
                price: 220,
                cost_price: 95,
                stock_quantity: 999,
                options_values: { Size: 'S' },
              },
            ],
          },
        ],
      },
      { skipCacheInvalidation: true }
    );
    expect(explicitStockRes.success).toBe(true);
    expect(explicitStockRes.summary.ignoredStockVariants).toBe(1);

    const stockAfterExplicit = await db
      .prepare(
        `SELECT COALESCE(ib.on_hand, pv.stock_quantity) AS on_hand
         FROM product_variants pv
         LEFT JOIN inventory_balances ib ON ib.variant_id = pv.id
         WHERE pv.sku = 'SKU-SHIRT-S'`
      )
      .first();
    expect(stockAfterExplicit.on_hand).toBe(15);

    // 5. 显式传入负数 stock_quantity 仍严格报错拒绝（计入 failedProducts）
    const negativeStockRes = await service.batchImport(
      makeCtx(db),
      {
        import_mode: 'replace',
        items: [
          {
            name: 'Bad Stock Product',
            spu: 'SPU-NEG-STOCK',
            variants: [
              {
                sku: 'SKU-NEG-1',
                price: 100,
                cost_price: 50,
                stock_quantity: -5,
                options_values: { Size: 'L' },
              },
            ],
          },
        ],
      },
      { skipCacheInvalidation: true }
    );
    expect(negativeStockRes.success).toBe(false);
    expect(negativeStockRes.summary.failedProducts).toBe(1);
    expect(negativeStockRes.errors[0]).toContain('stock_quantity must be non-negative');
  });

  it('[B-P1-2] validateProductPayload supports allowOptionalStockQuantity while still rejecting negative values', () => {
    const allowed = validateProductPayload(
      {
        name: 'Item',
        variants: [{ sku: 'S1', price: 10, cost_price: 5, alert_threshold: 2, status: 'active' }],
      },
      { requireVariants: true, allowOptionalStockQuantity: true }
    );
    expect(allowed.variants[0].stock_quantity).toBeUndefined();

    expect(() =>
      validateProductPayload(
        {
          name: 'Item',
          variants: [
            {
              sku: 'S1',
              price: 10,
              cost_price: 5,
              stock_quantity: -1,
              alert_threshold: 2,
              status: 'active',
            },
          ],
        },
        { requireVariants: true, allowOptionalStockQuantity: true }
      )
    ).toThrow('stock_quantity must be non-negative');

    // 默认关闭时仍要求 stock_quantity 必填
    expect(() =>
      validateProductPayload(
        {
          name: 'Item',
          variants: [{ sku: 'S1', price: 10, cost_price: 5, alert_threshold: 2, status: 'active' }],
        },
        { requireVariants: true }
      )
    ).toThrow('missing required field: stock_quantity');
  });
});
