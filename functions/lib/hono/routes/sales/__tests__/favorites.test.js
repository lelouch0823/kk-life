import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const mocks = vi.hoisted(() => ({
  scheduleAuditEvent: vi.fn(),
}));

vi.mock('../../../_shared/audit-helpers.js', async () => {
  const actual = await vi.importActual('../../../_shared/audit-helpers.js');
  return {
    ...actual,
    scheduleAuditEvent: mocks.scheduleAuditEvent,
  };
});

import favoritesApp from '../favorites.js';

function createTestEnv() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  sqlite.exec(`
    CREATE TABLE salespersons (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      store TEXT,
      access_token TEXT NOT NULL UNIQUE,
      password_hash TEXT,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE products (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      spu TEXT UNIQUE,
      category TEXT,
      brand TEXT,
      series TEXT,
      currency TEXT DEFAULT 'CNY',
      images TEXT DEFAULT '[]',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE product_variants (
      id TEXT PRIMARY KEY,
      product_id TEXT NOT NULL,
      sku TEXT UNIQUE,
      price REAL,
      stock_quantity INTEGER DEFAULT 0,
      options_values TEXT DEFAULT '{}',
      status TEXT DEFAULT 'active',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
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
      available INTEGER DEFAULT 0
    );
    CREATE TABLE product_projection (
      product_id TEXT PRIMARY KEY,
      min_price REAL DEFAULT 0,
      total_stock INTEGER DEFAULT 0,
      total_available INTEGER DEFAULT 0,
      active_variant_count INTEGER DEFAULT 0,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
    );
    CREATE TABLE purchase_orders (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL
    );
    CREATE TABLE purchase_order_items (
      id TEXT PRIMARY KEY,
      po_id TEXT NOT NULL,
      variant_id TEXT NOT NULL,
      quantity INTEGER DEFAULT 0,
      received_qty INTEGER DEFAULT 0,
      cancelled_qty INTEGER DEFAULT 0
    );
  `);
  sqlite.exec(
    fs.readFileSync(path.resolve(process.cwd(), 'migrations/0121_sales_favorites.sql'), 'utf8')
  );

  const ts = Date.now();
  sqlite
    .prepare(
      `INSERT INTO salespersons (id, name, store, access_token, password_hash, is_active, created_at, updated_at)
       VALUES ('sp-1', 'Alice', 'Flagship', 'tok-1', 'hash-1', 1, ?, ?)`
    )
    .run(ts, ts);
  sqlite
    .prepare(
      `INSERT INTO products (id, name, brand, series, category, spu, currency, images, created_at, updated_at)
       VALUES ('prod-1', '釉下青花杯', 'BrandA', 'Cup', '茶具', 'SPU-100', 'CNY', '["img-1"]', ?, ?)`
    )
    .run(ts, ts);
  sqlite
    .prepare(
      `INSERT INTO product_variants (id, product_id, sku, price, stock_quantity, status, created_at, updated_at)
       VALUES ('var-1', 'prod-1', 'SKU-100', 320, 8, 'active', ?, ?)`
    )
    .run(ts, ts);
  sqlite
    .prepare(
      `INSERT INTO product_projection (product_id, min_price, total_stock, total_available, active_variant_count, updated_at)
       VALUES ('prod-1', 320, 8, 8, 1, ?)`
    )
    .run(ts);

  const makeStatement = (sql, boundArgs = []) => ({
    bind(...args) {
      return makeStatement(sql, args);
    },
    async first() {
      const row = sqlite.prepare(sql).get(...boundArgs);
      return row === undefined ? null : { ...row };
    },
    async all() {
      return { results: sqlite.prepare(sql).all(...boundArgs).map((r) => ({ ...r })) };
    },
    async run() {
      const info = sqlite.prepare(sql).run(...boundArgs);
      return { success: true, meta: { changes: Number(info?.changes || 0) } };
    },
  });

  return {
    DB: {
      prepare: (sql) => makeStatement(sql),
    },
  };
}

function createApp() {
  const app = new Hono();
  app.onError((err, c) =>
    c.json(
      { success: false, error: err?.message || 'Internal Error' },
      Number(err?.statusCode || 500)
    )
  );
  app.use('/api/sales/favorites/*', async (c, next) => {
    c.set('salesperson', { id: 'sp-1', name: 'Alice' });
    await next();
  });
  app.use('/api/sales/favorites', async (c, next) => {
    c.set('salesperson', { id: 'sp-1', name: 'Alice' });
    await next();
  });
  app.route('/api/sales/favorites', favoritesApp);
  return app;
}

describe('sales favorites Hono routes', () => {
  let env;
  let app;

  beforeEach(() => {
    vi.clearAllMocks();
    env = createTestEnv();
    app = createApp();
  });

  it('handles add, list, summary, and remove favorite lifecycle with audit events', async () => {
    const addRes = await app.request(
      'http://localhost/api/sales/favorites',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ productId: 'prod-1' }),
      },
      env
    );
    expect(addRes.status).toBe(201);

    const listRes = await app.request(
      'http://localhost/api/sales/favorites?page=1&limit=20',
      { method: 'GET' },
      env
    );
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json();
    expect(listBody.data).toHaveLength(1);
    expect(listBody.data[0].id).toBe('prod-1');
    expect(listBody.data[0].availableQuantity).toBe(8);
    expect(listBody.data[0]).not.toHaveProperty('cost_price');

    const summaryRes = await app.request(
      'http://localhost/api/sales/favorites/summary',
      { method: 'GET' },
      env
    );
    const summaryBody = await summaryRes.json();
    expect(summaryBody.data.totalCount).toBe(1);
    expect(summaryBody.data.productIds).toEqual(['prod-1']);

    const delRes = await app.request(
      'http://localhost/api/sales/favorites/prod-1',
      { method: 'DELETE' },
      env
    );
    expect(delRes.status).toBe(200);
    expect(mocks.scheduleAuditEvent).toHaveBeenCalledTimes(2);
  });

  it('rejects empty productId with 400 validation error', async () => {
    const res = await app.request(
      'http://localhost/api/sales/favorites',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ productId: '   ' }),
      },
      env
    );
    expect(res.status).toBe(400);
  });
});
