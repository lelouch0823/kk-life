// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { createRealSqliteD1 } from '../../../../../../../test/helpers/real-sqlite-d1.js';
import { errorHandler } from '../../../../middleware/errorHandler.js';
import { resolveDataScope } from '../../../../_shared/data-scope.js';
import productsIndexApp from '../index.js';
import productDetailApp from '../[id]/index.js';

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

async function seedCatalogDb() {
  const db = createRealSqliteD1();
  closers.push(() => db.close());

  const now = Date.now();
  await db
    .prepare(
      `INSERT INTO products (id, name, spu, product_code, brand, category, currency, description, images, specifications, options, created_at, updated_at)
       VALUES ('prod-1', 'Porcelain Vase', 'SPU-VASE-1', 'PVASE001', 'ASTIER', 'Vase', 'CNY', 'Handcrafted', '["img-1"]', '{}', '[]', ?, ?)`
    )
    .bind(now, now)
    .run();

  await db
    .prepare(
      `INSERT INTO product_variants (id, product_id, sku, price, cost_price, stock_quantity, alert_threshold, options_values, variant_signature, status, created_at, updated_at)
       VALUES ('var-1', 'prod-1', 'SKU-VASE-W', 880, 320, 10, 2, '{"Color":"White"}', '{"Color":"White"}', 'active', ?, ?)`
    )
    .bind(now, now)
    .run();

  await db
    .prepare(
      `INSERT INTO product_projection (product_id, min_price, min_cost_price, total_stock, total_available, min_alert_threshold, active_variant_count, updated_at)
       VALUES ('prod-1', 880, 320, 10, 8, 2, 1, ?)`
    )
    .bind(now)
    .run();

  await db
    .prepare(
      `INSERT INTO inventory_balances (variant_id, on_hand, reserved, updated_at)
       VALUES ('var-1', 10, 2, ?)`
    )
    .bind(now)
    .run();

  await db
    .prepare(
      `INSERT INTO variant_upstream_codes
         (id, product_id, variant_id, system_code, supplier_code, system_code_norm, supplier_code_norm, supplier_name, purchase_price, standard_price, is_primary, sort_order, status, created_at, updated_at)
       VALUES ('uc-1', 'prod-1', 'var-1', 'SYS-VASE-1', 'SUP-VASE-1', 'sysvase1', 'supvase1', 'Paris Studio', 295, 880, 1, 0, 'active', ?, ?)`
    )
    .bind(now, now)
    .run();

  return db;
}

function createProductRoutesApp(user) {
  const app = new Hono();
  app.onError(errorHandler);
  app.use('/api/manage/products/*', async (c, next) => {
    c.set('user', user);
    c.set('dataScope', resolveDataScope(user));
    await next();
  });
  app.route('/api/manage/products', productsIndexApp);
  app.route('/api/manage/products', productDetailApp);
  return app;
}

const STORE_MANAGER_USER = {
  id: 'u-store-mgr',
  type: 'user',
  role: 'store_manager',
  assignments: [{ role: 'store_manager', scope_type: 'store', scope_id: 'store_hz' }],
  permissions: [],
};

const VIEWER_USER = {
  id: 'u-viewer',
  type: 'user',
  role: 'viewer',
  assignments: [{ role: 'viewer', scope_type: 'global', scope_id: '*' }],
  permissions: [],
};

const MANAGER_USER = {
  id: 'u-manager',
  type: 'user',
  role: 'manager',
  assignments: [{ role: 'manager', scope_type: 'global', scope_id: '*' }],
  permissions: [],
};

const ADMIN_USER = {
  id: 'u-admin',
  type: 'admin',
  role: 'admin',
  assignments: [{ role: 'admin', scope_type: 'global', scope_id: '*' }],
  permissions: ['admin:full'],
};

const SALES_USER = {
  id: 'u-sales',
  type: 'user',
  role: 'sales',
  assignments: [{ role: 'sales', scope_type: 'store', scope_id: 'store_hz' }],
  permissions: [],
};

describe('B-P1-6: products:read OPA authorization & recursive cost masking', () => {
  it('allows store_manager to read products/detail/variants/suggest/filters with all cost fields stripped, and denies all mutations & sub-routes with 403', async () => {
    const db = await seedCatalogDb();
    const app = createProductRoutesApp(STORE_MANAGER_USER);
    const env = { DB: db };
    const ctx = { waitUntil: vi.fn() };

    // 1. GET /api/manage/products -> 200 且剥离 cost_price
    const listRes = await app.request('http://localhost/api/manage/products', { method: 'GET' }, env, ctx);
    expect(listRes.status).toBe(200);
    const listJson = await listRes.json();
    expect(listJson.data).toHaveLength(1);
    expect(listJson.data[0].name).toBe('Porcelain Vase');
    expect(listJson.data[0].price).toBe(880);
    expect(listJson.data[0].cost_price).toBeUndefined();
    expect('cost_price' in listJson.data[0]).toBe(false);
    expect(JSON.stringify(listJson.data)).not.toMatch(/cost_price|costPrice|min_cost_price|unit_cost/);

    // 2. GET /api/manage/products/:id -> 200 且商品/变体/上游款号成本全剥离
    const detailRes = await app.request('http://localhost/api/manage/products/prod-1', { method: 'GET' }, env, ctx);
    expect(detailRes.status).toBe(200);
    const detailJson = await detailRes.json();
    expect(detailJson.data.id).toBe('prod-1');
    expect(detailJson.data.cost_price).toBeUndefined();
    expect(detailJson.data.variants).toHaveLength(1);
    expect(detailJson.data.variants[0].price).toBe(880);
    expect(detailJson.data.variants[0].cost_price).toBeUndefined();
    expect('cost_price' in detailJson.data.variants[0]).toBe(false);
    expect(detailJson.data.variants[0].upstream_codes).toHaveLength(1);
    expect(detailJson.data.variants[0].upstream_codes[0].purchase_price).toBeUndefined();
    expect(JSON.stringify(detailJson.data)).not.toMatch(/cost_price|costPrice|purchase_price|unit_cost/);

    // 3. GET /api/manage/products/variants -> 200 且剥离 unit_cost / cost_price
    const variantsRes = await app.request('http://localhost/api/manage/products/variants', { method: 'GET' }, env, ctx);
    expect(variantsRes.status).toBe(200);
    const variantsJson = await variantsRes.json();
    expect(variantsJson.data).toHaveLength(1);
    expect(variantsJson.data[0].sku).toBe('SKU-VASE-W');
    expect(variantsJson.data[0].unit_cost).toBeUndefined();
    expect('unit_cost' in variantsJson.data[0]).toBe(false);
    expect(JSON.stringify(variantsJson.data)).not.toMatch(/unit_cost|cost_price|costPrice/);

    // 4. GET /suggest & GET /filters -> 200
    const suggestRes = await app.request('http://localhost/api/manage/products/suggest?q=Vase', { method: 'GET' }, env, ctx);
    expect(suggestRes.status).toBe(200);
    const filtersRes = await app.request('http://localhost/api/manage/products/filters', { method: 'GET' }, env, ctx);
    expect(filtersRes.status).toBe(200);

    // 5. 所有写端点、批量导入、导出与子管理路由一律返回 403
    const forbiddenCases = [
      ['POST', '/api/manage/products', { name: 'Forbidden', variants: [{ sku: 'X', price: 1, cost_price: 1, stock_quantity: 1 }] }],
      ['PATCH', '/api/manage/products/prod-1', { name: 'Hijack' }],
      ['PUT', '/api/manage/products/prod-1', { name: 'Hijack' }],
      ['DELETE', '/api/manage/products/prod-1', null],
      ['PATCH', '/api/manage/products/prod-1/status', { status: 'archived' }],
      ['POST', '/api/manage/products/batch', { items: [{ name: 'X', variants: [{ sku: 'X', price: 1 }] }] }],
      ['POST', '/api/manage/products/batch/status', { variantIds: ['var-1'], status: 'archived' }],
      ['GET', '/api/manage/products/export?format=csv', null],
      ['GET', '/api/manage/products/prod-1/prices', null],
      ['POST', '/api/manage/products/prod-1/prices', { rules: [] }],
      ['POST', '/api/manage/products/prod-1/dimensions', { name: 'Size' }],
      ['POST', '/api/manage/products/prod-1/variants/var-1/images', { imageId: 'img-1' }],
      ['GET', '/api/manage/products/visual-search/status', null],
      ['POST', '/api/manage/products/visual-search', null],
    ];

    for (const [method, urlPath, body] of forbiddenCases) {
      const res = await app.request(
        `http://localhost${urlPath}`,
        {
          method,
          ...(body
            ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
            : {}),
        },
        env,
        ctx
      );
      expect(res.status, `store_manager ${method} ${urlPath} must be 403`).toBe(403);
    }
  });

  it('allows viewer to read products with costs stripped, preserves costs for admin/manager, and denies sales/auditor', async () => {
    const db = await seedCatalogDb();
    const env = { DB: db };
    const ctx = { waitUntil: vi.fn() };

    // viewer: 只读 200 且成本剥离
    const viewerApp = createProductRoutesApp(VIEWER_USER);
    const viewerDetail = await viewerApp.request('http://localhost/api/manage/products/prod-1', { method: 'GET' }, env, ctx);
    expect(viewerDetail.status).toBe(200);
    const viewerJson = await viewerDetail.json();
    expect(viewerJson.data.cost_price).toBeUndefined();
    expect(viewerJson.data.variants[0].cost_price).toBeUndefined();
    const viewerWrite = await viewerApp.request('http://localhost/api/manage/products/prod-1', { method: 'DELETE' }, env, ctx);
    expect(viewerWrite.status).toBe(403);

    // manager & admin: 完整保留成本字段
    for (const privilegedUser of [MANAGER_USER, ADMIN_USER]) {
      const privApp = createProductRoutesApp(privilegedUser);
      const listRes = await privApp.request('http://localhost/api/manage/products', { method: 'GET' }, env, ctx);
      expect(listRes.status).toBe(200);
      expect((await listRes.json()).data[0].cost_price).toBe(320);

      const detailRes = await privApp.request('http://localhost/api/manage/products/prod-1', { method: 'GET' }, env, ctx);
      expect(detailRes.status).toBe(200);
      const detailJson = await detailRes.json();
      expect(detailJson.data.cost_price).toBe(320);
      expect(detailJson.data.variants[0].cost_price).toBe(320);
      expect(detailJson.data.variants[0].upstream_codes[0].purchase_price).toBe(295);

      const variantsRes = await privApp.request('http://localhost/api/manage/products/variants', { method: 'GET' }, env, ctx);
      expect(variantsRes.status).toBe(200);
      expect((await variantsRes.json()).data[0].unit_cost).toBe(320);
    }

    // sales & auditor: 无 products:read，返回 403
    for (const deniedUser of [
      SALES_USER,
      { id: 'u-auditor', type: 'user', role: 'auditor', permissions: [] },
    ]) {
      const deniedApp = createProductRoutesApp(deniedUser);
      const res = await deniedApp.request('http://localhost/api/manage/products', { method: 'GET' }, env, ctx);
      expect(res.status).toBe(403);
    }
  });
});
