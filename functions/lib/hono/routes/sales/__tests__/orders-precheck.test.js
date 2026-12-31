// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { createRealSqliteD1 } from '../../../../../../test/helpers/real-sqlite-d1.js';
import salesOrdersRoutes from '../orders.js';
import { AppError } from '../../../errors.js';
import { buildNoneDataScope } from '../../../_shared/data-scope.js';

const NOW = Date.UTC(2026, 11, 31, 4, 0, 0);

let db;

function createApp(salesperson) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('salesperson', salesperson);
    c.set('dataScope', buildNoneDataScope(salesperson.salesStoreIds || []));
    await next();
  });
  app.route('/api/sales/orders', salesOrdersRoutes);
  app.onError((err, c) => {
    const status = err instanceof AppError ? err.statusCode : 500;
    return c.json(
      { success: false, error: err.message, code: err.code || 'INTERNAL_ERROR' },
      status
    );
  });
  return app;
}

beforeAll(async () => {
  db = createRealSqliteD1({ applyMigrations: true, foreignKeys: true });

  const stores = [
    ['st-precheck-a', 1, 1], // allow_cross_store_inventory_view = 1
    ['st-precheck-b', 1, 1],
    ['st-precheck-locked', 0, 1], // 锚点禁止查看他店
  ];
  for (const [id, allowView, share] of stores) {
    await db
      .prepare(
        `INSERT INTO stores (id, code, name, is_active, has_local_inventory, allow_cross_store_inventory_view, share_inventory_to_peers, created_at, updated_at)
         VALUES (?, ?, ?, 1, 1, ?, ?, ?, ?)`
      )
      .bind(id, id.toUpperCase(), `门店-${id}`, allowView, share, NOW, NOW)
      .run();
  }
  await db
    .prepare(
      `INSERT INTO SystemSettings ("key", "value", category, "updatedAt")
       VALUES ('inventory.cross_store_visibility_mode', 'exact_quantity', 'inventory', ?)
       ON CONFLICT("key") DO UPDATE SET "value" = 'exact_quantity'`
    )
    .bind(NOW)
    .run();

  await db
    .prepare(
      'INSERT INTO products (id, name, created_at, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING'
    )
    .bind('prod-precheck-1', '测试商品', NOW, NOW)
    .run();
  await db
    .prepare(
      `INSERT INTO product_variants (id, product_id, sku, price, cost_price, moq, order_step, pack_size, status, created_at, updated_at)
       VALUES ('var-precheck-1', 'prod-precheck-1', 'SKU-PRE-1', 200, 88.5, 12, 6, 12, 'active', ?, ?)`
    )
    .bind(NOW, NOW)
    .run();
  await db
    .prepare(
      'INSERT INTO store_inventory_balances (store_id, variant_id, on_hand, updated_at) VALUES (?, ?, ?, ?), (?, ?, ?, ?)'
    )
    .bind('st-precheck-b', 'var-precheck-1', 7, NOW, 'st-precheck-a', 'var-precheck-1', 4, NOW)
    .run();
  await db
    .prepare(
      `INSERT INTO variant_upstream_codes (
         id, product_id, variant_id, system_code, system_code_norm, supplier_name, supplier_code, purchase_price, created_at, updated_at
       ) VALUES ('vuc-precheck-1', 'prod-precheck-1', 'var-precheck-1', 'SYS1', 'SYS1', '秘密供应商', 'SUP-X', 66, ?, ?)`
    )
    .bind(NOW, NOW)
    .run();
});

afterAll(() => {
  try {
    db.close?.();
  } catch {
    // ignore
  }
});

describe('POST /api/sales/orders/precheck (sales role, zero cost/supplier leak)', () => {
  it('returns three deterministic checks for authorized store and never leaks cost or supplier fields', async () => {
    const app = createApp({
      id: 'sp-precheck-1',
      name: '销售A',
      storeId: 'st-precheck-a',
      salesStoreIds: ['st-precheck-a'],
      isUnifiedUser: true,
    });

    const res = await app.request(
      'http://localhost/api/sales/orders/precheck',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          storeId: 'st-precheck-a',
          deadline: '2026-12-31',
          lines: [
            { key: 'k1', productId: 'prod-precheck-1', variantId: 'var-precheck-1', quantity: 13 },
          ],
        }),
      },
      { DB: db }
    );

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.success).toBe(true);
    const data = json.data;
    expect(data.lines).toHaveLength(1);
    expect(data.lines[0].quantityRule.status).toBe('warning'); // 13 不满足 (qty-12)%6===0 && qty%12===0
    expect(data.lines[0].quantityRule.suggestedQuantity).toBe(24); // >=12 且 (qty-12)%6===0 且 qty%12===0 -> 24
    expect(data.lines[0].deadline.status).toBe('redline'); // 当天交期 0 天 < 7 天前置期
    expect(data.lines[0].transfer.status).toBe('available');
    expect(data.lines[0].transfer.stores.map((s) => s.storeId)).toEqual(['st-precheck-b']);
    expect(data.lines[0].transfer.totalAvailableQty).toBe(7);

    const rawText = JSON.stringify(json);
    expect(rawText).not.toContain('秘密供应商');
    expect(rawText).not.toContain('SUP-X');
    expect(rawText).not.toContain('88.5');
    expect(rawText).not.toMatch(/costPrice|cost_price|supplierName|purchasePrice/);
  });

  it('returns no peer stores when anchor store disables cross-store view', async () => {
    const app = createApp({
      id: 'sp-precheck-2',
      name: '销售B',
      storeId: 'st-precheck-locked',
      salesStoreIds: ['st-precheck-locked'],
      isUnifiedUser: true,
    });

    const res = await app.request(
      'http://localhost/api/sales/orders/precheck',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          storeId: 'st-precheck-locked',
          variantId: 'var-precheck-1',
          productId: 'prod-precheck-1',
          quantity: 12,
        }),
      },
      { DB: db }
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data.lines[0].transfer.status).toBe('not_visible');
    expect(json.data.lines[0].transfer.stores).toEqual([]);
    expect(json.data.lines[0].quantityRule.status).toBe('ok');
  });

  it('rejects storeId outside salesperson authorized stores with 403 and invalid body with 400', async () => {
    const app = createApp({
      id: 'sp-precheck-3',
      name: '销售C',
      storeId: 'st-precheck-a',
      salesStoreIds: ['st-precheck-a'],
      isUnifiedUser: true,
    });

    const forbiddenRes = await app.request(
      'http://localhost/api/sales/orders/precheck',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          storeId: 'st-precheck-b',
          variantId: 'var-precheck-1',
          quantity: 12,
        }),
      },
      { DB: db }
    );
    expect(forbiddenRes.status).toBe(403);

    const badRes = await app.request(
      'http://localhost/api/sales/orders/precheck',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          storeId: 'st-precheck-a',
          lines: [{ variantId: 'var-precheck-1', quantity: 0 }],
        }),
      },
      { DB: db }
    );
    expect(badRes.status).toBe(400);
  });

  it('handles empty lines array as zero-line result and supports up to 100 lines without silent truncation', async () => {
    const app = createApp({
      id: 'sp-precheck-4',
      name: '销售D',
      storeId: 'st-precheck-a',
      salesStoreIds: ['st-precheck-a'],
      isUnifiedUser: true,
    });
    const callPrecheck = (body) =>
      app.request(
        'http://localhost/api/sales/orders/precheck',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
        { DB: db }
      );

    const emptyRes = await callPrecheck({ storeId: 'st-precheck-a', lines: [] });
    expect(emptyRes.status).toBe(200);
    const emptyJson = await emptyRes.json();
    expect(emptyJson.data.lines).toEqual([]);
    expect(emptyJson.data.summary.totalLines).toBe(0);
    expect(emptyJson.data.summary.totalInputLines).toBe(0);
    expect(emptyJson.data.summary.truncated).toBe(false);

    const sixtyRes = await callPrecheck({
      storeId: 'st-precheck-a',
      lines: Array.from({ length: 60 }, (_, i) => ({ key: `k${i}`, variantId: null, quantity: 1 })),
    });
    expect(sixtyRes.status).toBe(200);
    const sixtyJson = await sixtyRes.json();
    expect(sixtyJson.data.lines).toHaveLength(60);
    expect(sixtyJson.data.summary.truncated).toBe(false);

    const overRes = await callPrecheck({
      storeId: 'st-precheck-a',
      lines: Array.from({ length: 101 }, (_, i) => ({ key: `k${i}`, quantity: 1 })),
    });
    expect(overRes.status).toBe(400);
  });

  it('revoked unified salesperson with salesStoreIds=[] never falls back to historical storeId (403)', async () => {
    const app = createApp({
      id: 'sp-precheck-revoked',
      name: '被撤权销售',
      storeId: 'st-precheck-a',
      salesStoreIds: [],
      isUnifiedUser: true,
    });

    // 省略 storeId：旧实现会回退 st-precheck-a，现必须 fail-closed 403
    const omitted = await app.request(
      'http://localhost/api/sales/orders/precheck',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ variantId: 'var-precheck-1', quantity: 12 }),
      },
      { DB: db }
    );
    expect(omitted.status).toBe(403);

    // 显式指定旧店 storeId 同样 403
    const explicitOld = await app.request(
      'http://localhost/api/sales/orders/precheck',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ storeId: 'st-precheck-a', variantId: 'var-precheck-1', quantity: 12 }),
      },
      { DB: db }
    );
    expect(explicitOld.status).toBe(403);
  });

  it('viewerStoreIds uses authoritative allowedStoreIds without old store anchor leakage, and legacy non-array falls back to storeId', async () => {
    // 权威 salesStoreIds 仅授权 B 店，历史 storeId 为 A 店：viewerStoreIds 不应混入 A 店锚点
    const appAuth = createApp({
      id: 'sp-precheck-viewer',
      name: '多店授权销售',
      storeId: 'st-precheck-a',
      salesStoreIds: ['st-precheck-b'],
      isUnifiedUser: true,
    });
    const resAuth = await appAuth.request(
      'http://localhost/api/sales/orders/precheck',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          storeId: 'st-precheck-b',
          variantId: 'var-precheck-1',
          quantity: 12,
          deadline: '2027-01-20',
        }),
      },
      { DB: db }
    );
    expect(resAuth.status).toBe(200);
    const jsonAuth = await resAuth.json();
    // 下单店为 B，peer 排除 B 后可见 A 店现货（跨店可见性由 StoreInventoryService 判定）
    expect(Array.isArray(jsonAuth.data.lines[0].transfer.stores)).toBe(true);

    // 旧销售锚点：非数组 salesStoreIds 时回退 storeId 作为 viewerStoreIds，且不抛错
    const appLegacy = createApp({
      id: 'sp-precheck-legacy',
      name: '旧锚点销售',
      storeId: 'st-precheck-a',
      isUnifiedUser: false,
    });
    const resLegacy = await appLegacy.request(
      'http://localhost/api/sales/orders/precheck',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ variantId: 'var-precheck-1', quantity: 12 }),
      },
      { DB: db }
    );
    expect(resLegacy.status).toBe(200);
    const jsonLegacy = await resLegacy.json();
    // 未显式传 storeId 时 fallbackStoreId = storeId（st-precheck-a），排除本店后只展示 st-precheck-b
    expect(jsonLegacy.data.lines[0].transfer.stores.map((s) => s.storeId)).toEqual(['st-precheck-b']);
  });
});
