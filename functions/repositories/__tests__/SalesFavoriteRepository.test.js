import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_FAVORITES_PER_SALESPERSON,
  SalesFavoriteRepository,
} from '../SalesFavoriteRepository.js';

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

  it('blocks non-sellable boutique/tester/demo products by Chinese category name and product_categories', async () => {
    const adapter = createSqliteD1Adapter();
    adapter.sqlite.exec(`
      CREATE TABLE categories (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        parent_id TEXT,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE product_categories (
        product_id TEXT NOT NULL,
        category_id TEXT NOT NULL,
        PRIMARY KEY (product_id, category_id)
      );
    `);
    seedBaseData(adapter.sqlite);
    const ts = Date.now();
    // 1. 直接挂中文非卖分类名（原代码误用 ID 过滤导致放行）
    adapter.sqlite.exec(`
      INSERT INTO products (id, name, brand, series, category, spu, currency, images, created_at, updated_at)
        VALUES ('prod-tester', '试香装', 'BrandA', 'VM', '香水与香氛试用装', 'SPU-VM1', 'CNY', '[]', ${ts}, ${ts});
      INSERT INTO product_projection (product_id, min_price, total_stock, total_available, active_variant_count, updated_at)
        VALUES ('prod-tester', 0, 5, 5, 1, ${ts});

      -- 2. 主分类看似可售，但经 product_categories 挂载到非卖分类树
      INSERT INTO categories (id, name, parent_id, sort_order) VALUES
        ('cat_boutique_vm', '专柜物料与试用装', NULL, 70),
        ('cat_vm_props', '陈列道具与展示底座', 'cat_boutique_vm', 730);
      INSERT INTO products (id, name, brand, series, category, spu, currency, images, created_at, updated_at)
        VALUES ('prod-vm-rel', '亚克力托架', 'BrandA', 'VM', '托盘', 'SPU-VM2', 'CNY', '[]', ${ts}, ${ts});
      INSERT INTO product_projection (product_id, min_price, total_stock, total_available, active_variant_count, updated_at)
        VALUES ('prod-vm-rel', 0, 5, 5, 1, ${ts});
      INSERT INTO product_categories (product_id, category_id) VALUES ('prod-vm-rel', 'cat_vm_props');
    `);

    const strictRepo = new SalesFavoriteRepository(adapter.db);
    await expect(
      strictRepo.addFavorite('sp-1', { productId: 'prod-tester' })
    ).rejects.toThrow('商品不存在或已下架');
    await expect(
      strictRepo.addFavorite('sp-1', { productId: 'prod-vm-rel' })
    ).rejects.toThrow('商品不存在或已下架');

    // 即便历史表里已存在脏收藏记录，摘要与分页查询也会自动过滤
    adapter.sqlite.exec(`
      INSERT INTO sales_favorites (id, salesperson_id, product_id, created_at, updated_at)
      VALUES ('fav-dirty-1', 'sp-1', 'prod-tester', ${ts}, ${ts}),
             ('fav-dirty-2', 'sp-1', 'prod-vm-rel', ${ts}, ${ts});
    `);
    expect((await strictRepo.getSummary('sp-1')).productIds).toEqual([]);
    expect((await strictRepo.listFavorites('sp-1')).total).toBe(0);
  });

  it('uses atomic conditional INSERT ... SELECT for max favorites cap', async () => {
    const executedSql = [];
    const db = {
      prepare(sql) {
        executedSql.push(sql);
        const stmt = {
          bind() {
            return stmt;
          },
          async first() {
            if (sql.includes('FROM sqlite_master')) return null;
            if (sql.includes('FROM products p')) return { id: 'prod-1', name: '青瓷茶壶' };
            return null;
          },
          async run() {
            return { success: true, meta: { changes: 0 } };
          },
        };
        return stmt;
      },
    };
    const mockRepo = new SalesFavoriteRepository(db);
    await expect(mockRepo.addFavorite('sp-1', { productId: 'prod-1' })).rejects.toThrow(
      '最多支持收藏 1000 款商品'
    );
    expect(
      executedSql.some((sql) =>
        /INSERT INTO sales_favorites[\s\S]*SELECT[\s\S]*WHERE\s*\(\s*SELECT COUNT\(\*\)/i.test(sql)
      )
    ).toBe(true);
  });

  it('prunes stale archived favorites when physical rows hit MAX_FAVORITES_PER_SALESPERSON and searches active upstream codes', async () => {
    const adapter = createSqliteD1Adapter();
    adapter.sqlite.exec(`
      CREATE TABLE variant_upstream_codes (
        id TEXT PRIMARY KEY,
        product_id TEXT NOT NULL,
        variant_id TEXT,
        system_code TEXT,
        supplier_code TEXT,
        system_code_norm TEXT,
        supplier_code_norm TEXT,
        status TEXT NOT NULL DEFAULT 'active'
      );
    `);
    seedBaseData(adapter.sqlite);
    const ts = Date.now();

    // 插入活跃款号与已归档规格款号
    adapter.sqlite.exec(`
      INSERT INTO variant_upstream_codes (id, product_id, variant_id, system_code, supplier_code, system_code_norm, supplier_code_norm, status)
      VALUES
        ('uc-active', 'prod-1', 'var-prod-1', 'OQ6NU2620', 'TSCALX2-DL', 'oq6nu2620', 'tscalx2dl', 'active'),
        ('uc-archived-pv', 'prod-archived', 'var-prod-archived', 'DEAD999', 'DEAD-SUP', 'dead999', 'deadsup', 'active');
    `);

    // 预塞 MAX_FAVORITES_PER_SALESPERSON 条已下架商品的僵尸收藏记录，验证不会锁死新收藏
    const insertDeadProd = adapter.sqlite.prepare(
      `INSERT INTO products (id, name, spu, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`
    );
    const insertDeadProj = adapter.sqlite.prepare(
      `INSERT INTO product_projection (product_id, active_variant_count, updated_at) VALUES (?, 0, ?)`
    );
    const insertFav = adapter.sqlite.prepare(
      `INSERT INTO sales_favorites (id, salesperson_id, product_id, created_at, updated_at) VALUES (?, 'sp-1', ?, ?, ?)`
    );
    adapter.sqlite.exec('BEGIN');
    for (let i = 0; i < MAX_FAVORITES_PER_SALESPERSON; i++) {
      const pid = `dead-p-${i}`;
      insertDeadProd.run(pid, `下架款-${i}`, `DEAD-SPU-${i}`, ts, ts);
      insertDeadProj.run(pid, ts);
      insertFav.run(`dead-fav-${i}`, pid, ts, ts);
    }
    adapter.sqlite.exec('COMMIT');

    const fullRepo = new SalesFavoriteRepository(adapter.db);
    const added = await fullRepo.addFavorite('sp-1', { productId: 'prod-1' });
    expect(added.created).toBe(true);

    // 按上游款号搜索命中在售收藏商品
    const codeHit = await fullRepo.listFavorites('sp-1', { search: 'tscalx2-dl' });
    expect(codeHit.total).toBe(1);
    expect(codeHit.items[0].id).toBe('prod-1');
  });
});
