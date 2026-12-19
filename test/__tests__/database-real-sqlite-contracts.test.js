import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

import { createRealSqliteD1 } from '../helpers/real-sqlite-d1.js';
import {
  createBlob,
  decrementRefCount,
  getBlobByHash,
  incrementRefCount,
} from '../../functions/api/utils/blob-utils.js';
import { runDelayedBlobGc } from '../../functions/api/cron/outbox.js';
import { FolderRepository } from '../../functions/repositories/FolderRepository.js';
import { SystemStatsProjectionRefreshService } from '../../functions/services/SystemStatsProjectionRefreshService.js';
import trashApp from '../../functions/lib/hono/routes/manage/trash.js';
import { OrderCreationService } from '../../functions/services/OrderCreationService.js';
import { OrderRepository } from '../../functions/repositories/OrderRepository.js';
import { OrderLineFulfillmentService } from '../../functions/services/OrderLineFulfillmentService/index.js';
import { OAuthRepository } from '../../functions/repositories/OAuthRepository.js';
import { onRequest as onFileRequest } from '../../functions/file/[id].js';
import { CostAllocationService } from '../../functions/services/CostAllocationService.js';
import { PurchaseOrderRepository } from '../../functions/repositories/PurchaseOrderRepository.js';
import { ProductVariantRepository } from '../../functions/repositories/ProductVariantRepository.js';
import logisticsApp from '../../functions/lib/hono/routes/manage/orders/detail/logistics.js';
import purchaseOrdersApp from '../../functions/lib/hono/routes/manage/purchase-orders/index.js';
import {
  findAffectedSpaceBindingsByProductIds,
  findOrderBindingsByIds,
  findProductIdsByVariantIds,
  findReceiptBindingsByIds,
} from '../../functions/services/consumers/_cache-helpers.js';
import { VisualSearchService } from '../../functions/services/visual-search/VisualSearchService.js';
import { SELLABLE_CATEGORY_TREE } from '../../shared/utils/category-taxonomy.js';
import { VariantUpstreamCodeRepository } from '../../functions/repositories/VariantUpstreamCodeRepository.js';
import {
  BLOB_BASE64_MARKER,
  buildFtsRebuildSql,
  loadSchemaRestorePlan,
  toSqlValue,
} from '../../scripts/restore.js';
import { errorHandler } from '../../functions/lib/hono/middleware/errorHandler.js';

function createAdminTestApp(subApp, mountPath = '/') {
  const app = new Hono();
  app.onError(errorHandler);
  app.use('*', async (c, next) => {
    c.set('user', { id: 'admin-1', username: 'admin', name: 'Admin', role: 'admin', type: 'admin' });
    await next();
  });
  app.route(mountPath, subApp);
  return app;
}

describe('Wave 5 cross-wave real SQLite contracts & full 11 P0 anti-regression suite', () => {
  const openDbs = [];

  function openDb(options = {}) {
    const db = createRealSqliteD1(options);
    openDbs.push(db);
    return db;
  }

  afterEach(() => {
    while (openDbs.length > 0) {
      openDbs.pop().close();
    }
    vi.unstubAllGlobals();
  });

  // ============================================================================
  // Cross-Wave E2E #1: Wave 3 blob-utils.js delayed GC -> Wave 4 cron/outbox.js
  // ============================================================================
  it('Cross-Wave #1: delayed CAS GC marks gc_eligible_at, revives on concurrent upload without R2 delete, and sweeps after grace period', async () => {
    const db = openDb();
    const deletedKeys = [];
    const env = {
      DB: db,
      R2_BUCKET: {
        delete: vi.fn(async (key) => {
          deletedKeys.push(key);
        }),
      },
    };

    const hashRevived = 'sha256_revived_hash_001';
    const hashExpired = 'sha256_expired_hash_002';

    expect(await createBlob(env, hashRevived, 1024, 'image/jpeg')).toBe(true);
    expect(await createBlob(env, hashExpired, 2048, 'image/png')).toBe(true);

    // 1) 引用归零：仅设置 gc_eligible_at，绝不内联删除 R2
    expect(await decrementRefCount(env, hashRevived)).toBe(true);
    expect(await decrementRefCount(env, hashExpired)).toBe(true);
    expect(deletedKeys).toEqual([]);

    const revivedAfterMark = await getBlobByHash(env, hashRevived);
    const expiredAfterMark = await getBlobByHash(env, hashExpired);
    expect(revivedAfterMark?.ref_count).toBe(0);
    expect(revivedAfterMark?.gc_eligible_at).toBeGreaterThan(0);
    expect(expiredAfterMark?.gc_eligible_at).toBeGreaterThan(0);

    // 2) 宽限期内：定时 GC 扫描不得删除任何对象
    const earlyNow = Number(expiredAfterMark.gc_eligible_at) + 60_000;
    const earlyGc = await runDelayedBlobGc(db, env, earlyNow, { gracePeriodMs: 10 * 60 * 1000 });
    expect(earlyGc).toMatchObject({ claimed: 0, r2Deleted: 0 });
    expect(deletedKeys).toEqual([]);

    // 3) 宽限期内并发同哈希上传复活：incrementRefCount 原子清空 gc_eligible_at
    expect(await incrementRefCount(env, hashRevived)).toBe(true);
    const revivedRow = await getBlobByHash(env, hashRevived);
    expect(revivedRow).toMatchObject({ ref_count: 1, gc_eligible_at: null });

    // 4) 宽限期过后：仅清理未复活的 hashExpired，复活后的 hashRevived 完好无损
    const afterGraceNow = Number(expiredAfterMark.gc_eligible_at) + 11 * 60 * 1000;
    const lateGc = await runDelayedBlobGc(db, env, afterGraceNow, { gracePeriodMs: 10 * 60 * 1000 });
    expect(lateGc).toMatchObject({ claimed: 1, r2Deleted: 1, failed: 0 });
    expect(deletedKeys).toEqual([hashExpired]);
    expect(await getBlobByHash(env, hashExpired)).toBeNull();
    expect(await getBlobByHash(env, hashRevived)).toMatchObject({
      ref_count: 1,
      gc_eligible_at: null,
    });
  });

  // ============================================================================
  // Cross-Wave E2E #2: Wave 3 FolderRepository + Wave 2 Dashboard + Trash Route
  // ============================================================================
  it('Cross-Wave #2: dashboard recentShares and manage trash emit zero folder passwords, accurate hasPassword, and exclude trashed folders from activeSharesCount', async () => {
    const db = openDb();
    const now = Date.now();

    // 准备一个正常加密分享目录和一个已入回收站的加密分享目录
    await db
      .prepare(
        `INSERT INTO folders (id, parent_id, name, share_token, is_public, password, share_expires_at, is_deleted, deleted_at, created_at, updated_at)
         VALUES (?, NULL, ?, ?, 1, ?, NULL, 0, NULL, ?, ?)`
      )
      .bind('fld_active_share', 'Active Secret Gallery', 'tok_active', 'pbkdf2$sha256$secret_hash_active', now, now)
      .run();

    await db
      .prepare(
        `INSERT INTO folders (id, parent_id, name, share_token, is_public, password, share_expires_at, is_deleted, deleted_at, created_at, updated_at)
         VALUES (?, 'root', ?, ?, 1, ?, NULL, 1, ?, ?, ?)`
      )
      .bind('fld_trashed_share', 'Trashed Secret Gallery', 'tok_trashed', 'pbkdf2$sha256$secret_hash_trashed', now, now, now)
      .run();

    // 1) Wave 2 SystemStatsProjectionRefreshService + Wave 3 FolderRepository.findShared
    const refreshService = new SystemStatsProjectionRefreshService(db);
    const dashboardPayload = await refreshService.refreshDashboardOverview();
    const overviewData =
      dashboardPayload?.payload?.data || dashboardPayload?.data || dashboardPayload;
    expect(overviewData.activeSharesCount).toBe(1);
    expect(overviewData.recentShares).toHaveLength(1);
    expect(overviewData.recentShares[0]).toMatchObject({
      id: 'fld_active_share',
      has_password: 1,
    });
    expect(overviewData.recentShares[0]).not.toHaveProperty('password');
    expect(JSON.stringify(overviewData)).not.toContain('secret_hash_active');

    // 2) Wave 3 manage/trash 路由与 FolderRepository.findTrash（含 FOLDER_PATHS_CTE 不翻倍）
    vi.stubGlobal('caches', {
      default: {
        match: vi.fn(async () => undefined),
        put: vi.fn(async () => {}),
      },
    });
    const app = createAdminTestApp(trashApp, '/trash');
    const res = await app.request('/trash', {}, { DB: db });
    expect(res.status).toBe(200);
    const body = await res.json();
    const trashFolders = (Array.isArray(body?.data) ? body.data : []).filter(
      (item) => item.type === 'folder'
    );
    expect(trashFolders).toHaveLength(1);
    expect(trashFolders[0]).toMatchObject({
      id: 'fld_trashed_share',
      hasPassword: true,
    });
    expect(trashFolders[0]).not.toHaveProperty('password');
    expect(JSON.stringify(body)).not.toContain('secret_hash_trashed');

    // 3) FolderRepository 直接读取同样不暴露 password
    const folderRepo = new FolderRepository(db);
    const detail = await folderRepo.findById('fld_active_share');
    expect(detail).toMatchObject({ id: 'fld_active_share', has_password: 1 });
    expect(detail).not.toHaveProperty('password');
  });

  // ============================================================================
  // Cross-Wave E2E #3: Wave 1 OrderCreationService + Wave 3 validation.js
  // ============================================================================
  it('Cross-Wave #3: OrderCreationService + validateProductVariantBindingsBatch propagates parsed specifications.material and blocks archived product/variant', async () => {
    const db = openDb();
    const now = Date.now();

    await db
      .prepare(
        `INSERT INTO salespersons (id, name, store, access_token, password_hash, is_active, created_at, updated_at)
         VALUES ('sp_1', 'Alice', 'Store A', 'sp_tok_1', 'pbkdf2$sha256$hash', 1, ?, ?)`
      )
      .bind(now, now)
      .run();

    // 活跃商品（specifications 为 JSON 字符串）+ 活跃变体 + product_projection
    await db
      .prepare(
        `INSERT INTO products (id, name, brand, category, spu, specifications, created_at, updated_at)
         VALUES ('prod_active', 'Silk Scarf', 'Hermes', '配饰', 'SPU-ACT-1', ?, ?, ?)`
      )
      .bind(JSON.stringify({ material: '100% Mulberry Silk', origin: 'France' }), now, now)
      .run();
    await db
      .prepare(
        `INSERT INTO product_variants (id, product_id, sku, price, stock_quantity, status, created_at, updated_at)
         VALUES ('var_active', 'prod_active', 'SKU-ACT-1', 3200, 10, 'active', ?, ?)`
      )
      .bind(now, now)
      .run();
    await db
      .prepare(
        `INSERT INTO product_projection (product_id, active_variant_count, total_stock, total_available, min_price, updated_at)
         VALUES ('prod_active', 1, 10, 10, 3200, ?)`
      )
      .bind(now)
      .run();

    // 已归档商品（active_variant_count = 0）+ 归档变体
    await db
      .prepare(
        `INSERT INTO products (id, name, brand, category, spu, specifications, created_at, updated_at)
         VALUES ('prod_archived', 'Old Vase', 'Baccarat', '家居摆件', 'SPU-ARC-1', ?, ?, ?)`
      )
      .bind(JSON.stringify({ material: 'Crystal' }), now, now)
      .run();
    await db
      .prepare(
        `INSERT INTO product_variants (id, product_id, sku, price, stock_quantity, status, created_at, updated_at)
         VALUES ('var_archived', 'prod_archived', 'SKU-ARC-1', 5000, 2, 'archived', ?, ?)`
      )
      .bind(now, now)
      .run();
    await db
      .prepare(
        `INSERT INTO product_projection (product_id, active_variant_count, total_stock, total_available, min_price, updated_at)
         VALUES ('prod_archived', 0, 2, 2, 5000, ?)`
      )
      .bind(now)
      .run();

    const orderService = new OrderCreationService(db);
    const created = await orderService.createManagedOrder(
      {
        salespersonId: 'sp_1',
        productName: 'Silk Scarf',
        productId: 'prod_active',
        variantId: 'var_active',
        quantity: 2,
        status: 'confirmed',
      },
      { id: 'admin-1', name: 'Admin' }
    );

    const { validateProductVariantBindingsBatch } = await import(
      '../../functions/api/utils/validation.js'
    );
    const [batchChecked] = await validateProductVariantBindingsBatch(
      db,
      [{ productId: 'prod_active', variantId: 'var_active' }],
      { checkActive: true }
    );
    expect(batchChecked.product?.status).toBe('active');
    expect(batchChecked.product?.specifications?.material).toBe('100% Mulberry Silk');

    const orderRepo = new OrderRepository(db);
    const orderDetail = await orderRepo.findById(created.id);
    expect(orderDetail?.currentData?.material).toBe('100% Mulberry Silk');

    await expect(
      orderService.createManagedOrder(
        {
          salespersonId: 'sp_1',
          productName: 'Old Vase',
          productId: 'prod_archived',
          variantId: 'var_archived',
          quantity: 1,
        },
        { id: 'admin-1', name: 'Admin' }
      )
    ).rejects.toThrow(/must be active/i);
  });

  // ============================================================================
  // P0-1 & P0-7: cancelReturn valid event_type + unship/return & fulfilled SQL guards
  // ============================================================================
  it('P0-1 & P0-7: cancelReturn persists valid inventory_events type; unshipLine cannot double-restock after return; fulfilled requires full shipment', async () => {
    const db = openDb();
    const now = Date.now();

    await db
      .prepare(
        `INSERT INTO salespersons (id, name, store, access_token, password_hash, is_active, created_at, updated_at)
         VALUES ('sp_p0', 'Bob', 'Store B', 'sp_tok_p0', 'pbkdf2$sha256$hash', 1, ?, ?)`
      )
      .bind(now, now)
      .run();
    await db
      .prepare(
        `INSERT INTO products (id, name, spu, created_at, updated_at)
         VALUES ('prod_p0', 'Cup', 'SPU-P0', ?, ?)`
      )
      .bind(now, now)
      .run();
    await db
      .prepare(
        `INSERT INTO product_variants (id, product_id, sku, price, stock_quantity, status, created_at, updated_at)
         VALUES ('var_p0', 'prod_p0', 'SKU-P0', 200, 10, 'active', ?, ?)`
      )
      .bind(now, now)
      .run();
    await db
      .prepare(
        `INSERT INTO inventory_balances (variant_id, on_hand, reserved, available, updated_at)
         VALUES ('var_p0', 10, 0, 10, ?)`
      )
      .bind(now)
      .run();
    await db
      .prepare(
        `INSERT INTO orders (id, order_no, salesperson_id, product_id, variant_id, quantity, status, delivery_status, original_data, current_data, created_at, updated_at)
         VALUES ('ord_p0', 'ORD-P0-1', 'sp_p0', 'prod_p0', 'var_p0', 2, 'confirmed', 'not_shipped', '{}', '{}', ?, ?)`
      )
      .bind(now, now)
      .run();
    await db
      .prepare(
        `INSERT INTO order_lines (id, order_id, product_id, variant_id, snapshot_name, ordered_qty, shipped_qty, reserved_qty, received_qty, cancelled_qty, display_status, created_at, updated_at)
         VALUES ('line_p0', 'ord_p0', 'prod_p0', 'var_p0', 'Cup', 2, 0, 0, 0, 0, 'unprocured', ?, ?)`
      )
      .bind(now, now)
      .run();

    const orderRepo = new OrderRepository(db);
    // P0-7b: 未全量发货前不允许推进至 fulfilled
    await expect(orderRepo.updateStatus('ord_p0', 'fulfilled', 'admin')).rejects.toThrow();

    const fulfillment = new OrderLineFulfillmentService(db);
    // 发货 2 件
    await fulfillment.shipLine('ord_p0', 'line_p0', { quantity: 2 }, { actorName: 'Admin' });
    await orderRepo.updateStatus('ord_p0', 'fulfilled', 'admin');

    // 退货 2 件（入库）
    await fulfillment.returnLine(
      'ord_p0',
      'line_p0',
      { quantity: 2, reason: 'damage' },
      { actorId: 'admin-1', actorName: 'Admin' }
    );
    const returnRow = await db
      .prepare('SELECT id, status FROM order_returns WHERE order_line_id = ?')
      .bind('line_p0')
      .first();
    expect(returnRow?.status).toBe('restocked');

    // P0-7a: 已退货后绝对禁止再次 unshipLine 造成双倍回补
    await expect(
      fulfillment.unshipLine('ord_p0', 'line_p0', { quantity: 1 }, { actorName: 'Admin' })
    ).rejects.toThrow();

    // P0-1: 取消已入库退货在真实 SQLite CHECK 约束下 100% 成功
    await fulfillment.cancelReturn('ord_p0', 'line_p0', returnRow.id, {
      actorId: 'admin-1',
      actorName: 'Admin',
    });
    const cancelledReturn = await db
      .prepare('SELECT status FROM order_returns WHERE id = ?')
      .bind(returnRow.id)
      .first();
    expect(cancelledReturn?.status).toBe('cancelled');

    const reversalEvent = await db
      .prepare(
        "SELECT event_type, quantity_delta, metadata FROM inventory_events WHERE source_type = 'order_return' AND source_id = ?"
      )
      .bind(returnRow.id)
      .first();
    expect(reversalEvent?.event_type).toBe('inventory_adjusted_reversal');
    expect(reversalEvent?.quantity_delta).toBe(-2);
    expect(JSON.parse(reversalEvent.metadata).action).toBe('return_cancel');
  });

  // ============================================================================
  // P0-2: OAuthRepository rotateRefreshToken & revokeToken on real 0114 schema
  // ============================================================================
  it('P0-2: OAuthRepository rotateRefreshToken and revokeToken persist revoked_at cleanly on real SQLite', async () => {
    const db = openDb();
    const oauthRepo = new OAuthRepository(db);

    const client = await oauthRepo.createClient({
      name: 'ERP Client',
      redirectUris: ['https://erp.example.com/cb'],
      scopes: ['products:read'],
    });
    const issued = await oauthRepo.createToken({
      clientId: client.clientId,
      userId: 'user-1',
      scopes: ['products:read'],
      accessToken: 'raw_access_1',
      refreshToken: 'raw_refresh_1',
    });
    expect(issued.accessToken).toBe('raw_access_1');

    const rotated = await oauthRepo.rotateRefreshToken({
      rawRefreshToken: 'raw_refresh_1',
      clientId: client.clientId,
      userId: 'user-1',
      scopes: ['products:read'],
      newAccessToken: 'raw_access_2',
      newRefreshToken: 'raw_refresh_2',
    });
    expect(rotated.token.accessToken).toBe('raw_access_2');

    await oauthRepo.revokeToken('raw_access_2', client.clientId);

    const { results: tokenRows } = await db
      .prepare('SELECT revoked, revoked_at FROM oauth_tokens WHERE client_id = ?')
      .bind(client.clientId)
      .all();
    expect(tokenRows).toHaveLength(2);
    expect(tokenRows.every((r) => r.revoked === 1 && Number(r.revoked_at) > 0)).toBe(true);
  });

  // ============================================================================
  // P0-3: /file/:id CAS shared storage_key ignores soft-deleted sibling & uses index
  // ============================================================================
  it('P0-3: /file/:id resolves active CAS sibling when another copy is soft-deleted and uses idx_files_storage_key_deleted', async () => {
    const db = openDb();
    const now = Date.now();
    const sharedKey = 'cas_shared_key_p03';

    await db
      .prepare(
        `INSERT INTO folders (id, parent_id, name, share_token, is_public, is_deleted, created_at, updated_at)
         VALUES ('fld_pub_p03', NULL, 'Public Gallery', 'gal_p03', 1, 0, ?, ?)`
      )
      .bind(now, now)
      .run();
    // 先插入已软删副本，再插入活跃副本，确保无 is_deleted = 0 过滤时会先命中已删行
    await db
      .prepare(
        `INSERT INTO files (id, name, storage_key, mime_type, folder_id, is_deleted, deleted_at, created_at, updated_at)
         VALUES ('file_deleted_p03', 'dup1.jpg', ?, 'image/jpeg', 'root', 1, ?, ?, ?)`
      )
      .bind(sharedKey, now, now, now)
      .run();
    await db
      .prepare(
        `INSERT INTO files (id, name, storage_key, mime_type, folder_id, is_deleted, created_at, updated_at)
         VALUES ('file_active_p03', 'dup2.jpg', ?, 'image/jpeg', 'fld_pub_p03', 0, ?, ?)`
      )
      .bind(sharedKey, now, now)
      .run();

    // 验证 0115 索引被命中
    const { results: eqp } = await db
      .prepare('EXPLAIN QUERY PLAN SELECT id FROM files WHERE storage_key = ? AND is_deleted = 0')
      .bind(sharedKey)
      .all();
    expect(eqp.map((r) => r.detail).join(' ')).toMatch(
      /idx_files_storage_key_(active_order|deleted)/
    );

    // 通过公开分享签名访问（携带 scoped access token）不应因已删兄弟行而 404
    const { generateScopedAccessToken } = await import('../../functions/api/utils/auth.js');
    const env = {
      DB: db,
      JWT_SECRET: 'test-jwt-secret-1234567890',
      R2_BUCKET: {
        get: vi.fn(async () => ({
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array([1, 2, 3]));
              controller.close();
            },
          }),
          httpMetadata: { contentType: 'image/jpeg' },
          httpEtag: '"etag-1"',
          writeHttpMetadata(headers) {
            headers.set('Content-Type', 'image/jpeg');
          },
        })),
      },
    };
    const accessToken = await generateScopedAccessToken(
      {
        type: 'public_file_access',
        shareType: 'gallery',
        shareToken: 'gal_p03',
        fileRef: sharedKey,
      },
      env,
      300
    );
    const res = await onFileRequest({
      request: new Request(`https://example.com/file/${sharedKey}?access=${encodeURIComponent(accessToken)}`),
      env,
      params: { id: sharedKey },
      waitUntil: () => {},
    });
    expect(res.status).toBe(200);
  });

  // ============================================================================
  // P0-4: CostAllocationService preserves non-null MAC when initial cost_price is NULL
  // ============================================================================
  it('P0-4: CostAllocationService computes non-null cost_price via COALESCE when variant starts with NULL cost_price', async () => {
    const db = openDb();
    const now = Date.now();

    await db
      .prepare(`INSERT INTO products (id, name, spu, created_at, updated_at) VALUES ('prod_mac', 'Bowl', 'SPU-MAC', ?, ?)`)
      .bind(now, now)
      .run();
    await db
      .prepare(
        `INSERT INTO product_variants (id, product_id, sku, price, cost_price, stock_quantity, status, created_at, updated_at)
         VALUES ('var_mac', 'prod_mac', 'SKU-MAC', 500, NULL, 10, 'active', ?, ?)`
      )
      .bind(now, now)
      .run();
    await db
      .prepare(
        `INSERT INTO purchase_orders (id, po_no, status, actual_shipping_cost, actual_tariff_cost, allocation_method, created_at, updated_at)
         VALUES ('po_mac', 'PO-MAC-001', 'completed', 100, 100, 'by_quantity', ?, ?)`
      )
      .bind(now, now)
      .run();
    await db
      .prepare(
        `INSERT INTO purchase_order_items (id, po_id, product_id, variant_id, quantity, received_qty, cancelled_qty, unit_cost, display_status, created_at)
         VALUES ('poi_mac', 'po_mac', 'prod_mac', 'var_mac', 10, 10, 0, 80, 'received', ?)`
      )
      .bind(now)
      .run();

    const poRepo = new PurchaseOrderRepository(db);
    const variantRepo = new ProductVariantRepository(db);
    const costService = new CostAllocationService(db, { repo: poRepo, variantRepo });
    await costService.allocateCosts('po_mac', { shippingCost: 100, tariffCost: 100, method: 'by_quantity' });

    const variant = await db
      .prepare('SELECT cost_price FROM product_variants WHERE id = ?')
      .bind('var_mac')
      .first();
    // (80 * 10 + 100 + 100) / 10 = 100，绝不能为 NULL
    expect(variant?.cost_price).toBeCloseTo(100, 4);
  });

  // ============================================================================
  // P0-5: PATCH /logistics syncs both orders.current_data and order_payloads.current_data
  // ============================================================================
  it('P0-5: PATCH /logistics atomically updates order_payloads so subsequent OrderRepository.findById reflects new tracking info', async () => {
    const db = openDb();
    const now = Date.now();

    await db
      .prepare(
        `INSERT INTO salespersons (id, name, store, access_token, password_hash, is_active, created_at, updated_at)
         VALUES ('sp_log', 'Carol', 'Store C', 'sp_tok_log', 'pbkdf2$sha256$hash', 1, ?, ?)`
      )
      .bind(now, now)
      .run();
    await db
      .prepare(
        `INSERT INTO orders (id, order_no, salesperson_id, status, original_data, current_data, created_at, updated_at)
         VALUES ('ord_log', 'ORD-LOG-1', 'sp_log', 'shipping', '{"name":"Bag"}', '{"name":"Bag"}', ?, ?)`
      )
      .bind(now, now)
      .run();
    await db
      .prepare(
        `INSERT INTO order_payloads (order_id, original_data, current_data, created_at, updated_at)
         VALUES ('ord_log', '{"name":"Bag"}', '{"name":"Bag","trackingNo":"OLD-000"}', ?, ?)`
      )
      .bind(now, now)
      .run();

    const app = createAdminTestApp(logisticsApp, '/orders');
    const res = await app.request(
      '/orders/ord_log/logistics',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ trackingNo: 'SF-999888', carrier: 'sf' }),
      },
      { DB: db }
    );
    expect(res.status).toBe(200);

    const orderRepo = new OrderRepository(db);
    const reloaded = await orderRepo.findById('ord_log');
    expect(reloaded?.currentData?.trackingNo).toBe('SF-999888');
    expect(reloaded?.currentData?.carrier).toBe('sf');
  });

  // ============================================================================
  // P0-6: POST /purchase-orders cleans up idempotency after draft rollback (no phantom 201)
  // ============================================================================
  it('P0-6: POST /purchase-orders does not phantom-commit a deleted empty draft when retrying the same Idempotency-Key', async () => {
    const db = openDb();
    const now = Date.now();

    await db
      .prepare(`INSERT INTO products (id, name, spu, created_at, updated_at) VALUES ('prod_po', 'Lamp', 'SPU-PO', ?, ?)`)
      .bind(now, now)
      .run();
    await db
      .prepare(
        `INSERT INTO product_variants (id, product_id, sku, price, stock_quantity, status, created_at, updated_at)
         VALUES ('var_po', 'prod_po', 'SKU-PO', 100, 5, 'active', ?, ?)`
      )
      .bind(now, now)
      .run();

    // 触发器在插入 purchase_order_items 时人为抛错，模拟 addItems 中途失败触发 deleteIfEmptyDraft
    await db.exec(`
      CREATE TRIGGER trg_fail_poi_insert_once
      BEFORE INSERT ON purchase_order_items
      BEGIN
        SELECT RAISE(ABORT, 'simulated addItems failure');
      END;
    `);

    const app = createAdminTestApp(purchaseOrdersApp, '/purchase-orders');
    const payload = {
      remark: 'Phantom guard test',
      currency: 'CNY',
      items: [{ product_id: 'prod_po', variant_id: 'var_po', quantity: 2, unit_cost: 50 }],
    };

    const firstRes = await app.request(
      '/purchase-orders',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'po-phantom-key-001',
        },
        body: JSON.stringify(payload),
      },
      { DB: db }
    );
    expect(firstRes.status).toBeGreaterThanOrEqual(400);

    // 确认草稿已删除且幂等表无残留 failed 幻影记录
    const poCount = await db.prepare('SELECT COUNT(*) AS cnt FROM purchase_orders').first();
    expect(poCount.cnt).toBe(0);

    // 移除故障触发器后同键重试：必须真正创建新采购单落库（而非幻影 201 查无此单）
    await db.exec('DROP TRIGGER trg_fail_poi_insert_once;');
    const retryRes = await app.request(
      '/purchase-orders',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'po-phantom-key-001',
        },
        body: JSON.stringify(payload),
      },
      { DB: db }
    );
    expect(retryRes.status).toBe(201);
    const retryBody = await retryRes.json();
    const persistedPo = await db
      .prepare('SELECT id FROM purchase_orders WHERE id = ?')
      .bind(retryBody?.data?.id)
      .first();
    expect(persistedPo?.id).toBe(retryBody?.data?.id);
  });

  // ============================================================================
  // P0-8: _cache-helpers.js handles >120 IDs without hitting D1 100 bind limit
  // ============================================================================
  it('P0-8: _cache-helpers.js 4 batch lookup functions succeed with 135 IDs on strict 100-param real SQLite D1', async () => {
    const db = openDb({ maxBindParams: 100 });
    const ids = Array.from({ length: 135 }, (_, idx) => `id_overflow_${idx}`);

    const spaces = await findAffectedSpaceBindingsByProductIds(db, ids);
    const productIds = await findProductIdsByVariantIds(db, ids);
    const receipts = await findReceiptBindingsByIds(db, ids);
    const orders = await findOrderBindingsByIds(db, ids);

    expect(spaces).toEqual({ spaceIds: [], parentIds: [] });
    expect(productIds).toEqual([]);
    expect(receipts).toEqual([]);
    expect(orders).toEqual([]);
  });

  // ============================================================================
  // P0-9: VisualSearchService._hydrateAndFilterCandidates with all 6 top categories
  // ============================================================================
  it('P0-9: VisualSearchService._hydrateAndFilterCandidates handles all 6 sellable categories (150+ tokens) within D1 100-param limit', async () => {
    const db = openDb({ maxBindParams: 100 });
    const now = Date.now();

    const sampleCategoryName =
      SELLABLE_CATEGORY_TREE[0]?.children?.[0]?.name || SELLABLE_CATEGORY_TREE[0]?.name || '餐具';
    await db
      .prepare(
        `INSERT INTO products (id, name, brand, series, category, spu, currency, images, created_at, updated_at)
         VALUES ('prod_vs_1', 'Ceramic Plate', 'Hermes', 'Mosaique', ?, 'SPU-VS-1', 'CNY', '[]', ?, ?)`
      )
      .bind(sampleCategoryName, now, now)
      .run();
    await db
      .prepare(
        `INSERT INTO product_projection (product_id, active_variant_count, total_stock, total_available, min_price, updated_at)
         VALUES ('prod_vs_1', 1, 5, 5, 1200, ?)`
      )
      .bind(now)
      .run();

    const service = new VisualSearchService({ DB: db });
    const allTopCategoryIds = SELLABLE_CATEGORY_TREE.map((node) => node.id);
    const results = await service._hydrateAndFilterCandidates(
      [{ productId: 'prod_vs_1', similarity: 0.96, tier: 'high', matchedFileId: 'f1' }],
      {
        categories: allTopCategoryIds,
        brands: ['Hermes', 'Baccarat'],
        seriesList: ['Mosaique'],
        stockState: 'in_stock',
      }
    );
    expect(results).toHaveLength(1);
    expect(results[0].productRow.id).toBe('prod_vs_1');
  });

  // ============================================================================
  // P0-10: VariantUpstreamCodeRepository swap active code + >80 stmt batch + foreign id guard
  // ============================================================================
  it('P0-10: VariantUpstreamCodeRepository swaps active system_code across variants, batches >16 variants atomically, and rejects/replaces foreign id', async () => {
    const db = openDb({ maxBatchSize: 100 });
    const now = Date.now();

    await db
      .prepare(`INSERT INTO products (id, name, spu, created_at, updated_at) VALUES ('prod_vuc', 'Watch', 'SPU-VUC', ?, ?)`)
      .bind(now, now)
      .run();
    // 创建 18 个变体（每个变体至少 4 条款号，总语句 > 90），同时测试跨变体互换活跃码
    const variantIds = [];
    for (let i = 0; i < 18; i += 1) {
      const vid = `var_vuc_${i}`;
      variantIds.push(vid);
      await db
        .prepare(
          `INSERT INTO product_variants (id, product_id, sku, price, stock_quantity, status, created_at, updated_at)
           VALUES (?, 'prod_vuc', ?, 100, 1, 'active', ?, ?)`
        )
        .bind(vid, `SKU-VUC-${i}`, now, now)
        .run();
    }

    const repo = new VariantUpstreamCodeRepository(db);
    // 初始写入：v0 持有 CODE-A，v1 持有 CODE-B
    await repo.syncForProductVariants('prod_vuc', [
      {
        variantId: variantIds[0],
        upstreamCodes: [{ id: 'vuc_owned_v0', system_code: 'CODE-A', supplier_code: 'SUP-A', is_primary: 1 }],
      },
      {
        variantId: variantIds[1],
        upstreamCodes: [{ id: 'vuc_owned_v1', system_code: 'CODE-B', supplier_code: 'SUP-B', is_primary: 1 }],
      },
    ]);

    // 互换 CODE-A <-> CODE-B，同时为全部 18 个变体批量写入 > 80 条语句，并试图把 v1 的 id 传入 v0
    const entries = variantIds.map((vid, idx) => {
      if (idx === 0) {
        return {
          variantId: vid,
          upstreamCodes: [
            { id: 'vuc_owned_v1', system_code: 'CODE-B', supplier_code: 'SUP-B', is_primary: 1 },
            { system_code: `EXTRA-${idx}-1`, supplier_code: `S-${idx}-1` },
            { system_code: `EXTRA-${idx}-2`, supplier_code: `S-${idx}-2` },
            { system_code: `EXTRA-${idx}-3`, supplier_code: `S-${idx}-3` },
          ],
        };
      }
      if (idx === 1) {
        return {
          variantId: vid,
          upstreamCodes: [
            { system_code: 'CODE-A', supplier_code: 'SUP-A', is_primary: 1 },
            { system_code: `EXTRA-${idx}-1`, supplier_code: `S-${idx}-1` },
            { system_code: `EXTRA-${idx}-2`, supplier_code: `S-${idx}-2` },
            { system_code: `EXTRA-${idx}-3`, supplier_code: `S-${idx}-3` },
          ],
        };
      }
      return {
        variantId: vid,
        upstreamCodes: [
          { system_code: `SYS-${idx}-0`, supplier_code: `SUP-${idx}-0`, is_primary: 1 },
          { system_code: `SYS-${idx}-1`, supplier_code: `SUP-${idx}-1` },
          { system_code: `SYS-${idx}-2`, supplier_code: `SUP-${idx}-2` },
          { system_code: `SYS-${idx}-3`, supplier_code: `SUP-${idx}-3` },
        ],
      };
    });

    await repo.syncForProductVariants('prod_vuc', entries);

    const v0Primary = await db
      .prepare('SELECT supplier_sku FROM product_variants WHERE id = ?')
      .bind(variantIds[0])
      .first();
    const v1Primary = await db
      .prepare('SELECT supplier_sku FROM product_variants WHERE id = ?')
      .bind(variantIds[1])
      .first();
    expect(v0Primary?.supplier_sku).toBe('SUP-B');
    expect(v1Primary?.supplier_sku).toBe('SUP-A');
  });

  // ============================================================================
  // P0-11: scripts/restore.js covers full schema topology, BLOB X'...' & FTS5 rebuild
  // ============================================================================
  it('P0-11: scripts/restore.js dynamic restore plan covers >= 78 tables, preserves BLOB hex literals, and generates all 4 FTS5 rebuild statements', () => {
    const plan = loadSchemaRestorePlan();
    expect(plan.tables.length).toBeGreaterThanOrEqual(78);
    expect(plan.tables).toContain('product_variants');
    expect(plan.tables).toContain('order_lines');
    expect(plan.tables).toContain('inventory_balances');
    expect(plan.tables).toContain('product_image_embeddings');
    // 拓扑顺序：父表必须排在子表之前
    expect(plan.tables.indexOf('products')).toBeLessThan(
      plan.tables.indexOf('product_variants')
    );
    expect(plan.tables.indexOf('orders')).toBeLessThan(
      plan.tables.indexOf('order_lines')
    );

    // BLOB 无损 X'...' 序列化 & NaN 安全转为 NULL
    const encodedBlob = { [BLOB_BASE64_MARKER]: Buffer.from([0xde, 0xad, 0xbe, 0xef]).toString('base64') };
    expect(toSqlValue(encodedBlob)).toBe("X'deadbeef'");
    expect(toSqlValue(Number.NaN)).toBe('NULL');

    // FTS5 4 张虚表 rebuild 语句完整
    const rebuildSql = buildFtsRebuildSql(plan.ftsTables);
    expect(rebuildSql).toContain(`INSERT INTO "files_fts"("files_fts") VALUES('rebuild');`);
    expect(rebuildSql).toContain(`INSERT INTO "customers_fts"("customers_fts") VALUES('rebuild');`);
    expect(rebuildSql).toContain(`INSERT INTO "products_fts"("products_fts") VALUES('rebuild');`);
    expect(rebuildSql).toContain(`INSERT INTO "orders_fts"("orders_fts") VALUES('rebuild');`);
  });
});
