import { describe, expect, it, vi } from 'vitest';
import { OrderStatsRepository } from '../OrderStatsRepository.js';

function createDb() {
  const sqlCalls = [];
  return {
    sqlCalls,
    prepare: vi.fn((sql) => {
      sqlCalls.push(String(sql || ''));
      const statement = {
        bind: vi.fn(() => statement),
        first: vi.fn(async () => ({ count: 0 })),
        all: vi.fn(async () => ({ results: [] })),
      };
      return statement;
    }),
  };
}

function orderSqlCalls(db) {
  return db.sqlCalls.filter((sql) => /\bFROM\s+orders\b/i.test(sql));
}

describe('OrderStatsRepository archived order filtering', () => {
  it('excludes archived orders from salesperson and admin order statistics', async () => {
    const db = createDb();
    const repo = new OrderStatsRepository(db);

    await repo.getSalesStats('sales-1', 1710000000000);
    await repo.getSalesFullStats('sales-1', 1710000000000);
    await repo.getAdminStats(1710000000000, 1709400000000, 1708000000000);

    for (const sql of orderSqlCalls(db)) {
      expect(sql).toContain('archived_at IS NULL');
    }
  });

  it('excludes archived orders from trend, ranking, and profit statistics', async () => {
    const db = createDb();
    const repo = new OrderStatsRepository(db);

    await repo.getTodayHourlyTrend(1710000000000);
    await repo.getLast7DaysOrderTrend(1710000000000);
    await repo.getLast7DaysPendingTrend(1710000000000);
    await repo.getSalesTrend(1710000000000);
    await repo.getStatusDistribution();
    await repo.getTopProducts();
    await repo.getSalespersonStats();
    await repo.getProfitSummary(1710000000000);
    await repo.getProfitTrend(1710000000000);
    await repo.getProfitByProduct();

    for (const sql of orderSqlCalls(db)) {
      expect(sql).toContain('archived_at IS NULL');
    }
  });

  it('deducts cancelled_qty from cost and excludes draft/cancelled purchase orders in real SQLite (H-10)', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`
      CREATE TABLE orders (id TEXT PRIMARY KEY, status TEXT, created_at INTEGER, archived_at INTEGER);
      CREATE TABLE product_variants (id TEXT PRIMARY KEY, price REAL, cost_price REAL);
      CREATE TABLE order_lines (
        id TEXT PRIMARY KEY,
        order_id TEXT,
        product_id TEXT,
        variant_id TEXT,
        snapshot_name TEXT,
        ordered_qty INTEGER,
        cancelled_qty INTEGER DEFAULT 0,
        unit_price REAL
      );
      CREATE TABLE purchase_orders (id TEXT PRIMARY KEY, status TEXT);
      CREATE TABLE order_returns (
        id TEXT PRIMARY KEY,
        order_id TEXT,
        order_line_id TEXT,
        quantity INTEGER DEFAULT 0,
        status TEXT DEFAULT 'restocked'
      );
      CREATE TABLE purchase_order_items (
        id TEXT PRIMARY KEY,
        po_id TEXT,
        order_line_id TEXT,
        pre_order_id TEXT,
        product_id TEXT,
        variant_id TEXT,
        quantity INTEGER,
        received_qty INTEGER DEFAULT 0,
        cancelled_qty INTEGER DEFAULT 0,
        display_status TEXT DEFAULT 'open',
        unit_cost REAL,
        allocated_freight REAL DEFAULT 0,
        allocated_tariff REAL DEFAULT 0
      );

      INSERT INTO product_variants VALUES ('v1', 200, 80);
      INSERT INTO orders VALUES ('o1', 'confirmed', 1710000100000, NULL);
      -- ordered 5, cancelled 2 => net qty = 3; revenue = 3 * 200 = 600
      INSERT INTO order_lines VALUES ('ol1', 'o1', 'p1', 'v1', '阿德莱德餐盘', 5, 2, 200);

      -- Draft & cancelled POs have bogus unit_cost 999 and must be ignored; ordered PO has unit_cost 90 + freight 10 = 100
      INSERT INTO purchase_orders VALUES ('po_draft', 'draft'), ('po_cancel', 'cancelled'), ('po_valid', 'ordered');
      INSERT INTO purchase_order_items (id, po_id, order_line_id, pre_order_id, product_id, variant_id, quantity, unit_cost, allocated_freight, allocated_tariff) VALUES
        ('poi_d', 'po_draft', 'ol1', 'o1', 'p1', 'v1', 3, 999, 0, 0),
        ('poi_c', 'po_cancel', 'ol1', 'o1', 'p1', 'v1', 3, 888, 0, 0),
        ('poi_v', 'po_valid', 'ol1', 'o1', 'p1', 'v1', 3, 90, 10, 0);
    `);

    const d1 = {
      prepare(sql) {
        const stmt = sqlite.prepare(sql);
        const bind = (...args) => ({
          bind: (...next) => bind(...next),
          first: async () => stmt.get(...args) ?? null,
          all: async () => ({ results: stmt.all(...args) }),
        });
        return bind();
      },
    };

    const repo = new OrderStatsRepository(d1);
    const summary = await repo.getProfitSummary();
    const byProduct = await repo.getProfitByProduct(5);

    // Net qty 3 * unit cost 100 = 300; revenue = 600; profit = 300
    expect(summary).toEqual(
      expect.objectContaining({
        totalRevenue: 600,
        totalCost: 300,
        totalProfit: 300,
        margin: 50,
      })
    );
    expect(byProduct).toEqual([
      expect.objectContaining({
        productName: '阿德莱德餐盘',
        revenue: 600,
        cost: 300,
        profit: 300,
      }),
    ]);
    sqlite.close();
  });
});
