// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { errorHandler } from '../../../middleware/errorHandler.js';
import { buildSalesProductCards } from '../_shared/product-card-builder.js';
import productsApp from '../products.js';
import profileApp from '../profile.js';
import filesApp from '../files.js';
import favoritesApp from '../favorites.js';
import notificationsApp from '../notifications.js';

function createMigratedSqliteDb() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  const migrationsDir = path.resolve(process.cwd(), 'migrations');
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  for (const f of files) {
    sqlite.exec(fs.readFileSync(path.join(migrationsDir, f), 'utf8'));
  }
  const makeStmt = (sql, args = []) => ({
    sql,
    params: args,
    bind: (...nextArgs) => makeStmt(sql, nextArgs),
    first: async () => sqlite.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...args).map((r) => ({ ...r })) }),
    run: async () => {
      const info = sqlite.prepare(sql).run(...args);
      return { success: true, meta: { changes: Number(info.changes || 0) } };
    },
  });
  return {
    sqlite,
    db: {
      prepare: (sql) => makeStmt(sql),
      batch: async (stmts) => {
        sqlite.exec('BEGIN');
        try {
          const out = [];
          for (const s of stmts) {
            out.push(await s.run());
          }
          sqlite.exec('COMMIT');
          return out;
        } catch (err) {
          sqlite.exec('ROLLBACK');
          throw err;
        }
      },
    },
  };
}

function createSqliteDb(schemaSql = '') {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  if (schemaSql) {
    sqlite.exec(schemaSql);
  }
  const makeStmt = (sql, args = []) => ({
    sql,
    params: args,
    bind: (...nextArgs) => makeStmt(sql, nextArgs),
    first: async () => sqlite.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...args).map((r) => ({ ...r })) }),
    run: async () => {
      const info = sqlite.prepare(sql).run(...args);
      return { success: true, meta: { changes: Number(info.changes || 0) } };
    },
  });
  return {
    sqlite,
    db: {
      prepare: (sql) => makeStmt(sql),
      batch: async (stmts) => {
        sqlite.exec('BEGIN');
        try {
          const out = [];
          for (const s of stmts) {
            out.push(await s.run());
          }
          sqlite.exec('COMMIT');
          return out;
        } catch (err) {
          sqlite.exec('ROLLBACK');
          throw err;
        }
      },
    },
  };
}

describe('sales backend hardening & cross-client contracts', () => {
  it('picks deterministic minimum active variant price and filters archived variant upstream codes in buildSalesProductCards', async () => {
    const { sqlite, db } = createSqliteDb(`
      CREATE TABLE product_variants (
        id TEXT PRIMARY KEY,
        product_id TEXT NOT NULL,
        sku TEXT,
        price REAL,
        options_values TEXT DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'active',
        stock_quantity INTEGER DEFAULT 0
      );
      CREATE TABLE product_dimensions (
        id TEXT PRIMARY KEY,
        product_id TEXT NOT NULL,
        name TEXT NOT NULL,
        status TEXT DEFAULT 'active'
      );
      CREATE TABLE inventory_balances (
        variant_id TEXT PRIMARY KEY,
        on_hand INTEGER DEFAULT 0,
        reserved INTEGER DEFAULT 0,
        available INTEGER
      );
      CREATE TABLE variant_upstream_codes (
        id TEXT PRIMARY KEY,
        product_id TEXT NOT NULL,
        variant_id TEXT,
        system_code TEXT,
        supplier_code TEXT,
        system_code_norm TEXT,
        supplier_code_norm TEXT,
        standard_price REAL,
        is_primary INTEGER DEFAULT 0,
        year TEXT,
        sort_order INTEGER DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active',
        created_at INTEGER DEFAULT 1
      );
      CREATE TABLE purchase_orders (id TEXT PRIMARY KEY, status TEXT NOT NULL);
      CREATE TABLE purchase_order_items (
        id TEXT PRIMARY KEY, po_id TEXT NOT NULL, variant_id TEXT NOT NULL,
        quantity INTEGER DEFAULT 0, received_qty INTEGER DEFAULT 0, cancelled_qty INTEGER DEFAULT 0
      );
    `);

    // 先插入高价规格 (599) 再插入低价规格 (299)，并附带一条已归档规格的残留活跃款号
    sqlite.exec(`
      INSERT INTO product_variants VALUES
        ('v-xl', 'p-1', 'SKU-XL', 599, '{}', 'active', 3),
        ('v-s', 'p-1', 'SKU-S', 299, '{}', 'active', 2),
        ('v-dead', 'p-1', 'SKU-DEAD', 99, '{}', 'archived', 10);
      INSERT INTO inventory_balances VALUES
        ('v-xl', 5, 2, NULL),
        ('v-s', 2, 0, 2);
      INSERT INTO variant_upstream_codes VALUES
        ('uc-dead', 'p-1', 'v-dead', 'DEAD-CODE', 'DEAD-SUP', 'deadcode', 'deadsup', 99, 1, '2026', 0, 'active', 1),
        ('uc-live', 'p-1', 'v-s', 'LIVE-CODE', 'LIVE-SUP', 'livecode', 'livesup', 299, 1, '2026', 1, 'active', 2);
    `);

    const cards = await buildSalesProductCards(
      db,
      [{ id: 'p-1', name: '多规格针织衫', price: 599, currency: 'CNY', images: '[]' }],
      { search: 'DEAD-CODE' }
    );
    expect(cards).toHaveLength(1);
    expect(cards[0].price).toBe(299);
    // 可用库存 = (5 - 2) + 2 = 5
    expect(cards[0].availableQuantity).toBe(5);
    // 已归档变体的款号绝不暴露在卡片计数、主款号或搜索命中款号中
    expect(cards[0].upstreamCodeCount).toBe(1);
    expect(cards[0].primaryUpstreamCode?.system_code).toBe('LIVE-CODE');
    expect(cards[0].matchedUpstreamCode).toBeNull();

    sqlite.close();
  });

  it('provides cross-client suggest aliases (text + label + keyword) and hides deleted fallback variant image & archived upstream codes in product detail', async () => {
    const { sqlite, db } = createMigratedSqliteDb();

    sqlite.exec(`
      INSERT INTO files (id, name, storage_key, mime_type, size, is_deleted, created_at)
      VALUES
        ('img-deleted', 'del.jpg', 'key-deleted', 'image/jpeg', 100, 1, 10),
        ('img-live', 'live.jpg', 'key-live', 'image/jpeg', 100, 0, 10);
      INSERT INTO products (id, name, spu, brand, series, category, images, created_at, updated_at)
        VALUES ('p-1', '白瓷香炉', 'SPU-INCENSE', 'Astier', 'Classic', '香氛器皿', '["img-live"]', 10, 10);
      INSERT INTO product_projection (product_id, min_price, total_stock, total_available, min_alert_threshold, active_variant_count, is_boutique_vm, recommended_weight, updated_at)
        VALUES ('p-1', 880, 3, 3, 5, 1, 0, 80, 10);
      INSERT INTO product_variants (id, product_id, sku, price, cost_price, stock_quantity, image_id, status, created_at, updated_at)
        VALUES
          ('pv-live', 'p-1', 'SKU-LIVE', 880, 300, 3, 'img-deleted', 'active', 10, 10),
          ('pv-arch', 'p-1', 'SKU-ARCH', 400, 200, 5, 'img-live', 'archived', 10, 10);
      INSERT INTO inventory_balances (variant_id, on_hand, reserved, available, updated_at)
        VALUES ('pv-live', 3, 0, 3, 10), ('pv-arch', 5, 0, 5, 10);
      INSERT INTO variant_upstream_codes (id, product_id, variant_id, system_code, supplier_code, system_code_norm, supplier_code_norm, supplier_name, purchase_price, standard_price, is_primary, status, created_at, updated_at)
        VALUES
          ('vuc-live', 'p-1', 'pv-live', 'SYS-LIVE-01', 'SUP-LIVE-01', 'syslive01', 'suplive01', '绝密供应商', 300, 880, 1, 'active', 10, 10),
          ('vuc-arch', 'p-1', 'pv-arch', 'SYS-ARCH-99', 'SUP-ARCH-99', 'sysarch99', 'suparch99', '绝密供应商', 200, 400, 1, 'active', 10, 10);
    `);

    const app = new Hono();
    app.onError(errorHandler);
    app.use('/api/sales/*', async (c, next) => {
      c.set('salesperson', { id: 'sp-1', name: 'Alice' });
      await next();
    });
    app.route('/api/sales/products', productsApp);

    // 1. 发现态返回 hotKeywords 同时包含 text / label / keyword 兼容 Web 与小程序
    const discRes = await app.request('http://localhost/api/sales/products/suggest', {}, { DB: db });
    expect(discRes.status).toBe(200);
    const discBody = await discRes.json();
    expect(discBody.data.discovery.hotKeywords.length).toBeGreaterThan(0);
    for (const kw of discBody.data.discovery.hotKeywords) {
      expect(kw.text).toBeTruthy();
      expect(kw.label).toBe(kw.text);
      expect(kw.keyword).toBe(kw.text);
    }

    // 2. 联想态同时包含 text / label（商品含 name），且不召回已归档变体的款号 SYS-ARCH-99
    const sugLive = await app.request(
      'http://localhost/api/sales/products/suggest?q=SYS-LIVE',
      {},
      { DB: db }
    );
    const sugLiveBody = await sugLive.json();
    const prodSug = sugLiveBody.data.suggestions.find((s) => s.type === 'product' && s.id === 'p-1');
    expect(prodSug).toMatchObject({
      text: '白瓷香炉',
      label: '白瓷香炉',
      name: '白瓷香炉',
    });

    const sugArch = await app.request(
      'http://localhost/api/sales/products/suggest?q=SYS-ARCH-99',
      {},
      { DB: db }
    );
    const sugArchBody = await sugArch.json();
    expect(sugArchBody.data.suggestions).toHaveLength(0);

    // 3. 商品详情：软删的 variant.image_id 被置为 null，已归档变体的 upstream_codes 不在商品级暴露
    const detailRes = await app.request('http://localhost/api/sales/products/p-1', {}, { DB: db });
    expect(detailRes.status).toBe(200);
    const detailBody = await detailRes.json();
    expect(detailBody.data.variants).toHaveLength(1);
    expect(detailBody.data.variants[0].image_id).toBeNull();
    expect(detailBody.data.variants[0].primaryImage).toBeNull();
    expect(detailBody.data.upstream_codes.map((c) => c.system_code)).toEqual(['SYS-LIVE-01']);

    sqlite.close();
  });

  it('returns isolated pendingOrders in GET /stats and enforces atomic error propagation on POST /auth/logout-all', async () => {
    const { sqlite, db } = createSqliteDb(`
      CREATE TABLE orders (
        id TEXT PRIMARY KEY,
        salesperson_id TEXT NOT NULL,
        status TEXT NOT NULL,
        archived_at INTEGER,
        created_at INTEGER NOT NULL
      );
    `);

    const nowMs = Date.now();
    sqlite.exec(`
      INSERT INTO orders VALUES
        ('o-1', 'sp-1', 'pending', NULL, ${nowMs}),
        ('o-2', 'sp-1', 'pending', NULL, ${nowMs - 1000}),
        ('o-3', 'sp-1', 'pending', ${nowMs}, ${nowMs}), -- 已归档不计入
        ('o-4', 'sp-1', 'fulfilled', NULL, ${nowMs}),
        ('o-5', 'sp-other', 'pending', NULL, ${nowMs}); -- 其他销售员不计入
    `);

    const app = new Hono();
    app.onError(errorHandler);
    app.use('/api/sales/*', async (c, next) => {
      c.set('salesperson', { id: 'sp-1', name: 'Alice' });
      await next();
    });
    app.route('/api/sales', profileApp);

    const statsRes = await app.request('http://localhost/api/sales/stats', {}, { DB: db });
    expect(statsRes.status).toBe(200);
    const statsBody = await statsRes.json();
    expect(statsBody.data).toMatchObject({
      totalOrders: 3,
      completedOrders: 1,
      pendingOrders: 2,
      monthOrders: 3,
    });
    expect(statsBody.data.monthlyTrend).toHaveLength(30);

    // GET /auth/me 必须返回 no-store 头防止客户端/WebView 缓存串号
    const meRes = await app.request('http://localhost/api/sales/auth/me', {}, { DB: db });
    expect(meRes.status).toBe(200);
    expect(meRes.headers.get('Cache-Control')).toContain('no-store');

    // POST /auth/logout-all 遇到真实 D1 连接崩溃时必须返回 500，绝不能吞错假装 200
    const brokenDb = {
      prepare: () => ({
        bind: () => ({
          run: async () => {
            throw new Error('D1_NETWORK_UNAVAILABLE');
          },
        }),
      }),
      batch: async () => {
        throw new Error('D1_NETWORK_UNAVAILABLE');
      },
    };
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const brokenLogoutAll = await app.request(
      'http://localhost/api/sales/auth/logout-all',
      { method: 'POST' },
      { DB: brokenDb, JWT_SECRET: 'secret' }
    );
    expect(brokenLogoutAll.status).toBe(500);
    errorSpy.mockRestore();
    sqlite.close();
  });

  it('returns 400 on malformed upload body, prechecks max 50 order files before R2 write, and validates favorite/notification params', async () => {
    const app = new Hono();
    app.onError(errorHandler);
    app.use('/api/sales/*', async (c, next) => {
      c.set('salesperson', { id: 'sp-1', name: 'Alice' });
      await next();
    });
    app.route('/api/sales', filesApp);
    app.route('/api/sales/favorites', favoritesApp);
    app.route('/api/sales/notifications', notificationsApp);

    // 1. 非 multipart 请求上传返回 400 BadRequestError 而非 500
    const badUpload = await app.request(
      'http://localhost/api/sales/upload',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file: 'invalid' }),
      },
      { DB: {} }
    );
    expect(badUpload.status).toBe(400);

    // 2. 订单附件已达 50 上限时在写 R2 前直接返回 400
    const fd = new FormData();
    fd.append('file', new Blob(['abc'], { type: 'image/png' }), 'a.png');
    const r2Put = vi.fn();
    const cappedDb = {
      prepare: vi.fn((sql) => ({
        bind: vi.fn(() => ({
          first: vi.fn(async () => {
            if (sql.includes('SELECT order_no FROM orders')) return { order_no: 'ORD-50' };
            if (sql.includes('COUNT(*) AS file_count FROM order_files')) return { file_count: 50 };
            return null;
          }),
        })),
      })),
    };
    const cappedUpload = await app.request(
      'http://localhost/api/sales/upload?orderId=ord-full',
      { method: 'POST', body: fd },
      { DB: cappedDb, R2_BUCKET: { put: r2Put } }
    );
    expect(cappedUpload.status).toBe(400);
    expect((await cappedUpload.json()).error).toContain('50');
    expect(r2Put).not.toHaveBeenCalled();

    // 3. 超长通知 ID / 空白收藏商品 ID 返回 400
    const badNotify = await app.request(
      `http://localhost/api/sales/notifications/${'n'.repeat(130)}/read`,
      { method: 'POST' },
      { DB: {} }
    );
    expect(badNotify.status).toBe(400);

    const badFavDelete = await app.request(
      `http://localhost/api/sales/favorites/${'p'.repeat(130)}`,
      { method: 'DELETE' },
      { DB: {} }
    );
    expect(badFavDelete.status).toBe(400);
  });
});
