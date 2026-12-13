import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

import { createRealSqliteD1 } from '../../../test/helpers/real-sqlite-d1.js';
import { NON_SELLABLE_CATEGORY_IDS } from '../../../shared/utils/category-taxonomy.js';
import {
  findAffectedSpaceBindingsByProductIds,
  findOrderBindingsByIds,
  findProductIdsByVariantIds,
  findReceiptBindingsByIds,
} from '../../services/consumers/_cache-helpers.js';
import { VisualSearchService } from '../../services/visual-search/VisualSearchService.js';
import { R2VisualIndexStore } from '../../services/visual-search/r2-index-store.js';
import { markVisualIndexDirty } from '../../services/consumers/visual-index-consumer.js';
import { VariantUpstreamCodeRepository } from '../VariantUpstreamCodeRepository.js';
import { ErpSyncRepository } from '../ErpSyncRepository.js';
import { CategoryRepository } from '../CategoryRepository.js';
import { ProductDimensionRepository } from '../ProductDimensionRepository.js';
import { syncProductCatalogDimensions } from '../../services/product-catalog/dimensions.js';
import { VariantImageRepository } from '../VariantImageRepository.js';
import { ProductRepository } from '../ProductRepository.js';
import { ProductVariantRepository } from '../ProductVariantRepository.js';
import { SearchRepository } from '../SearchRepository.js';
import { StatsRepository } from '../StatsRepository.js';
import { SystemStatsRepository } from '../SystemStatsRepository.js';
import {
  STATS_PROJECTION_SCOPES,
  SystemStatsProjectionRefreshService,
} from '../../services/SystemStatsProjectionRefreshService.js';
import { CommandIdempotencyRepository } from '../CommandIdempotencyRepository.js';
import { OutboxReplayService } from '../../services/OutboxReplayService.js';
import { emailNotifyOutboxEvent } from '../../services/consumers/email-consumer.js';
import { NotificationRepository } from '../NotificationRepository.js';
import { CustomerRepository } from '../CustomerRepository.js';
import { PriceRuleRepository } from '../PriceRuleRepository.js';
import { AuditLogRepository } from '../AuditLogRepository.js';
import { createAITelemetryWriter } from '../../ai/telemetry-writer.js';
import customersApp from '../../lib/hono/routes/manage/customers.js';

vi.mock('../../lib/hono/middleware/auth.js', () => ({
  requirePermission: () => async (_c, next) => next(),
}));

vi.mock('../../lib/hono/middleware/cache.js', () => ({
  withCache: () => async (_c, next) => next(),
}));

vi.mock('../../lib/hono/_shared/audit-helpers.js', async () => {
  const actual = await vi.importActual('../../lib/hono/_shared/audit-helpers.js');
  return {
    ...actual,
    scheduleAuditEvent: vi.fn(),
  };
});

vi.mock('../../lib/hono/_shared/route-helpers.js', async () => {
  const actual = await vi.importActual('../../lib/hono/_shared/route-helpers.js');
  return {
    ...actual,
    scheduleCacheInvalidation: vi.fn(),
  };
});

async function seedProductWithVariant(
  db,
  {
    productId,
    variantId,
    name = '测试商品',
    spu,
    sku,
    category = '电子产品',
    brand = 'TestBrand',
    series = 'S1',
    status = 'active',
    optionsValues = '{}',
    stockQuantity = 10,
    onHand = null,
    imageId = null,
  }
) {
  const now = Date.now();
  await db
    .prepare(
      `INSERT INTO products (id, name, spu, category, brand, series, images, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      productId,
      name,
      spu || `SPU-${productId}`,
      category,
      brand,
      series,
      imageId ? JSON.stringify([imageId]) : '[]',
      now,
      now
    )
    .run();

  await db
    .prepare(
      `INSERT INTO product_variants
         (id, product_id, sku, options_values, price, cost_price, stock_quantity, image_id, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      variantId,
      productId,
      sku || `SKU-${variantId}`,
      optionsValues,
      100,
      50,
      stockQuantity,
      imageId,
      status,
      now,
      now
    )
    .run();

  const totalStock = onHand ?? stockQuantity;
  if (onHand !== null) {
    await db
      .prepare(
        `INSERT INTO inventory_balances (variant_id, on_hand, reserved, available, updated_at)
         VALUES (?, ?, 0, ?, ?)`
      )
      .bind(variantId, onHand, onHand, now)
      .run();
  }

  await db
    .prepare(
      `INSERT OR REPLACE INTO product_projection
         (product_id, min_price, min_cost_price, total_stock, total_available, min_alert_threshold, active_variant_count, updated_at)
       VALUES (?, 100, 50, ?, ?, 10, ?, ?)`
    )
    .bind(productId, totalStock, totalStock, status === 'active' ? 1 : 0, now)
    .run();

  if (imageId) {
    await db
      .prepare(
        `INSERT OR IGNORE INTO files (id, name, original_name, storage_key, mime_type, size, content_hash, is_deleted, created_at)
         VALUES (?, ?, ?, ?, 'image/png', 1024, ?, 0, ?)`
      )
      .bind(imageId, `${imageId}.png`, `${imageId}.png`, `key/${imageId}.png`, `hash-${imageId}`, now)
      .run();

    await db
      .prepare(
        `INSERT INTO variant_images (id, variant_id, image_id, sort_order, is_primary, created_at, updated_at)
         VALUES (?, ?, ?, 0, 1, ?, ?)`
      )
      .bind(`vi-${variantId}-${imageId}`, variantId, imageId, now, now)
      .run();
  }
}

describe('Wave 2 real SQLite regression suite (0001–0117, FK ON, D1 limits)', () => {
  let db;

  beforeEach(() => {
    db = createRealSqliteD1();
    NotificationRepository.clearSchemaColumnCache();
  });

  afterEach(() => {
    db?.close();
    NotificationRepository.clearSchemaColumnCache();
  });

  it('P0-8: _cache-helpers chunks all 4 IN queries safely beyond D1 100-param limit', async () => {
    const productIds = Array.from({ length: 120 }, (_, i) => `p-chunk-${i}`);
    const variantIds = Array.from({ length: 120 }, (_, i) => `v-chunk-${i}`);
    const receiptIds = Array.from({ length: 120 }, (_, i) => `r-chunk-${i}`);
    const orderIds = Array.from({ length: 120 }, (_, i) => `o-chunk-${i}`);

    await seedProductWithVariant(db, {
      productId: productIds[115],
      variantId: variantIds[115],
      sku: 'SKU-P08-115',
    });

    const foundProducts = await findProductIdsByVariantIds(db, variantIds);
    expect(foundProducts).toContain(productIds[115]);

    const spaceBindings = await findAffectedSpaceBindingsByProductIds(db, productIds);
    expect(Array.isArray(spaceBindings.spaceIds)).toBe(true);
    expect(Array.isArray(spaceBindings.parentIds)).toBe(true);

    const receiptBindings = await findReceiptBindingsByIds(db, receiptIds);
    expect(Array.isArray(receiptBindings)).toBe(true);

    const orderBindings = await findOrderBindingsByIds(db, orderIds);
    expect(Array.isArray(orderBindings)).toBe(true);
  });

  it('P0-9 & P2-7: VisualSearchService & R2VisualIndexStore use json_each and isolate non-sellable product_categories', async () => {
    const now = Date.now();
    const nonSellableCatId = NON_SELLABLE_CATEGORY_IDS[0];
    await db
      .prepare(`INSERT OR IGNORE INTO categories (id, name, sort_order, created_at) VALUES (?, '专柜非卖品', 0, ?)`)
      .bind(nonSellableCatId, now)
      .run();
    await db
      .prepare(`INSERT OR IGNORE INTO categories (id, name, sort_order, created_at) VALUES ('cat-elec', '电子产品', 1, ?)`)
      .bind(now)
      .run();

    // 商品 A：主分类与多对多分类均为可售分类
    await seedProductWithVariant(db, {
      productId: 'p-sellable',
      variantId: 'v-sellable',
      name: '可售耳机',
      category: '电子产品',
      brand: 'BrandA',
      series: 'SeriesX',
      imageId: 'img-sellable',
    });
    await db
      .prepare(`INSERT INTO product_categories (product_id, category_id) VALUES (?, ?)`)
      .bind('p-sellable', 'cat-elec')
      .run();

    // 商品 B：主字段写“电子产品”，但多对多挂了权威非卖品分类（P2-7 绕过场景）
    await seedProductWithVariant(db, {
      productId: 'p-nonsellable-m2m',
      variantId: 'v-nonsellable-m2m',
      name: '关联非卖品赠品',
      category: '电子产品',
      brand: 'BrandA',
      series: 'SeriesX',
      imageId: 'img-nonsellable',
    });
    await db
      .prepare(`INSERT INTO product_categories (product_id, category_id) VALUES (?, ?)`)
      .bind('p-nonsellable-m2m', nonSellableCatId)
      .run();

    // 为两者写入 ready embeddings（product_image_embeddings）
    const vecBytes = new Uint8Array(new Int8Array([100, 0, 0, 0]).buffer);
    for (const [fileId, pId] of [
      ['img-sellable', 'p-sellable'],
      ['img-nonsellable', 'p-nonsellable-m2m'],
    ]) {
      await db
        .prepare(
          `INSERT INTO product_image_embeddings
             (file_id, product_id, is_primary, content_hash, model_id, dimensions, vector_int8, status, retry_count, updated_at)
           VALUES (?, ?, 1, ?, 'clip-vit-b32', 4, ?, 'ready', 0, ?)`
        )
        .bind(fileId, pId, `hash-${fileId}`, vecBytes, now)
        .run();
    }

    const svc = new VisualSearchService({ DB: db });
    const hydrated = await svc._hydrateAndFilterCandidates(
      [
        { productId: 'p-sellable', fileId: 'img-sellable', score: 0.99 },
        { productId: 'p-nonsellable-m2m', fileId: 'img-nonsellable', score: 0.98 },
      ],
      {
        brands: Array.from({ length: 40 }, (_, i) => (i === 0 ? 'BrandA' : `Brand-${i}`)),
        seriesList: Array.from({ length: 40 }, (_, i) => (i === 0 ? 'SeriesX' : `Series-${i}`)),
        categories: ['电子产品', 'cat-elec', ...Array.from({ length: 30 }, (_, i) => `Other-${i}`)],
      }
    );

    expect(hydrated.map((item) => item.productRow.id)).toEqual(['p-sellable']);

    // 验证 R2VisualIndexStore 发布快照也剔除了多对多非卖品
    const putObjects = new Map();
    const fakeBucket = {
      put: vi.fn(async (key, body) => {
        putObjects.set(key, body);
      }),
    };
    const store = new R2VisualIndexStore(db, fakeBucket);
    expect(await store.countPublishableEmbeddings({ modelId: 'clip-vit-b32', dimensions: 4 })).toBe(1);

    const published = await store.publishSnapshotFromReadyEmbeddings({
      modelId: 'clip-vit-b32',
      dimensions: 4,
    });
    expect(published.vectorCount).toBe(1);
    expect(putObjects.size).toBe(1);
  });

  it('P0-10: VariantUpstreamCodeRepository swaps codes across variants, chunks > 80 stmts, checks ownership & conflicts before DELETE', async () => {
    const now = Date.now();
    await db
      .prepare(`INSERT INTO products (id, name, spu, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`)
      .bind('p-vuc', '上游码商品', 'SPU-VUC', now, now)
      .run();
    await db
      .prepare(`INSERT INTO products (id, name, spu, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`)
      .bind('p-other', '其他商品', 'SPU-OTHER', now, now)
      .run();

    const variantIds = [];
    for (let i = 0; i < 25; i += 1) {
      const vid = `v-vuc-${i}`;
      variantIds.push(vid);
      await db
        .prepare(
          `INSERT INTO product_variants (id, product_id, sku, options_values, status, created_at, updated_at)
           VALUES (?, ?, ?, '{}', 'active', ?, ?)`
        )
        .bind(vid, 'p-vuc', `SKU-VUC-${i}`, now, now)
        .run();
    }
    await db
      .prepare(
        `INSERT INTO product_variants (id, product_id, sku, options_values, status, created_at, updated_at)
         VALUES ('v-other', 'p-other', 'SKU-OTHER', '{}', 'active', ?, ?)`
      )
      .bind(now, now)
      .run();

    const repo = new VariantUpstreamCodeRepository(db);

    // 写入 25 个变体，每变体 3 条记录（25 DELETE + 75 INSERT + 25 UPDATE = 125 > 80，触发分块且单变体不被劈裂）
    const initialEntries = variantIds.map((vid, idx) => ({
      variantId: vid,
      upstreamCodes: [
        { systemCode: `SYS-${idx}-A`, supplierCode: `MFG-${idx}-A`, is_primary: true },
        { systemCode: `SYS-${idx}-B`, supplierCode: `MFG-${idx}-B`, is_primary: false },
        { systemCode: `SYS-${idx}-C`, supplierCode: `MFG-${idx}-C`, is_primary: false },
      ],
    }));
    await repo.syncForProductVariants('p-vuc', initialEntries);
    await repo.syncForProductVariants('p-other', [
      {
        variantId: 'v-other',
        upstreamCodes: [{ systemCode: 'TAKEN-BY-OTHER', supplierCode: 'M-OTHER', is_primary: true }],
      },
    ]);

    const beforeMap = await repo.listByVariantIds([variantIds[0], variantIds[1]]);
    const v1RowId = beforeMap.get(variantIds[1])[0].id;

    // 场景 1：变体 0 与变体 1 互换 systemCode，且传入变体 1 的外属 item.id 给变体 0 时应重生成 ID
    await repo.syncForProductVariants('p-vuc', [
      {
        variantId: variantIds[0],
        upstreamCodes: [{ id: v1RowId, systemCode: 'SYS-1-A', supplierCode: 'SWAP-0', is_primary: true }],
      },
      {
        variantId: variantIds[1],
        upstreamCodes: [{ systemCode: 'SYS-0-A', supplierCode: 'SWAP-1', is_primary: true }],
      },
    ]);
    const swappedMap = await repo.listByVariantIds([variantIds[0], variantIds[1]]);
    expect(swappedMap.get(variantIds[0])[0].system_code).toBe('SYS-1-A');
    expect(swappedMap.get(variantIds[0])[0].id).not.toBe(v1RowId);
    expect(swappedMap.get(variantIds[1])[0].system_code).toBe('SYS-0-A');

    // 场景 2：提交与 p-other 冲突的规范化码（大小写+空格），必须在 DELETE 之前拦截且保留变体 0 原数据
    await expect(
      repo.syncForProductVariants('p-vuc', [
        {
          variantId: variantIds[0],
          upstreamCodes: [{ systemCode: '  taken-by-other  ', supplierCode: 'X', is_primary: true }],
        },
      ])
    ).rejects.toThrow();

    const afterConflictMap = await repo.listByVariantIds([variantIds[0]]);
    expect(afterConflictMap.get(variantIds[0])[0].system_code).toBe('SYS-1-A');
  });

  it('P1-4: ErpSyncRepository encrypts secrets with AES-GCM, reads legacy plaintext, masks nested secrets, updates entity_id & upserts mappings', async () => {
    const repo = new ErpSyncRepository(db, {
      env: { ENVIRONMENT: 'production', JWT_SECRET: 'test-jwt-secret-for-erp-aes-gcm-32chars' },
    });

    const created = await repo.createConnection({
      name: '金蝶生产',
      adapterType: 'kingdee',
      baseUrl: 'https://erp.example.com',
      credentials: {
        appKey: 'AK-123',
        appSecret: 'SUPER-SECRET-VALUE',
        nested: { accessToken: 'NESTED-TOKEN-999', region: 'cn-east' },
      },
      config: { webhook_secret: 'WH-SECRET-777', mode: 'push' },
    });

    // 验证落库字段确为 AES-GCM 密文而非明文
    const rawRow = await db
      .prepare('SELECT credentials, config FROM erp_connections WHERE id = ?')
      .bind(created.id)
      .first();
    expect(rawRow.credentials.startsWith('enc:aes-gcm-v1:')).toBe(true);
    expect(rawRow.credentials).not.toContain('SUPER-SECRET-VALUE');
    expect(rawRow.config).toContain('enc:aes-gcm-v1:');
    expect(rawRow.config).not.toContain('WH-SECRET-777');

    // 读取自动解密与递归脱敏
    const rawConn = await repo.getConnectionByIdWithSecrets(created.id);
    expect(rawConn.credentials.appSecret).toBe('SUPER-SECRET-VALUE');
    expect(rawConn.credentials.nested.accessToken).toBe('NESTED-TOKEN-999');
    expect(rawConn.config.webhook_secret).toBe('WH-SECRET-777');

    const maskedConn = await repo.getConnectionById(created.id);
    expect(maskedConn.credentials.appSecret).toContain('***');
    expect(maskedConn.credentials.nested.accessToken).toContain('***');
    expect(maskedConn.credentials.nested.region).toContain('***');
    expect(maskedConn.config.mode).toBe('push');
    expect(maskedConn.config.webhook_secret).toBeUndefined();
    expect(maskedConn.hasWebhookSecret).toBe(true);

    // 生产环境缺密钥 fail-closed
    const noKeyProdRepo = new ErpSyncRepository(db, { env: { ENVIRONMENT: 'production' } });
    await expect(
      noKeyProdRepo.createConnection({
        name: '无密钥连接',
        adapterType: 'kingdee',
        baseUrl: 'https://erp.example.com',
        credentials: { appSecret: 'abc' },
      })
    ).rejects.toThrow();

    // 验证向后兼容读取历史明文行
    const now = Date.now();
    await db
      .prepare(
        `INSERT INTO erp_connections
           (id, name, adapter_type, base_url, auth_type, credentials, config, sync_direction, enabled, created_at, updated_at)
         VALUES ('legacy-erp', '历史明文', 'kingdee', 'https://legacy.example.com', 'api_key',
                 '{"appSecret":"LEGACY-PLAIN"}', '{"webhook_secret":"LEGACY-WH"}', 'bidirectional', 1, ?, ?)`
      )
      .bind(now, now)
      .run();
    const legacyRaw = await repo.getConnectionByIdWithSecrets('legacy-erp');
    expect(legacyRaw.credentials.appSecret).toBe('LEGACY-PLAIN');
    expect(legacyRaw.config.webhook_secret).toBe('LEGACY-WH');

    // 验证 updateSyncLog 写 entity_id 与 upsertMapping 冲突原子更新
    const logId = await repo.createSyncLog({
      connectionId: created.id,
      direction: 'push',
      action: 'update',
      entityType: 'product',
      entityId: 'p-1',
    });
    await repo.updateSyncLog(logId, {
      status: 'success',
      entityId: 'p-1-updated',
      responsePayload: { ok: true },
    });
    const savedLog = await db
      .prepare('SELECT entity_id, status FROM erp_sync_logs WHERE id = ?')
      .bind(logId)
      .first();
    expect(savedLog).toEqual({ entity_id: 'p-1-updated', status: 'success' });

    await repo.upsertMapping({
      connectionId: created.id,
      entityType: 'product',
      localId: 'p-1',
      erpId: 'ERP-001',
      erpCode: 'C1',
    });
    await repo.upsertMapping({
      connectionId: created.id,
      entityType: 'product',
      localId: 'p-1',
      erpId: 'ERP-002',
      erpCode: 'C2',
    });
    const mappingCount = await db
      .prepare('SELECT COUNT(*) AS cnt FROM erp_entity_mappings WHERE connection_id = ?')
      .bind(created.id)
      .first();
    expect(mappingCount.cnt).toBe(1);
    const byLocal = await repo.getMappingsByLocalIds(created.id, 'product', ['p-1']);
    expect(byLocal.get('p-1').erpId).toBe('ERP-002');
  });

  it('P1-14: CategoryRepository enforces atomic rollback <= 99, incremental diff > 99, SQL tree counts & cycle/empty parent guard', async () => {
    const repo = new CategoryRepository(db);
    const now = Date.now();
    const root = await repo.create({ id: 'cat-root-1', name: '数码', createdAt: now });
    const child = await repo.create({
      id: 'cat-child-1',
      name: '耳机',
      parentId: root.id,
      createdAt: now,
    });

    // 空字符串 parentId 归一化为 null，且禁止将父级指向自身子孙成环
    await repo.update(child.id, { parentId: '' });
    expect((await repo.findById(child.id)).parent_id).toBeNull();
    await repo.update(child.id, { parentId: root.id });
    await expect(repo.update(root.id, { parentId: child.id })).rejects.toThrow();

    // 写入 105 个商品，验证 > 99 增量 diff 和 <= 99 原子回滚
    const productIds = [];
    for (let i = 0; i < 105; i += 1) {
      const pid = `p-cat-${i}`;
      productIds.push(pid);
      await seedProductWithVariant(db, {
        productId: pid,
        variantId: `v-cat-${i}`,
        sku: `SKU-CAT-${i}`,
      });
    }

    await repo.setProducts(child.id, productIds);
    expect(await repo.getProductIds(child.id)).toHaveLength(105);

    // 增量 diff 保留 100 个、移除 5 个
    await repo.setProducts(child.id, productIds.slice(0, 100));
    expect(await repo.getProductIds(child.id)).toHaveLength(100);

    // <= 99 项包含无效外键商品 ID -> 单 batch 原子回滚，原有 100 条关联保持完整
    await expect(repo.setProducts(child.id, [productIds[0], 'non-existent-prod'])).rejects.toThrow();
    expect(await repo.getProductIds(child.id)).toHaveLength(100);

    // 验证 SQL 聚合树计数
    const tree = await repo.getTreeWithCounts();
    const rootNode = tree.find((node) => node.id === root.id);
    expect(rootNode.children[0].product_count).toBe(100);
  });

  it('P1-15 & P2-6/9/10: dimensions replace/JSON escaping/mergeKeep, variant images soft-delete & sort, searchVariants & moving avg cost', async () => {
    const now = Date.now();
    await seedProductWithVariant(db, {
      productId: 'p-dim',
      variantId: 'v-dim-1',
      name: '维度测试商品',
      optionsValues: JSON.stringify({ '尺寸.规格': 'L[大]', 颜色: '红', 材质: '棉' }),
      stockQuantity: 5,
      onHand: 40,
      imageId: 'img-active',
    });
    await db
      .prepare(
        `INSERT INTO product_variants (id, product_id, sku, options_values, status, created_at, updated_at)
         VALUES ('v-dim-archived', 'p-dim', 'SKU-DIM-ARCH', ?, 'archived', ?, ?)`
      )
      .bind(JSON.stringify({ 颜色: '红', 材质: '棉' }), now, now)
      .run();
    // 软删除图片不应出现在 listByVariant
    await db
      .prepare(
        `INSERT INTO files (id, name, original_name, storage_key, mime_type, size, is_deleted, created_at)
         VALUES ('img-deleted', 'del.png', 'del.png', 'key/del.png', 'image/png', 100, 1, ?)`
      )
      .bind(now)
      .run();
    await db
      .prepare(
        `INSERT INTO variant_images (id, variant_id, image_id, sort_order, is_primary, created_at, updated_at)
         VALUES ('vi-deleted', 'v-dim-1', 'img-deleted', 1, 0, ?, ?)`
      )
      .bind(now, now)
      .run();

    const dimRepo = new ProductDimensionRepository(db);
    // 先创建 3 个活跃维度（达到 3 活跃维度上限）
    await syncProductCatalogDimensions({
      dimensionRepo: dimRepo,
      productId: 'p-dim',
      incomingDimensions: [
        { name: '尺寸.规格', values: ['L[大]', 'M'] },
        { name: '颜色', values: ['红'] },
        { name: '材质', values: ['棉'] },
      ],
      replaceMissing: true,
    });
    // 替换为全新的 3 个活跃维度（先归档旧维度再创建新维度，不能撞上限）
    const replaced = await syncProductCatalogDimensions({
      dimensionRepo: dimRepo,
      productId: 'p-dim',
      incomingDimensions: [
        { name: '新维度1', values: ['A'] },
        { name: '新维度2', values: ['B'] },
        { name: '新维度3', values: ['C'] },
      ],
      replaceMissing: true,
    });
    expect(replaced.filter((d) => d.status === 'active')).toHaveLength(3);

    // 验证带 `.` 与 `[` 的 JSON 路径准确归档变体（options_values 键以 dimensionId 索引）
    await db
      .prepare(`UPDATE product_variants SET options_values = ? WHERE id = 'v-dim-1'`)
      .bind(JSON.stringify({ 'dim.spec[1]': 'L[大]' }))
      .run();
    const archivedByDim = await dimRepo.archiveVariantsByDimension('p-dim', 'dim.spec[1]');
    expect(archivedByDim).toBe(1);
    const vStatus = await db
      .prepare('SELECT status FROM product_variants WHERE id = ?')
      .bind('v-dim-1')
      .first();
    expect(vStatus.status).toBe('archived');

    // 验证 VariantImageRepository 过滤已软删文件且支持添加和排序
    const imgRepo = new VariantImageRepository(db);
    const visibleImages = await imgRepo.listByVariant({
      productId: 'p-dim',
      variantId: 'v-dim-1',
    });
    expect(visibleImages.map((img) => img.image_id)).toEqual(['img-active']);

    await db
      .prepare(
        `INSERT INTO files (id, name, original_name, storage_key, mime_type, size, is_deleted, created_at)
         VALUES ('img-active-2', 'a2.png', 'a2.png', 'key/a2.png', 'image/png', 100, 0, ?)`
      )
      .bind(now)
      .run();
    await imgRepo.addImage({
      productId: 'p-dim',
      variantId: 'v-dim-1',
      imageId: 'img-active-2',
      isPrimary: false,
    });
    // CAT-09：sortImages 严格基于活跃图视图校验，传入已软删的 img-deleted 必须明确拒绝
    await expect(
      imgRepo.sortImages({
        productId: 'p-dim',
        variantId: 'v-dim-1',
        imageIds: ['img-active-2', 'img-deleted', 'img-active'],
      })
    ).rejects.toThrow(/imageIds must include each variant image exactly once/);

    await imgRepo.sortImages({
      productId: 'p-dim',
      variantId: 'v-dim-1',
      imageIds: ['img-active-2', 'img-active'],
    });
    const sortedVisible = await imgRepo.listByVariant({
      productId: 'p-dim',
      variantId: 'v-dim-1',
    });
    const sortOrderByImageId = Object.fromEntries(
      sortedVisible.map((img) => [img.image_id, img.sort_order])
    );
    expect(sortOrderByImageId).toEqual({
      'img-active-2': 0,
      'img-active': 1,
    });

    // P2-6: ProductRepository.searchVariants 使用 pv.options_values（不抛 no such column: pv.options）
    const prodRepo = new ProductRepository(db);
    await db
      .prepare(`UPDATE product_variants SET status = 'active' WHERE id = 'v-dim-1'`)
      .run();
    const foundVariants = await prodRepo.searchVariants({ search: '维度测试' });
    expect(foundVariants.items.length).toBeGreaterThanOrEqual(1);
    expect(foundVariants.items[0].variant_options).toEqual({ 'dim.spec[1]': 'L[大]' });

    // ProductVariantRepository.updateMovingAverageCost 优先读取 inventory_balances.on_hand (20) 而非 stock_quantity (5)
    // 原成本 50 * 20 = 1000，新到货 20 件总成本 2000 -> (1000 + 2000) / 40 = 75
    const variantRepo = new ProductVariantRepository(db);
    const updatedCost = await variantRepo.updateMovingAverageCost('v-dim-1', 20, 2000);
    expect(updatedCost).toBe(true);
    const costRow = await db
      .prepare('SELECT cost_price FROM product_variants WHERE id = ?')
      .bind('v-dim-1')
      .first();
    expect(costRow.cost_price).toBe(75);

    // SearchRepository.searchProducts 排除 active_variant_count = 0 的商品且对特殊字符不报错
    await seedProductWithVariant(db, {
      productId: 'p-archived-prod',
      variantId: 'v-archived-prod',
      name: '维度测试归档品',
      status: 'archived',
    });
    const searchRepo = new SearchRepository(db);
    const searchRes = await searchRepo.searchProducts('维度测试', 10);
    expect(searchRes.map((p) => p.id)).toEqual(['p-dim']);
    const specialSearch = await searchRepo.searchProducts('--- * OR', 10);
    expect(Array.isArray(specialSearch)).toBe(true);
  });

  it('P1-16: StatsRepository, SystemStatsRepository & SystemStatsProjectionRefreshService filter soft-deleted files/folders and strip share password', async () => {
    const now = Date.now();
    const statsRepo = new StatsRepository(db);
    const baseline = await statsRepo.getGlobalStats(now - 86400_000);
    await db
      .prepare(
        `INSERT INTO files (id, name, original_name, storage_key, mime_type, size, is_deleted, created_at)
         VALUES ('f-live', 'live.png', 'live.png', 'k/live', 'image/png', 1000, 0, ?),
                ('f-del', 'del.png', 'del.png', 'k/del', 'image/png', 9000, 1, ?)`
      )
      .bind(now, now)
      .run();
    await db
      .prepare(
        `INSERT INTO folders (id, name, is_public, share_token, password, is_deleted, created_at, updated_at)
         VALUES ('fld-live', '公开文件夹', 1, 'tok-live', 'secret-hash', 0, ?, ?),
                ('fld-del', '已删文件夹', 1, 'tok-del', 'secret-hash-2', 1, ?, ?)`
      )
      .bind(now, now, now, now)
      .run();

    const globalStats = await statsRepo.getGlobalStats(now - 86400_000);
    expect(globalStats.files.total).toBe(baseline.files.total + 1);
    expect(globalStats.files.totalSize).toBe(baseline.files.totalSize + 1000);
    expect(globalStats.folders.total).toBe(baseline.folders.total + 1);

    const sysStatsRepo = new SystemStatsRepository(db);
    const fileStats = await sysStatsRepo.getFileStats();
    expect(fileStats.total).toBe(1);
    expect(fileStats.totalSizeBytes).toBe(1000);

    const refreshService = new SystemStatsProjectionRefreshService(db);
    const snapshot = await refreshService.refresh(STATS_PROJECTION_SCOPES.DASHBOARD_OVERVIEW);
    const overviewData = snapshot.payload.data;
    expect(overviewData.activeSharesCount).toBe(1);
    expect(overviewData.recentShares.length).toBeGreaterThanOrEqual(1);
    const liveShare = overviewData.recentShares.find((item) => item.id === 'fld-live');
    expect(liveShare).toBeDefined();
    expect(liveShare.password).toBeUndefined();
    expect(liveShare.hasPassword).toBe(true);
  });

  it('P1-21: CommandIdempotencyRepository.takeOverStaleInFlightCommand checks request_fingerprint atomically', async () => {
    const repo = new CommandIdempotencyRepository(db, { staleMs: 60_000 });
    const staleTime = Date.now() - 120_000;
    await db
      .prepare(
        `INSERT INTO command_idempotency
           (id, command_id, scope_key, command_type, idempotency_key, request_fingerprint, status, created_at, updated_at)
         VALUES ('ci-1', 'cmd-old', 'scope-1', 'product_archive', 'key-1', 'fp-original', 'in_flight', ?, ?)`
      )
      .bind(staleTime, staleTime)
      .run();

    const persisted = await db
      .prepare('SELECT * FROM command_idempotency WHERE id = ?')
      .bind('ci-1')
      .first();
    const nowTs = Date.now();

    // 指纹不匹配不得接管（返回 null）
    const mismatched = await repo.takeOverStaleInFlightCommand({
      scopeKey: 'scope-1',
      commandType: 'product_archive',
      idempotencyKey: 'key-1',
      persisted,
      record: {
        id: 'ci-new-1',
        command_id: 'cmd-wrong',
        request_fingerprint: 'fp-other',
        status: 'in_flight',
        created_at: nowTs,
        updated_at: nowTs,
      },
    });
    expect(mismatched).toBeNull();

    // 指纹匹配成功原子接管
    const taken = await repo.takeOverStaleInFlightCommand({
      scopeKey: 'scope-1',
      commandType: 'product_archive',
      idempotencyKey: 'key-1',
      persisted,
      record: {
        id: 'ci-new-2',
        command_id: 'cmd-new',
        request_fingerprint: 'fp-original',
        status: 'in_flight',
        created_at: nowTs,
        updated_at: nowTs,
      },
    });
    expect(taken?.record?.command_id).toBe('cmd-new');
    const row = await db
      .prepare('SELECT command_id FROM command_idempotency WHERE scope_key = ?')
      .bind('scope-1')
      .first();
    expect(row.command_id).toBe('cmd-new');
  });

  it('P1-22: OutboxReplayService rejects active processing lease & email-consumer deduplicates via email_delivery_logs', async () => {
    const now = Date.now();
    await db
      .prepare(
        `INSERT INTO domain_outbox
           (id, command_id, sequence_in_command, event_type, event_version, aggregate_type, aggregate_id, correlation_id, idempotency_key, payload_json, occurred_at, created_at)
         VALUES ('evt-replay-1', 'cmd-r1', 1, 'order_created_by_sales', 1, 'order', 'ord-1', 'corr-1', 'idem-r1', '{}', ?, ?)`
      )
      .bind(now, now)
      .run();
    await db
      .prepare(
        `INSERT INTO outbox_consumer_jobs
           (id, event_id, consumer_name, status, attempt_count, available_at, leased_by, leased_until, created_at, updated_at)
         VALUES ('job-1', 'evt-replay-1', 'emailNotify', 'processing', 1, ?, 'worker-1', ?, ?, ?)`
      )
      .bind(now, now + 60_000, now, now)
      .run();

    const replayService = new OutboxReplayService(db, {
      consumers: { emailNotify: vi.fn() },
    });
    await expect(
      replayService.executeReplay({
        scopeType: 'event',
        scopeId: 'evt-replay-1',
        consumerName: 'emailNotify',
        requestedBy: 'admin',
      })
    ).rejects.toMatchObject({ statusCode: 409 });

    // OUT-05：验证 email-consumer 借助真实 email_delivery_logs 租约保护并发 sending 竞态与 sent 终态去重
    let releaseSend;
    let sendStarted;
    const sendStartedPromise = new Promise((resolve) => {
      sendStarted = resolve;
    });
    const sendOrderConfirmation = vi.fn(async () => {
      sendStarted();
      await new Promise((resolve) => {
        releaseSend = resolve;
      });
      return { success: true, status: 'sent' };
    });
    const event = {
      id: 'evt-email-dedupe-1',
      event_type: 'order_created_by_sales',
      occurred_at: now,
      payload_json: JSON.stringify({
        order_id: 'ord-1',
        order_no: 'SO-001',
        customer_email: 'buyer@example.com',
        quantity: 2,
      }),
    };
    const sharedState = {
      services: {
        EmailService: { sendOrderConfirmation },
      },
    };

    // 第 1 路抢占 sending 租约进入发送中，第 2 路并发介入必须抛带 nextRetryAt 的冲突错（禁止误标 published 丢邮件）
    const firstPromise = emailNotifyOutboxEvent({ db, env: { DB: db }, event, state: sharedState });
    await sendStartedPromise;

    await expect(
      emailNotifyOutboxEvent({ db, env: { DB: db }, event, state: sharedState })
    ).rejects.toMatchObject({
      nextRetryAt: expect.any(Number),
    });

    releaseSend();
    const firstRes = await firstPromise;
    expect(firstRes).toEqual(expect.objectContaining({ success: true, status: 'sent' }));
    expect(sendOrderConfirmation).toHaveBeenCalledTimes(1);

    // sent 终态落定后，二次重放直接命中去重返回 duplicate: true 且不再二次发信
    const replayRes = await emailNotifyOutboxEvent({ db, env: { DB: db }, event, state: sharedState });
    expect(replayRes).toEqual(expect.objectContaining({ duplicate: true, skipped: true }));
    expect(sendOrderConfirmation).toHaveBeenCalledTimes(1);
  });

  it('P1-23: visual-index-consumer handles product_ids, skips "products", isolates non-sellable product_categories & chunks > 100 products', async () => {
    const now = Date.now();
    const nonSellableCatId = NON_SELLABLE_CATEGORY_IDS[0];
    await db
      .prepare(`INSERT OR IGNORE INTO categories (id, name, sort_order, created_at) VALUES (?, '专柜非卖品', 0, ?)`)
      .bind(nonSellableCatId, now)
      .run();

    const ids = [];
    for (let i = 0; i < 105; i += 1) {
      const pid = `p-vis-${i}`;
      ids.push(pid);
      await seedProductWithVariant(db, {
        productId: pid,
        variantId: `v-vis-${i}`,
        sku: `SKU-VIS-${i}`,
        imageId: `img-vis-${i}`,
      });
    }
    // 将最后一个商品通过多对多挂到非卖品分类
    await db
      .prepare(`INSERT INTO product_categories (product_id, category_id) VALUES (?, ?)`)
      .bind('p-vis-104', nonSellableCatId)
      .run();

    await markVisualIndexDirty({
      db,
      env: { DB: db },
      event: {
        event_type: 'product_updated',
        aggregate_id: 'products',
        payload_json: JSON.stringify({ product_ids: ['products', ...ids] }),
      },
    });

    const pendingCount = await db
      .prepare(`SELECT COUNT(*) AS cnt FROM product_image_embeddings WHERE status = 'pending'`)
      .first();
    expect(pendingCount.cnt).toBe(104);
  });

  it('P1-24 & P2-8: notifications isolation+composite cursor, customer FTS5+LIKE & tag SSOT, price_rules RETURNING *, audit-logs ordering & telemetry-writer chunking', async () => {
    // 1) NotificationRepository: 首次轮询不泄漏 sales + 返回 receiver/orderId + 同毫秒复合游标不漏推
    const notifRepo = new NotificationRepository(db);
    const sameTs = 1770000000000;
    await db
      .prepare(
        `INSERT INTO notifications (id, type, title, content, link, is_read, receiver, salesperson_id, order_id, created_at)
         VALUES ('n-a1', 'order', 'Admin 1', '', '', 0, 'admin', NULL, 'ord-1', ?),
                ('n-a2', 'order', 'Admin 2', '', '', 0, 'admin', NULL, 'ord-2', ?),
                ('n-s1', 'order', 'Sales Only', '', '', 0, 'sales', 'sp-1', 'ord-3', ?)`
      )
      .bind(sameTs, sameTs, sameTs + 1000)
      .run();

    const firstPoll = await notifRepo.pollForAdmin({ lastId: null, limit: 10 });
    expect(firstPoll.newNotifications.map((n) => n.id)).toEqual(['n-a2', 'n-a1']);
    expect(firstPoll.newNotifications.every((n) => n.receiver === 'admin')).toBe(true);
    expect(firstPoll.newNotifications[0].orderId).toBe('ord-2');

    const incrementalPoll = await notifRepo.pollForAdmin({ lastId: 'n-a1', limit: 10 });
    expect(incrementalPoll.newNotifications.map((n) => n.id)).toEqual(['n-a2']);

    // 2) CustomerRepository + customers.js: FTS5+LIKE (含 "---" / "OR" / 中文子串), tag SSOT, strict SQL import
    const custRepo = new CustomerRepository(db);
    const alice = await custRepo.create({
      name: '张三明',
      phone: '13800005678',
      company: '星辰科技',
      tags: ['老客户'],
    });
    await custRepo.create({
      name: '李四',
      phone: '13900001111',
      company: '远航贸易',
      tags: [],
    });

    const dashSearch = await custRepo.list({ search: '---' });
    expect(dashSearch.results).toHaveLength(0);
    const orSearch = await custRepo.list({ search: 'OR' });
    expect(orSearch.results).toHaveLength(0);
    const cjkSubSearch = await custRepo.list({ search: '三明' });
    expect(cjkSubSearch.results.map((c) => c.id)).toEqual([alice.id]);
    const phoneSuffixSearch = await custRepo.list({ search: '5678' });
    expect(phoneSuffixSearch.results.map((c) => c.id)).toEqual([alice.id]);

    // 连续/批量打标保持 customer_tags 与 customers.tags 一致且互不覆盖
    await custRepo.addTag(alice.id, 'VIP');
    await custRepo.addTagBatch([alice.id], '大客户');
    const aliceAfterTag = await custRepo.findById(alice.id);
    const aliceTagRows = await custRepo.getTags(alice.id);
    expect(aliceAfterTag.tags).toEqual(expect.arrayContaining(['老客户', 'VIP', '大客户']));
    expect(aliceTagRows.map((t) => t.name)).toEqual(
      expect.arrayContaining(['老客户', 'VIP', '大客户'])
    );

    // 验证 customers.js POST /import/confirm 在 strict SQLite 下无 "" 报错并同步 customer_tags
    const app = new Hono();
    app.use('/api/manage/customers/*', async (c, next) => {
      c.set('user', { id: 'admin-1', name: 'Admin', role: 'admin' });
      await next();
    });
    app.route('/api/manage/customers', customersApp);
    const importRes = await app.request(
      'http://localhost/api/manage/customers/import/confirm',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rows: [
            { name: '导入客户A', phone: '13600009999', company: '新公司', tags: ['导入标签'] },
            { name: '张三明重复', phone: '13800005678', company: '其他公司' },
          ],
        }),
      },
      { DB: db }
    );
    expect(importRes.status).toBe(200);
    const importBody = await importRes.json();
    expect(importBody.data).toEqual({ imported: 1, skipped: 1, total: 2 });
    const importedTags = await db
      .prepare(`SELECT tag_name FROM customer_tags WHERE tag_name = '导入标签'`)
      .all();
    expect(importedTags.results).toHaveLength(1);

    // 3) PriceRuleRepository: upsert / upsertBatch RETURNING * 返回真实持久化原 ID
    await seedProductWithVariant(db, {
      productId: 'p-price',
      variantId: 'v-price',
      sku: 'SKU-PRICE',
    });
    const priceRepo = new PriceRuleRepository(db);
    const createdRule = await priceRepo.upsert('v-price', 'retail', 120);
    const updatedRule = await priceRepo.upsert('v-price', 'retail', 150);
    expect(updatedRule.id).toBe(createdRule.id);
    expect(updatedRule.price).toBe(150);

    const batchUpdated = await priceRepo.upsertBatch([
      { variantId: 'v-price', priceType: 'retail', price: 180 },
      { variantId: 'v-price', priceType: 'wholesale', price: 140 },
    ]);
    expect(batchUpdated[0].id).toBe(createdRule.id);
    expect(batchUpdated[0].price).toBe(180);
    expect(batchUpdated[1].price_type).toBe('wholesale');

    // 4) AuditLogRepository: export 同时间戳按 id DESC 稳定排序 + 拒绝 NaN
    const auditRepo = new AuditLogRepository(db);
    await db
      .prepare(
        `INSERT INTO audit_logs (id, action, target_type, domain, created_at)
         VALUES ('aud-1', 'a.one', 'order', 'orders', 5000),
                ('aud-2', 'a.two', 'order', 'orders', 5000)`
      )
      .run();
    const exportedLogs = await auditRepo.export({}, 10);
    expect(exportedLogs.map((r) => r.id)).toEqual(['aud-2', 'aud-1']);
    await expect(auditRepo.list({ start: 'not-a-number' })).rejects.toThrow();

    // 5) AI TelemetryWriter: > 100 spans 自动分块 + 独立容错确保 usageDaily 落库
    const writer = createAITelemetryWriter({ db });
    const spans = Array.from({ length: 115 }, (_, idx) => ({
      requestId: 'req-real-1',
      spanType: `span_${idx}`,
      status: 'completed',
    }));
    await writer.writeAll({
      trace: { requestId: 'req-real-1', traceId: 'tr-1', finalStatus: 'completed' },
      spans,
      usageDaily: {
        usageDate: '2026-12-12',
        userId: 'admin-1',
        requestCount: 1,
        estimatedTokens: 300,
      },
    });
    const spanCount = await db
      .prepare(`SELECT COUNT(*) AS cnt FROM ai_request_spans WHERE request_id = 'req-real-1'`)
      .first();
    expect(spanCount.cnt).toBe(115);
    const usageRow = await db
      .prepare(
        `SELECT request_count, estimated_tokens FROM ai_request_usage_daily WHERE usage_date = '2026-12-12' AND user_id = 'admin-1'`
      )
      .first();
    expect(usageRow).toEqual({ request_count: 1, estimated_tokens: 300 });
  });
});
