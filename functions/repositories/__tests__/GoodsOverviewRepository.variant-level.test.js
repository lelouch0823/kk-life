// @vitest-environment node
import { DatabaseSync } from 'node:sqlite';
import { describe, it, expect, vi } from 'vitest';
import { GoodsOverviewRepository } from '../GoodsOverviewRepository.js';

function createMockDb(results = []) {
  const stmt = {
    bind: vi.fn(() => stmt),
    all: vi.fn(async () => ({ results })),
  };
  return {
    prepare: vi.fn(() => stmt),
    _stmt: stmt,
  };
}

describe('GoodsOverviewRepository variant-level', () => {
  it('reads list demand from variant_demand_projection instead of raw order_lines aggregation', async () => {
    const db = createMockDb([
      {
        id: 'var-1',
        variant_id: 'var-1',
        product_id: 'prod-1',
        product_code: 'P0001',
        variant_code: 'V0001',
        name: 'Tee',
        sku: 'TEE-YELLOW-S',
        brand: 'KK',
        category: 'Top',
        stock_quantity: 7,
        on_hand: 7,
        reserved: 2,
        available: 3,
        alert_threshold: 2,
        images: '[]',
        confirmed_qty: 2,
        production_qty: 0,
        shipping_qty: 0,
        arrived_qty: 0,
        total_demand: 2,
        order_count: 1,
        order_ids: 'o-1',
        shortage: -1,
        avg_unit_cost: 1,
        avg_freight: 0.2,
        avg_tariff: 0.1,
      },
    ]);

    const repo = new GoodsOverviewRepository(db);
    const list = await repo.getList({ sort: 'shortage' });

    const sql = db.prepare.mock.calls[0][0];
    expect(sql).toContain('FROM variant_demand_projection');
    expect(sql).toContain('FROM active_demand vdp');
    expect(sql).toContain('LEFT JOIN variant_snapshot_projection demand_snapshot');
    expect(sql).toContain('vdp.variant_id');
    expect(sql).not.toContain('FROM order_lines ol');
    expect(sql).not.toContain('FROM order_lines AS ol');
    expect(sql).not.toContain('JOIN orders o ON o.id = ol.order_id');
    expect(sql).not.toContain('MAX(ol.ordered_qty - ol.cancelled_qty - ol.shipped_qty, 0)');
    expect(sql).toContain('inventory_balances');
    expect(list[0].id).toBe('var-1');
    expect(list[0].productId).toBe('prod-1');
    expect(list[0].productCode).toBe('P0001');
    expect(list[0].variantCode).toBe('V0001');
    expect(list[0].stockQuantity).toBe(7);
    // on_hand=7, total_demand=2, in_transit=0 -> shortage = MAX(2 - 7, 0) = 0（不再误减 available=3）
    expect(list[0].shortage).toBe(0);
    expect(list[0].grossShortage).toBe(0);
    expect(list[0].inTransitQty).toBe(0);
    expect(list[0].orderIds).toEqual(['o-1']);
  });

  it('builds summary from variant_demand_projection and distinct status order counts', async () => {
    const statusOrdersStmt = {
      bind: vi.fn(() => statusOrdersStmt),
      all: vi.fn(async () => ({
        results: [{ status: 'confirmed', order_count: 1 }],
      })),
    };
    const summaryStmt = {
      bind: vi.fn(() => summaryStmt),
      all: vi.fn(async () => ({
        results: [
          {
            total_products: 1,
            total_demand: 2,
            confirmed_products: 1,
            production_products: 0,
            shipping_products: 0,
            arrived_products: 0,
            confirmed_qty: 2,
            production_qty: 0,
            shipping_qty: 0,
            arrived_qty: 0,
          },
        ],
      })),
    };
    const shortageStmt = {
      bind: vi.fn(() => shortageStmt),
      all: vi.fn(async () => ({ results: [{ count: 1 }] })),
    };
    const db = {
      prepare: vi
        .fn()
        .mockReturnValueOnce(statusOrdersStmt)
        .mockReturnValueOnce(summaryStmt)
        .mockReturnValueOnce(shortageStmt),
    };

    const repo = new GoodsOverviewRepository(db);
    const summary = await repo.getSummary();

    expect(db.prepare.mock.calls[0][0]).toContain('COUNT(DISTINCT o.id) AS order_count');
    expect(db.prepare.mock.calls[1][0]).toContain('FROM variant_demand_projection vdp');
    expect(db.prepare.mock.calls[2][0]).toContain('po_transit');
    expect(summary.totalDemand).toBe(2);
    expect(summary.shortageCount).toBe(1);
    expect(summary.byStatus.confirmed.count).toBe(1);
  });

  it('builds available filters from variant_demand_projection-backed demand', async () => {
    const categoryStmt = {
      bind: vi.fn(() => categoryStmt),
      all: vi.fn(async () => ({ results: [{ category: 'Top' }] })),
    };
    const brandStmt = {
      bind: vi.fn(() => brandStmt),
      all: vi.fn(async () => ({ results: [{ brand: 'KK' }] })),
    };
    const db = {
      prepare: vi.fn().mockReturnValueOnce(categoryStmt).mockReturnValueOnce(brandStmt),
    };

    const repo = new GoodsOverviewRepository(db);
    const filters = await repo.getAvailableFilters();

    expect(db.prepare.mock.calls[0][0]).toContain('FROM variant_demand_projection vdp');
    expect(db.prepare.mock.calls[0][0]).not.toContain('FROM order_lines ol');
    expect(db.prepare.mock.calls[0][0]).not.toContain('FROM order_lines AS ol');
    expect(db.prepare.mock.calls[1][0]).toContain('FROM variant_demand_projection vdp');
    expect(db.prepare.mock.calls[1][0]).not.toContain('FROM order_lines ol');
    expect(db.prepare.mock.calls[1][0]).not.toContain('FROM order_lines AS ol');
    expect(filters).toEqual({
      categories: ['Top'],
      brands: ['KK'],
    });
  });
  it('keeps archived-demand variants in the overview when confirmed order demand still exists', async () => {
    const all = vi.fn(async () => ({
      results: [
        {
          id: 'variant-archived',
          product_id: 'product-1',
          product_code: 'P001',
          variant_code: 'V001',
          name: 'Archived Tee',
          sku: 'TEE-ARCHIVED',
          brand: 'KK',
          category: 'tops',
          stock_quantity: 1,
          on_hand: 1,
          reserved: 0,
          available: 1,
          alert_threshold: 5,
          variant_options: '{"Color":"Red"}',
          images: '[]',
          confirmed_qty: 6,
          production_qty: 0,
          shipping_qty: 0,
          arrived_qty: 0,
          total_demand: 6,
          order_count: 1,
          shortage: 5,
        },
      ],
    }));
    const db = {
      prepare: vi.fn(() => ({ bind: vi.fn(() => ({ all })) })),
    };

    const repo = new GoodsOverviewRepository(db);
    const list = await repo.getList({ sort: 'shortage' });
    const listSql = db.prepare.mock.calls[0][0];

    expect(listSql).toContain('FROM variant_demand_projection');
    expect(listSql).toContain('FROM active_demand vdp');
    expect(listSql).not.toContain("pv.status = 'active'");
    expect(list[0]).toEqual(
      expect.objectContaining({
        variantId: 'variant-archived',
        totalDemand: 6,
        availableQuantity: 1,
        shortage: 5,
      })
    );
  });

  it('keeps available brand and category filters when historical demand remains but live variant rows are gone', async () => {
    const db = {
      prepare: vi.fn((sql) => ({
        bind: vi.fn(() => ({
          all: vi.fn(async () => {
            if (sql.includes(' as category')) return { results: [{ category: 'Top' }] };
            if (sql.includes(' as brand')) return { results: [{ brand: 'KK' }] };
            return { results: [] };
          }),
        })),
      })),
    };

    const repo = new GoodsOverviewRepository(db);
    const filters = await repo.getAvailableFilters();
    const sqlCalls = db.prepare.mock.calls.map((call) => call[0]);

    expect(
      sqlCalls.some(
        (sql) => sql.includes('FROM variant_demand_projection vdp') && sql.includes(' as category')
      )
    ).toBe(true);
    expect(
      sqlCalls.some(
        (sql) => sql.includes('FROM variant_demand_projection vdp') && sql.includes(' as brand')
      )
    ).toBe(true);
    expect(filters).toEqual({
      categories: ['Top'],
      brands: ['KK'],
    });
  });

  it('falls back to order-line snapshots in overview list when live product rows are gone', async () => {
    const db = createMockDb([
      {
        id: 'variant-deleted',
        product_id: 'product-deleted',
        product_code: null,
        variant_code: null,
        name: 'Snapshot Tee',
        sku: 'SNAPSHOT-SKU',
        brand: 'Snapshot Brand',
        category: 'Archive Outerwear',
        stock_quantity: 0,
        on_hand: 0,
        reserved: 0,
        available: 0,
        alert_threshold: 10,
        variant_options:
          '{"category":"Archive Outerwear","color":"Black","size":"L","material":"Canvas"}',
        images: '["snapshot-image"]',
        confirmed_qty: 4,
        production_qty: 0,
        shipping_qty: 0,
        arrived_qty: 0,
        total_demand: 4,
        order_count: 1,
        order_ids: 'o-deleted',
        shortage: 4,
        avg_unit_cost: 0,
        avg_freight: 0,
        avg_tariff: 0,
      },
    ]);

    const repo = new GoodsOverviewRepository(db);
    const list = await repo.getList({ sort: 'shortage' });
    const sql = db.prepare.mock.calls[0][0];

    expect(sql).toContain('LEFT JOIN variant_snapshot_projection demand_snapshot');
    expect(sql).toContain('snapshot_name');
    expect(sql).toContain('snapshot_sku');
    expect(sql).toContain('snapshot_brand');
    expect(sql).toContain('snapshot_category');
    expect(sql).toContain('current_category');
    expect(sql).toContain('original_category');
    expect(sql).toContain('snapshot_image');
    expect(sql).toContain('snapshot_specs');
    expect(list[0]).toEqual(
      expect.objectContaining({
        variantId: 'variant-deleted',
        name: 'Snapshot Tee',
        sku: 'SNAPSHOT-SKU',
        brand: 'Snapshot Brand',
        category: 'Archive Outerwear',
        variantLabel: 'Black / Canvas / L',
        images: ['snapshot-image'],
        orderIds: ['o-deleted'],
        shortage: 4,
      })
    );
  });

  it('INV-03 real SQLite: on_hand=10 demand=6 yields shortage=0, deducts in-transit PO qty, and counts distinct orders per status', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`
      CREATE TABLE products (id TEXT PRIMARY KEY, product_code TEXT, name TEXT, spu TEXT, brand TEXT, category TEXT, images TEXT);
      CREATE TABLE product_variants (id TEXT PRIMARY KEY, product_id TEXT, variant_code TEXT, sku TEXT, options_values TEXT, stock_quantity INTEGER, alert_threshold INTEGER, image_id TEXT);
      CREATE TABLE inventory_balances (variant_id TEXT PRIMARY KEY, on_hand INTEGER, reserved INTEGER, available INTEGER);
      CREATE TABLE files (id TEXT PRIMARY KEY, storage_key TEXT, is_deleted INTEGER DEFAULT 0);
      CREATE TABLE variant_demand_projection (variant_id TEXT PRIMARY KEY, confirmed_qty INTEGER, production_qty INTEGER, shipping_qty INTEGER, arrived_qty INTEGER, total_demand INTEGER, order_count INTEGER, order_ids TEXT);
      CREATE TABLE variant_snapshot_projection (variant_id TEXT PRIMARY KEY, product_id TEXT, snapshot_name TEXT, snapshot_sku TEXT, snapshot_brand TEXT, snapshot_category TEXT, current_brand TEXT, original_brand TEXT, current_category TEXT, original_category TEXT, snapshot_specs TEXT, snapshot_image TEXT);
      CREATE TABLE purchase_orders (id TEXT PRIMARY KEY, status TEXT);
      CREATE TABLE purchase_order_items (id TEXT PRIMARY KEY, po_id TEXT, variant_id TEXT, quantity INTEGER, received_qty INTEGER, cancelled_qty INTEGER, unit_cost REAL, allocated_freight REAL, allocated_tariff REAL);
      CREATE TABLE orders (id TEXT PRIMARY KEY, status TEXT, archived_at INTEGER);
      CREATE TABLE order_lines (id TEXT PRIMARY KEY, order_id TEXT, variant_id TEXT, ordered_qty INTEGER, cancelled_qty INTEGER, shipped_qty INTEGER);

      INSERT INTO products VALUES ('p-1', 'P1', 'Tee', 'SPU1', 'KK', 'Top', '[]');
      INSERT INTO product_variants VALUES
        ('v-covered', 'p-1', 'V1', 'SKU-1', '{}', 10, 2, NULL),
        ('v-transit', 'p-1', 'V2', 'SKU-2', '{}', 2, 2, NULL);
      -- v-covered: on_hand=10, reserved=6, available=4, total_demand=6 => shortage MUST be 0 (not 2!)
      -- v-transit: on_hand=2, reserved=8, available=0, total_demand=8, in_transit=4 => gross=6, shortage=2
      INSERT INTO inventory_balances VALUES
        ('v-covered', 10, 6, 4),
        ('v-transit', 2, 8, 0);
      INSERT INTO variant_demand_projection VALUES
        ('v-covered', 6, 0, 0, 0, 6, 1, 'ord-1'),
        ('v-transit', 5, 3, 0, 0, 8, 2, 'ord-1,ord-2');
      INSERT INTO purchase_orders VALUES ('po-ship', 'shipping'), ('po-draft', 'draft');
      INSERT INTO purchase_order_items VALUES
        ('poi-1', 'po-ship', 'v-transit', 5, 1, 0, 20, 0, 0),
        ('poi-2', 'po-draft', 'v-transit', 10, 0, 0, 20, 0, 0);
      INSERT INTO orders VALUES
        ('ord-1', 'confirmed', NULL),
        ('ord-2', 'production', NULL),
        ('ord-3', 'confirmed', 999);
      -- ord-1 has 2 lines across 2 variants: COUNT(DISTINCT o.id) must be 1, NOT 2!
      INSERT INTO order_lines VALUES
        ('ol-1', 'ord-1', 'v-covered', 6, 0, 0),
        ('ol-2', 'ord-1', 'v-transit', 5, 0, 0),
        ('ol-3', 'ord-2', 'v-transit', 3, 0, 0),
        ('ol-4', 'ord-3', 'v-covered', 1, 0, 0);
    `);

    const db = {
      prepare(sql) {
        let bound = [];
        const stmt = {
          bind(...params) {
            bound = params;
            return stmt;
          },
          async all() {
            return { results: sqlite.prepare(sql).all(...bound) };
          },
        };
        return stmt;
      },
    };

    const repo = new GoodsOverviewRepository(db);
    const list = await repo.getList({ sort: 'shortage' });
    const byId = new Map(list.map((item) => [item.variantId, item]));
    expect(byId.get('v-covered')).toMatchObject({
      stockQuantity: 10,
      totalDemand: 6,
      inTransitQty: 0,
      grossShortage: 0,
      shortage: 0,
    });
    expect(byId.get('v-transit')).toMatchObject({
      stockQuantity: 2,
      totalDemand: 8,
      inTransitQty: 4,
      grossShortage: 6,
      shortage: 2,
    });

    const shortageOnly = await repo.getList({ shortageOnly: true });
    expect(shortageOnly.map((item) => item.variantId)).toEqual(['v-transit']);

    const summary = await repo.getSummary();
    expect(summary.shortageCount).toBe(1);
    expect(summary.byStatus.confirmed.count).toBe(1);
    expect(summary.byStatus.production.count).toBe(1);
    sqlite.close();
  });
});
