import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { SalesFavoriteRepository } from '../SalesFavoriteRepository.js';

function createSqliteD1Adapter() {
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
    CREATE TABLE product_projection (
      product_id TEXT PRIMARY KEY,
      min_price REAL DEFAULT 0,
      total_stock INTEGER DEFAULT 0,
      total_available INTEGER DEFAULT 0,
      active_variant_count INTEGER DEFAULT 0,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
    );
  `);

  sqlite.exec(
    fs.readFileSync(path.resolve(process.cwd(), 'migrations/0121_sales_favorites.sql'), 'utf8')
  );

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
    sqlite,
    db: {
      prepare: (sql) => makeStatement(sql),
    },
  };
}

function seedBaseData(sqlite) {
  const ts = Date.now();
  sqlite
    .prepare(
      `INSERT INTO salespersons (id, name, store, access_token, password_hash, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?)`
    )
    .run('sp-1', 'Alice', 'Flagship', 'tok-1', 'hash-1', ts, ts);
  sqlite
    .prepare(
      `INSERT INTO salespersons (id, name, store, access_token, password_hash, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?)`
    )
    .run('sp-2', 'Bob', 'Branch', 'tok-2', 'hash-2', ts, ts);

  const products = [
    ['prod-1', '青瓷茶壶', 'BrandA', 'Tea', '茶具', 'SPU-001', 1280, 'active'],
    ['prod-2', '暖白骨瓷餐盘', 'BrandB', 'Table', '餐具', 'SPU-002', 680, 'active'],
    ['prod-archived', '已归档样盘', 'BrandC', 'Old', '餐具', 'SPU-999', 300, 'archived'],
  ];

  for (const [id, name, brand, series, category, spu, price, status] of products) {
    sqlite
      .prepare(
        `INSERT INTO products (id, name, brand, series, category, spu, currency, images, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'CNY', '[]', ?, ?)`
      )
      .run(id, name, brand, series, category, spu, ts, ts);

    sqlite
      .prepare(
        `INSERT INTO product_variants (id, product_id, sku, price, stock_quantity, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 10, ?, ?, ?)`
      )
      .run(
        `var-${id}`,
        id,
        `SKU-${id}`,
        price,
        status === 'active' ? 'active' : 'archived',
        ts,
        ts
      );

    sqlite
      .prepare(
        `INSERT INTO product_projection (product_id, min_price, total_stock, total_available, active_variant_count, updated_at)
         VALUES (?, ?, 10, 10, ?, ?)`
      )
      .run(id, price, status === 'active' ? 1 : 0, ts);
  }
}

describe('SalesFavoriteRepository', () => {
  let repo;

  beforeEach(() => {
    const adapter = createSqliteD1Adapter();
    seedBaseData(adapter.sqlite);
    repo = new SalesFavoriteRepository(adapter.db);
  });

  it('adds, deduplicates, filters, isolates per salesperson, and removes favorites', async () => {
    await expect(
      repo.addFavorite('sp-1', { productId: 'prod-archived' })
    ).rejects.toThrow('商品不存在或已下架');

    const first = await repo.addFavorite('sp-1', { productId: 'prod-1' });
    expect(first.created).toBe(true);

    // 重复收藏幂等
    const second = await repo.addFavorite('sp-1', { productId: 'prod-1' });
    expect(second.created).toBe(false);

    await repo.addFavorite('sp-1', { productId: 'prod-2' });
    await repo.addFavorite('sp-2', { productId: 'prod-2' });

    const summarySp1 = await repo.getSummary('sp-1');
    expect(summarySp1.totalCount).toBe(2);
    expect(summarySp1.productIds).toHaveLength(2);

    const summarySp2 = await repo.getSummary('sp-2');
    expect(summarySp2.totalCount).toBe(1);
    expect(summarySp2.productIds).toEqual(['prod-2']);

    const searchResult = await repo.listFavorites('sp-1', { search: '青瓷' });
    expect(searchResult.total).toBe(1);
    expect(searchResult.items[0].id).toBe('prod-1');

    const removed = await repo.removeFavorite('sp-1', 'prod-1');
    expect(removed.removed).toBe(true);
    expect((await repo.getSummary('sp-1')).productIds).toEqual(['prod-2']);
    // 不影响 sp-2 的收藏
    expect((await repo.getSummary('sp-2')).productIds).toEqual(['prod-2']);
  });
});
