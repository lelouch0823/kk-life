// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import productsRoutes from '../products.js';
import manageVisualSearchRoutes from '../../manage/visual-search.js';
import { errorHandler } from '../../../middleware/errorHandler.js';
import { VisualSearchService } from '../../../../../services/visual-search/VisualSearchService.js';
import { onRequest as cronVisualIndexHandler } from '../../../../../api/cron/visual-index.js';
import { markVisualIndexDirty } from '../../../../../services/consumers/visual-index-consumer.js';

const FAKE_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
const FAKE_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

function basis(dim, idx) {
  const arr = new Array(dim).fill(0);
  arr[idx] = 1;
  return arr;
}

function setupFixture(overrides = {}) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  sqlite.exec(`
    CREATE TABLE files (id TEXT PRIMARY KEY, storage_key TEXT, is_deleted INTEGER DEFAULT 0);
    CREATE TABLE products (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      brand TEXT,
      series TEXT,
      category TEXT,
      spu TEXT,
      currency TEXT DEFAULT 'CNY',
      images TEXT DEFAULT '[]',
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE product_projection (
      product_id TEXT PRIMARY KEY,
      min_price REAL DEFAULT 0,
      total_available INTEGER DEFAULT 0,
      min_alert_threshold INTEGER DEFAULT 10,
      active_variant_count INTEGER DEFAULT 1
    );
    CREATE TABLE product_variants (
      id TEXT PRIMARY KEY,
      product_id TEXT NOT NULL,
      sku TEXT,
      price REAL DEFAULT 0,
      status TEXT DEFAULT 'active',
      stock_quantity INTEGER DEFAULT 0
    );
    CREATE TABLE inventory_balances (
      variant_id TEXT PRIMARY KEY,
      on_hand INTEGER DEFAULT 0,
      reserved INTEGER DEFAULT 0
    );
    CREATE TABLE product_categories (
      product_id TEXT NOT NULL,
      category_id TEXT NOT NULL,
      PRIMARY KEY (product_id, category_id)
    );
    CREATE TABLE variant_upstream_codes (
      id TEXT PRIMARY KEY,
      product_id TEXT NOT NULL,
      variant_id TEXT,
      code TEXT,
      code_norm TEXT,
      supplier_code TEXT,
      supplier_code_norm TEXT,
      standard_price REAL,
      is_primary INTEGER DEFAULT 0,
      created_at INTEGER DEFAULT 1
    );
    CREATE TABLE purchase_order_items (
      id TEXT PRIMARY KEY,
      purchase_order_id TEXT,
      variant_id TEXT,
      quantity INTEGER DEFAULT 0,
      received_quantity INTEGER DEFAULT 0
    );
    CREATE TABLE purchase_orders (
      id TEXT PRIMARY KEY,
      status TEXT
    );
  `);
  sqlite.exec(
    fs.readFileSync(path.resolve(process.cwd(), 'migrations/0113_visual_search_index.sql'), 'utf8')
  );

  sqlite.exec(`
    INSERT INTO files VALUES ('f-1', 'f-1', 0), ('f-2', 'f-2', 0);
    INSERT INTO products VALUES
      ('p-1', '大号克劳丁汤盘', 'ASTIER DE VILLATTE', 'Claudine', '汤盘', 'ASCCLD1', 'CNY', '["f-1"]', 100),
      ('p-2', '阿德莱德花瓶', 'ASTIER DE VILLATTE', 'Adélaïde', '花瓶', 'VSEADL1', 'CNY', '["f-2"]', 101);
    INSERT INTO product_projection VALUES ('p-1', 1100, 4, 10, 1), ('p-2', 2600, 0, 10, 1);
    INSERT INTO product_variants VALUES ('v-1', 'p-1', 'ASCCLD1', 1100, 'active', 4), ('v-2', 'p-2', 'VSEADL1', 2600, 'active', 0);
    INSERT INTO inventory_balances VALUES ('v-1', 4, 0), ('v-2', 0, 0);
  `);

  const db = {
    prepare(sql) {
      const stmt = {
        sql,
        params: [],
        bind(...params) {
          stmt.params = params;
          return stmt;
        },
        async all() {
          return { results: sqlite.prepare(sql).all(...stmt.params) };
        },
        async first() {
          return sqlite.prepare(sql).get(...stmt.params) || null;
        },
        async run() {
          const res = sqlite.prepare(sql).run(...stmt.params);
          return { success: true, meta: { changes: Number(res.changes || 0) } };
        },
      };
      return stmt;
    },
    async batch(stmts) {
      sqlite.exec('BEGIN');
      try {
        const out = [];
        for (const s of stmts) {
          if (/^\s*SELECT\b/i.test(s.sql)) {
            out.push({ results: sqlite.prepare(s.sql).all(...s.params) });
          } else {
            const res = sqlite.prepare(s.sql).run(...s.params);
            out.push({ success: true, meta: { changes: Number(res.changes || 0) } });
          }
        }
        sqlite.exec('COMMIT');
        return out;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
  };

  const r2Map = new Map([
    ['f-1', FAKE_JPEG],
    ['f-2', FAKE_PNG],
  ]);
  const r2 = {
    async get(k) {
      const b = r2Map.get(k);
      if (!b) return null;
      return { async arrayBuffer() { return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); } };
    },
    async put(k, v) {
      r2Map.set(k, v instanceof Uint8Array ? new Uint8Array(v) : new Uint8Array(v));
    },
    async delete(k) {
      r2Map.delete(k);
    },
  };
  const kvMap = new Map();
  const kv = {
    async get(k) { return kvMap.get(k) ?? null; },
    async put(k, v) { kvMap.set(k, v); },
  };
  const aiRun = vi.fn(async (_model, input) => {
    const uri = input?.messages?.[0]?.content?.[0]?.image || '';
    return { data: [uri.startsWith('data:image/png') ? basis(64, 1) : basis(64, 0)] };
  });

  const env = {
    DB: db,
    R2_BUCKET: r2,
    AI_KV: kv,
    AI: { run: aiRun },
    CRON_SECRET: 'test-cron-secret',
    VISUAL_SEARCH_ENABLED: 'true',
    VISUAL_EMBEDDING_DIM: '64',
    VISUAL_SEARCH_NEURONS_PER_CALL: '25',
    VISUAL_SEARCH_DAILY_NEURON_CAP: '200',
    VISUAL_SEARCH_DAILY_MAX_CALLS: '10',
    VISUAL_SEARCH_ONLINE_SHARE: '0.6',
    ...overrides,
  };

  return { env, sqlite, aiRun, kvMap };
}

describe('Sales & Manage Visual Search Routes + Cron + Outbox Consumer', () => {
  it('handles status probe, multipart visual search, Retry-After 429 on quota cap, cron auth, and outbox dirty marking', async () => {
    const { env, sqlite } = setupFixture();

    // 1. Cron requires CRON_SECRET
    const unauthCron = await cronVisualIndexHandler({
      env,
      request: new Request('http://localhost/api/cron/visual-index', { method: 'POST' }),
    });
    expect(unauthCron.status).toBe(401);

    // 2. Authorized Cron backfills & publishes snapshot
    const okCron = await cronVisualIndexHandler({
      env,
      request: new Request('http://localhost/api/cron/visual-index?maxItems=10', {
        method: 'POST',
        headers: { Authorization: 'Bearer test-cron-secret' },
      }),
    });
    expect(okCron.status).toBe(200);
    const cronJson = await okCron.json();
    expect(cronJson.data.processed).toBe(2);
    expect(cronJson.data.snapshotPublished).toBe(true);

    // 3. Mount sales route with salesperson context
    const salesApp = new Hono();
    salesApp.use('*', async (c, next) => {
      c.set('salesperson', { id: 'sp-visual-1' });
      await next();
    });
    salesApp.route('/api/sales/products', productsRoutes);
    salesApp.onError(errorHandler);

    const statusRes = await salesApp.request(
      'http://localhost/api/sales/products/visual-search/status',
      {},
      env
    );
    expect(statusRes.status).toBe(200);
    const statusJson = await statusRes.json();
    expect(statusJson.data).toMatchObject({
      enabled: true,
      available: true,
      indexedImageCount: 2,
    });

    // 4. Multipart visual search returns hydrated SalesProductCardDTO + visualMatch
    const fd = new FormData();
    fd.append('image', new Blob([FAKE_JPEG], { type: 'image/jpeg' }), 'crop.jpg');
    fd.append('stockState', 'in_stock');

    const searchRes = await salesApp.request(
      'http://localhost/api/sales/products/visual-search',
      { method: 'POST', body: fd },
      env
    );
    expect(searchRes.status).toBe(200);
    const searchJson = await searchRes.json();
    expect(searchJson.data).toHaveLength(1);
    expect(searchJson.data[0]).toMatchObject({
      id: 'p-1',
      name: '大号克劳丁汤盘',
      price: 1100,
      availableQuantity: 4,
      visualMatch: expect.objectContaining({ tier: 'high', matchedFileId: 'f-1' }),
    });

    // 5. Spoofed SVG returns 400
    const badFd = new FormData();
    badFd.append('image', new Blob(['<svg></svg>'], { type: 'image/jpeg' }), 'evil.jpg');
    const badRes = await salesApp.request(
      'http://localhost/api/sales/products/visual-search',
      { method: 'POST', body: badFd },
      env
    );
    expect(badRes.status).toBe(400);

    // 6. Outbox consumer marks new image pending & removed image deleted without calling AI
    sqlite.exec(`
      INSERT INTO files (id, storage_key, is_deleted) VALUES ('f-new', 'f-new', 0);
      UPDATE products SET images = '["f-new"]' WHERE id = 'p-1';
    `);
    const dirtyRes = await markVisualIndexDirty({
      db: env.DB,
      env,
      event: { aggregate_type: 'product', aggregate_id: 'p-1', event_type: 'product_updated', payload_json: '{}' },
    });
    expect(dirtyRes.markedDeleted).toBe(1);
    expect(dirtyRes.markedPending).toBe(1);

    // 7. Manage status route exposes admin observability (admin role passes requirePermission)
    const manageApp = new Hono();
    manageApp.use('*', async (c, next) => {
      c.set('user', { id: 'admin-1', role: 'admin', permissions: ['*'] });
      await next();
    });
    manageApp.route('/api/manage/visual-search', manageVisualSearchRoutes);
    manageApp.onError(errorHandler);

    const adminRes = await manageApp.request(
      'http://localhost/api/manage/visual-search/status',
      {},
      env
    );
    expect(adminRes.status).toBe(200);
    const adminJson = await adminRes.json();
    expect(adminJson.data.embeddings.deleted).toBe(1);
    expect(adminJson.data.embeddings.pending).toBe(1);

    // 8. Quota exhausted returns 429 with Retry-After header
    const tightFixture = setupFixture({ VISUAL_SEARCH_DAILY_NEURON_CAP: '100', VISUAL_SEARCH_ONLINE_SHARE: '0.5' });
    const tightSvc = new VisualSearchService(tightFixture.env);
    await tightSvc.enqueueMissingSellableImages();
    await tightSvc.syncPendingBatch({ maxItems: 10 });
    // Consume online quota directly (50 neurons = 2 calls)
    await tightSvc.quotaGuard.tryConsume('online');
    await tightSvc.quotaGuard.tryConsume('online');

    const fd429 = new FormData();
    fd429.append('image', new Blob([FAKE_JPEG], { type: 'image/jpeg' }), 'crop.jpg');
    const res429 = await salesApp.request(
      'http://localhost/api/sales/products/visual-search',
      { method: 'POST', body: fd429 },
      tightFixture.env
    );
    expect(res429.status).toBe(429);
    expect(Number(res429.headers.get('Retry-After'))).toBeGreaterThan(0);

    tightFixture.sqlite.close();
    sqlite.close();
  });
});
