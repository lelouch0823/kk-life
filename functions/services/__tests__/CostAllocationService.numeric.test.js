import { describe, expect, it, vi } from 'vitest';
import { CostAllocationService } from '../CostAllocationService.js';

/**
 * 成本分摊数值回归测试（审查 B2）
 *
 * 锁定三个不变量：
 * 1. Σ(单件 allocated_freight × received_qty) === 运费总额（分粒度精确）；
 * 2. allocated_freight / allocated_tariff 是"单件"语义（migration 0035 列注释），
 *    MAC 按 (unit_cost + allocated_*) × qty 计入成本；
 * 3. by_value 按金额比例、by_quantity 按件数比例（不是明细条数）。
 *
 * 旧实现三处缺陷：by_value 把"元"当"分"用（少 100 倍）；两个分布都返回
 * 每明细绝对份额却写入单件列；by_quantity 按明细条数而非件数均摊。
 */

function buildHarness({ po, items }) {
  const updates = [];
  const db = {
    prepare: vi.fn((sql) => ({
      sql,
      bind: vi.fn(function bindStatement(...params) {
        return { sql, params };
      }),
    })),
    batch: vi.fn(async (statements) => {
      for (const statement of statements) {
        if (statement.sql.includes('UPDATE purchase_order_items')) {
          const [allocatedFreight, allocatedTariff, settledLandedCost, id] = statement.params;
          updates.push({
            id,
            allocated_freight: allocatedFreight,
            allocated_tariff: allocatedTariff,
            settled_landed_cost: settledLandedCost,
          });
        }
      }
      return statements.map(() => ({ meta: { changes: 1 } }));
    }),
  };
  const repo = {
    findById: vi.fn(async () => po),
    getItemsForAllocation: vi.fn(async () => items),
  };
  const service = new CostAllocationService(db, { repo });
  return { service, updates };
}

function roundedSum(items, updates, field) {
  const byId = new Map(updates.map((row) => [row.id, row]));
  return (
    Math.round(
      items.reduce(
        (sum, item) => sum + (byId.get(item.id)?.[field] || 0) * getQty(item) * 100,
        0
      )
    ) / 100
  );
}

function getQty(item) {
  return Math.max(Number(item.received_qty) || 0, 0);
}

describe('CostAllocationService numeric invariants', () => {
  it('by_quantity allocates per-unit freight proportional to received quantity', async () => {
    // 1 条 qty=10 + 1 条 qty=1，运费 30 元：旧实现按条数均摊会写入 15 元/条
    //（总计入 165 元）；新实现按件数加权，Σ(单件×数量) === 30
    const items = [
      { id: 'item-1', variant_id: 'var-1', unit_cost: 20, received_qty: 10, allocated_freight: 0, allocated_tariff: 0 },
      { id: 'item-2', variant_id: 'var-2', unit_cost: 20, received_qty: 1, allocated_freight: 0, allocated_tariff: 0 },
    ];
    const { service, updates } = buildHarness({
      po: {
        status: 'completed',
        allocation_method: 'by_quantity',
        actual_shipping_cost: 30,
        actual_tariff_cost: 7,
      },
      items,
    });

    await service.allocateCosts('po-1');

    expect(updates).toHaveLength(2);
    expect(roundedSum(items, updates, 'allocated_freight')).toBe(30);
    expect(roundedSum(items, updates, 'allocated_tariff')).toBe(7);

    const byId = new Map(updates.map((row) => [row.id, row]));
    // 单件值：30 元按 10:1 分配 → [27.27, 2.73] 元/件（分粒度 2727:273）
    expect(byId.get('item-1').allocated_freight).toBeCloseTo(2.727, 3);
    expect(byId.get('item-2').allocated_freight).toBeCloseTo(2.73, 3);
  });

  it('by_value keeps total magnitude (no 1/100 shrink) and follows value weights', async () => {
    // 旧实现 totalCents = Math.round(total)（元当分）：100 元运费只分摊 1 元。
    // 新实现必须保持 Σ(单件×数量) === 100 元
    const items = [
      { id: 'item-1', variant_id: 'var-1', unit_cost: 100, received_qty: 2, allocated_freight: 0, allocated_tariff: 0 },
      { id: 'item-2', variant_id: 'var-2', unit_cost: 50, received_qty: 2, allocated_freight: 0, allocated_tariff: 0 },
    ];
    const { service, updates } = buildHarness({
      po: {
        status: 'completed',
        allocation_method: 'by_value',
        actual_shipping_cost: 100,
        actual_tariff_cost: 0,
      },
      items,
    });

    await service.allocateCosts('po-1');

    expect(roundedSum(items, updates, 'allocated_freight')).toBe(100);
    // 金额权重 200:100 = 2:1 → 66.67 / 33.33 元，单件 33.335 / 16.665
    const byId = new Map(updates.map((row) => [row.id, row]));
    expect(byId.get('item-1').allocated_freight).toBeCloseTo(33.335, 3);
    expect(byId.get('item-2').allocated_freight).toBeCloseTo(16.665, 3);
  });

  it('excludes items with zero received quantity from allocation', async () => {
    const items = [
      { id: 'item-1', variant_id: 'var-1', unit_cost: 10, received_qty: 5, allocated_freight: 0, allocated_tariff: 0 },
      { id: 'item-2', variant_id: 'var-2', unit_cost: 10, received_qty: 0, allocated_freight: 0, allocated_tariff: 0 },
    ];
    const { service, updates } = buildHarness({
      po: {
        status: 'completed',
        allocation_method: 'by_quantity',
        actual_shipping_cost: 10,
        actual_tariff_cost: 0,
      },
      items,
    });

    await service.allocateCosts('po-1');

    const byId = new Map(updates.map((row) => [row.id, row]));
    expect(byId.get('item-1').allocated_freight).toBeCloseTo(2, 6);
    expect(byId.get('item-2').allocated_freight).toBe(0);
    expect(roundedSum(items, updates, 'allocated_freight')).toBe(10);
  });

  it('re-allocation reverses previous per-unit allocations exactly (MAC input)', async () => {
    // 上一次分摊写入的单件值（2 元/件 × 5 件 = 10 元）在重算时必须被
    // 完整反解：新分摊 15 元 → 增量 5 元，而不是叠加旧值
    const items = [
      { id: 'item-1', variant_id: 'var-1', unit_cost: 10, received_qty: 5, allocated_freight: 2, allocated_tariff: 0 },
    ];
    const { service, updates } = buildHarness({
      po: {
        status: 'completed',
        allocation_method: 'by_quantity',
        actual_shipping_cost: 15,
        actual_tariff_cost: 0,
      },
      items,
    });

    await service.allocateCosts('po-1');

    expect(updates[0].allocated_freight).toBeCloseTo(3, 6);
    expect(roundedSum(items, updates, 'allocated_freight')).toBe(15);
  });

  it('P1: repeated re-allocation with existing stock does not double-count unit_cost and clearing freight/tariff to 0 works', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`
      CREATE TABLE purchase_orders (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        cost_allocation_version INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER
      );
      CREATE TABLE purchase_order_items (
        id TEXT PRIMARY KEY,
        variant_id TEXT,
        unit_cost REAL,
        received_qty INTEGER,
        allocated_freight REAL DEFAULT 0,
        allocated_tariff REAL DEFAULT 0,
        settled_landed_cost REAL
      );
      CREATE TABLE product_variants (
        id TEXT PRIMARY KEY,
        stock_quantity INTEGER NOT NULL,
        cost_price REAL NOT NULL,
        updated_at INTEGER
      );
      INSERT INTO purchase_orders (id, status, cost_allocation_version, updated_at)
      VALUES ('po-1', 'completed', 0, 1000);
      INSERT INTO product_variants (id, stock_quantity, cost_price, updated_at)
      VALUES ('v-1', 20, 100, 1000);
      INSERT INTO purchase_order_items (id, variant_id, unit_cost, received_qty, allocated_freight, allocated_tariff, settled_landed_cost)
      VALUES ('item-1', 'v-1', 100, 10, 0, 0, NULL);
    `);
    const realDb = {
      prepare(sql) {
        const stmt = {
          sql,
          params: [],
          bind(...params) {
            stmt.params = params;
            return stmt;
          },
        };
        return stmt;
      },
      async batch(statements = []) {
        sqlite.exec('BEGIN IMMEDIATE');
        try {
          for (const s of statements) {
            if (s.sql.trim().toUpperCase().startsWith('SELECT')) {
              sqlite.prepare(s.sql).all(...s.params);
            } else {
              sqlite.prepare(s.sql).run(...s.params);
            }
          }
          sqlite.exec('COMMIT');
        } catch (err) {
          sqlite.exec('ROLLBACK');
          throw err;
        }
        return statements.map(() => ({ meta: { changes: 1 } }));
      },
    };
    let po = {
      id: 'po-1',
      status: 'completed',
      allocation_method: 'by_quantity',
      actual_shipping_cost: 200,
      actual_tariff_cost: 0,
    };
    const repo = {
      findById: vi.fn(async () => ({
        ...po,
        cost_allocation_version: sqlite
          .prepare("SELECT cost_allocation_version FROM purchase_orders WHERE id = 'po-1'")
          .get().cost_allocation_version,
      })),
      getItemsForAllocation: vi.fn(async () =>
        sqlite.prepare('SELECT * FROM purchase_order_items').all()
      ),
    };
    const service = new CostAllocationService(realDb, { repo });

    // Run 1: old 10@100 + new 10@(100+20) = 2200 / 20 = 110
    await service.allocateCosts('po-1');
    expect(sqlite.prepare("SELECT cost_price FROM product_variants WHERE id = 'v-1'").get().cost_price).toBeCloseTo(110, 6);

    // Run 2 (same params): MUST stay 110 (previously inflated to 160 -> 210!)
    await service.allocateCosts('po-1');
    expect(sqlite.prepare("SELECT cost_price FROM product_variants WHERE id = 'v-1'").get().cost_price).toBeCloseTo(110, 6);

    // Run 3 (clear freight & tariff back to 0): MUST clear old allocation and revert MAC to 100
    po = { ...po, actual_shipping_cost: 0, actual_tariff_cost: 0 };
    await service.allocateCosts('po-1');
    const itemAfterClear = sqlite.prepare("SELECT allocated_freight, allocated_tariff FROM purchase_order_items WHERE id = 'item-1'").get();
    expect(itemAfterClear.allocated_freight).toBe(0);
    expect(itemAfterClear.allocated_tariff).toBe(0);
    expect(sqlite.prepare("SELECT cost_price FROM product_variants WHERE id = 'v-1'").get().cost_price).toBeCloseTo(100, 6);

    // Run 4 (H-13: set freight back to 200 after clearing to 0): MUST NOT double-count unit_cost!
    po = { ...po, actual_shipping_cost: 200, actual_tariff_cost: 0 };
    await service.allocateCosts('po-1');
    expect(sqlite.prepare("SELECT cost_price FROM product_variants WHERE id = 'v-1'").get().cost_price).toBeCloseTo(110, 6);
    sqlite.close();
  });

  it('H-13: zero-freight initial settlement still updates variant MAC from unit_cost and refreshes product projection', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`
      CREATE TABLE purchase_orders (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        cost_allocation_version INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER
      );
      CREATE TABLE purchase_order_items (
        id TEXT PRIMARY KEY,
        product_id TEXT,
        variant_id TEXT,
        unit_cost REAL,
        received_qty INTEGER,
        allocated_freight REAL DEFAULT 0,
        allocated_tariff REAL DEFAULT 0,
        settled_landed_cost REAL
      );
      CREATE TABLE product_variants (
        id TEXT PRIMARY KEY,
        stock_quantity INTEGER NOT NULL,
        cost_price REAL NOT NULL,
        updated_at INTEGER
      );
      INSERT INTO purchase_orders (id, status, cost_allocation_version, updated_at)
      VALUES ('po-zero', 'completed', 0, 1000);
      -- Pre-existing stock: 10@100; PO arrives 10@200 with 0 freight/tariff => total stock 20, MAC must become 150
      INSERT INTO product_variants (id, stock_quantity, cost_price, updated_at)
      VALUES ('v-zero', 20, 100, 1000);
      INSERT INTO purchase_order_items (id, product_id, variant_id, unit_cost, received_qty, allocated_freight, allocated_tariff, settled_landed_cost)
      VALUES ('item-zero', 'prod-zero', 'v-zero', 200, 10, 0, 0, NULL);
    `);
    const realDb = {
      prepare(sql) {
        const stmt = {
          sql,
          params: [],
          bind(...params) {
            stmt.params = params;
            return stmt;
          },
        };
        return stmt;
      },
      async batch(statements = []) {
        sqlite.exec('BEGIN IMMEDIATE');
        try {
          for (const s of statements) {
            if (s.sql.trim().toUpperCase().startsWith('SELECT')) {
              sqlite.prepare(s.sql).all(...s.params);
            } else {
              sqlite.prepare(s.sql).run(...s.params);
            }
          }
          sqlite.exec('COMMIT');
        } catch (err) {
          sqlite.exec('ROLLBACK');
          throw err;
        }
        return statements.map(() => ({ meta: { changes: 1 } }));
      },
    };
    const refreshByVariantIds = vi.fn(async () => {});
    const repo = {
      findById: vi.fn(async () => ({
        id: 'po-zero',
        status: 'completed',
        allocation_method: 'by_quantity',
        actual_shipping_cost: 0,
        actual_tariff_cost: 0,
        cost_allocation_version: sqlite
          .prepare("SELECT cost_allocation_version FROM purchase_orders WHERE id = 'po-zero'")
          .get().cost_allocation_version,
      })),
      getItemsForAllocation: vi.fn(async () =>
        sqlite.prepare('SELECT * FROM purchase_order_items').all()
      ),
    };
    const service = new CostAllocationService(realDb, {
      repo,
      productProjectionRefreshService: { refreshByVariantIds },
    });

    await service.allocateCosts('po-zero', { mode: 'initial' });
    expect(
      sqlite.prepare("SELECT cost_price FROM product_variants WHERE id = 'v-zero'").get().cost_price
    ).toBeCloseTo(150, 6);
    expect(refreshByVariantIds).toHaveBeenCalledWith(['v-zero']);

    // Re-running reallocate on 0 freight keeps MAC at 150 (does not double-count 200*10)
    await service.allocateCosts('po-zero', { mode: 'reallocate' });
    expect(
      sqlite.prepare("SELECT cost_price FROM product_variants WHERE id = 'v-zero'").get().cost_price
    ).toBeCloseTo(150, 6);
    sqlite.close();
  });

  it('P0-4: safely chunks >50 distinct variants across <=100-statement batches without failing settlement', async () => {
    const items = Array.from({ length: 60 }, (_, i) => ({
      id: `item-${i}`,
      variant_id: `var-${i}`,
      unit_cost: 10,
      received_qty: 1,
      allocated_freight: 0,
      allocated_tariff: 0,
    }));
    const batchSizes = [];
    const updates = [];
    const db = {
      prepare: vi.fn((sql) => ({
        sql,
        bind: vi.fn((...params) => ({ sql, params })),
      })),
      batch: vi.fn(async (statements) => {
        batchSizes.push(statements.length);
        for (const statement of statements) {
          if (statement.sql.includes('UPDATE purchase_order_items')) {
            const [allocatedFreight, allocatedTariff, settledLandedCost, id] = statement.params;
            updates.push({
              id,
              allocated_freight: allocatedFreight,
              allocated_tariff: allocatedTariff,
              settled_landed_cost: settledLandedCost,
            });
          }
        }
        return statements.map(() => ({ meta: { changes: 1 } }));
      }),
    };
    const repo = {
      findById: vi.fn(async () => ({
        status: 'completed',
        allocation_method: 'by_quantity',
        actual_shipping_cost: 60,
        actual_tariff_cost: 0,
      })),
      getItemsForAllocation: vi.fn(async () => items),
    };
    const service = new CostAllocationService(db, {
      repo,
      productProjectionRefreshService: { refreshByVariantIds: vi.fn(async () => {}) },
    });

    const result = await service.allocateCosts('po-big', { mode: 'initial' });
    expect(result.allocated).toBe(true);
    expect(result.variantIds).toHaveLength(60);
    expect(updates).toHaveLength(60);
    expect(roundedSum(items, updates, 'allocated_freight')).toBe(60);
    // 2 条版本 CAS + 60 个变体 × 2 条语句 = 122 语句 -> 按变体原子组切分为 100 + 22
    expect(batchSizes).toEqual([100, 22]);
    expect(batchSizes.every((size) => size <= 100)).toBe(true);
  });

  it('P1: multi-line same-variant re-allocation does not inflate MAC when one line received 0 freight on first pass', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`
      CREATE TABLE purchase_orders (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        cost_allocation_version INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER
      );
      CREATE TABLE purchase_order_items (
        id TEXT PRIMARY KEY,
        variant_id TEXT,
        unit_cost REAL,
        received_qty INTEGER,
        allocated_freight REAL DEFAULT 0,
        allocated_tariff REAL DEFAULT 0,
        settled_landed_cost REAL
      );
      CREATE TABLE product_variants (
        id TEXT PRIMARY KEY,
        stock_quantity INTEGER NOT NULL,
        cost_price REAL NOT NULL,
        updated_at INTEGER
      );
      INSERT INTO purchase_orders (id, status, cost_allocation_version, updated_at)
      VALUES ('po-tiny', 'completed', 0, 1000);
      -- Pre-existing stock: 10@100; PO adds 2 lines for v-1: line-1 (qty=10, unit_cost=100) and line-2 (qty=1, unit_cost=100)
      -- Total stock_quantity = 21
      INSERT INTO product_variants (id, stock_quantity, cost_price, updated_at)
      VALUES ('v-1', 21, 100, 1000);
      INSERT INTO purchase_order_items (id, variant_id, unit_cost, received_qty, allocated_freight, allocated_tariff, settled_landed_cost)
      VALUES ('line-1', 'v-1', 100, 10, 0, 0, NULL), ('line-2', 'v-1', 100, 1, 0, 0, NULL);
    `);
    const realDb = {
      prepare(sql) {
        const stmt = {
          sql,
          params: [],
          bind(...params) {
            stmt.params = params;
            return stmt;
          },
        };
        return stmt;
      },
      async batch(statements = []) {
        sqlite.exec('BEGIN IMMEDIATE');
        try {
          for (const s of statements) {
            if (s.sql.trim().toUpperCase().startsWith('SELECT')) {
              sqlite.prepare(s.sql).all(...s.params);
            } else {
              sqlite.prepare(s.sql).run(...s.params);
            }
          }
          sqlite.exec('COMMIT');
        } catch (err) {
          sqlite.exec('ROLLBACK');
          throw err;
        }
        return statements.map(() => ({ meta: { changes: 1 } }));
      },
    };
    const po = {
      id: 'po-tiny',
      status: 'completed',
      allocation_method: 'by_quantity',
      actual_shipping_cost: 0.01,
      actual_tariff_cost: 0,
    };
    const repo = {
      findById: vi.fn(async () => ({
        ...po,
        cost_allocation_version: sqlite
          .prepare("SELECT cost_allocation_version FROM purchase_orders WHERE id = 'po-tiny'")
          .get().cost_allocation_version,
      })),
      getItemsForAllocation: vi.fn(async () =>
        sqlite.prepare('SELECT * FROM purchase_order_items ORDER BY id ASC').all()
      ),
    };
    const service = new CostAllocationService(realDb, { repo });

    // First pass: 1 cent goes entirely to line-1 (qty=10); line-2 (qty=1) gets allocated_freight = 0
    await service.allocateCosts('po-tiny');
    const line2AfterFirst = sqlite.prepare("SELECT allocated_freight FROM purchase_order_items WHERE id = 'line-2'").get();
    expect(line2AfterFirst.allocated_freight).toBe(0);
    const costAfterFirst = sqlite.prepare("SELECT cost_price FROM product_variants WHERE id = 'v-1'").get().cost_price;
    expect(costAfterFirst).toBeCloseTo((10 * 100 + 11 * 100 + 0.01) / 21, 6);

    // Second pass with same params: must stay identical (must NOT inflate by line-2's unit_cost * 1 = 100)
    await service.allocateCosts('po-tiny');
    const costAfterSecond = sqlite.prepare("SELECT cost_price FROM product_variants WHERE id = 'v-1'").get().cost_price;
    expect(costAfterSecond).toBeCloseTo(costAfterFirst, 6);
    sqlite.close();
  });

  it('INV-02: differential incremental MAC preserves old stock cost when reallocating freight after partial sales (10@100 + 10@200, sell 7, reallocate +200 freight)', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`
      CREATE TABLE purchase_orders (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        cost_allocation_version INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER
      );
      CREATE TABLE purchase_order_items (
        id TEXT PRIMARY KEY,
        product_id TEXT,
        variant_id TEXT,
        unit_cost REAL,
        received_qty INTEGER,
        allocated_freight REAL DEFAULT 0,
        allocated_tariff REAL DEFAULT 0,
        settled_landed_cost REAL
      );
      CREATE TABLE product_variants (
        id TEXT PRIMARY KEY,
        stock_quantity INTEGER NOT NULL,
        cost_price REAL NOT NULL,
        updated_at INTEGER
      );
      INSERT INTO purchase_orders (id, status, cost_allocation_version, updated_at)
      VALUES ('po-diff', 'completed', 0, 1000);
      -- 旧库 10@100 + 本单收货 10@200 => 当前库存 20
      INSERT INTO product_variants (id, stock_quantity, cost_price, updated_at)
      VALUES ('v-diff', 20, 100, 1000);
      INSERT INTO purchase_order_items (id, product_id, variant_id, unit_cost, received_qty, allocated_freight, allocated_tariff, settled_landed_cost)
      VALUES ('item-diff', 'p-diff', 'v-diff', 200, 10, 0, 0, NULL);
    `);
    const realDb = {
      prepare(sql) {
        const stmt = {
          sql,
          params: [],
          bind(...params) {
            stmt.params = params;
            return stmt;
          },
        };
        return stmt;
      },
      async batch(statements = []) {
        sqlite.exec('BEGIN IMMEDIATE');
        try {
          for (const s of statements) {
            if (s.sql.trim().toUpperCase().startsWith('SELECT')) {
              sqlite.prepare(s.sql).all(...s.params);
            } else {
              sqlite.prepare(s.sql).run(...s.params);
            }
          }
          sqlite.exec('COMMIT');
        } catch (err) {
          sqlite.exec('ROLLBACK');
          throw err;
        }
        return statements.map(() => ({ meta: { changes: 1 } }));
      },
    };

    let po = {
      id: 'po-diff',
      status: 'completed',
      allocation_method: 'by_quantity',
      actual_shipping_cost: 0,
      actual_tariff_cost: 0,
    };
    const repo = {
      findById: vi.fn(async () => ({
        ...po,
        cost_allocation_version: sqlite
          .prepare("SELECT cost_allocation_version FROM purchase_orders WHERE id = 'po-diff'")
          .get().cost_allocation_version,
      })),
      getItemsForAllocation: vi.fn(async () =>
        sqlite.prepare('SELECT * FROM purchase_order_items').all()
      ),
    };
    const service = new CostAllocationService(realDb, {
      repo,
      productProjectionRefreshService: { refreshByVariantIds: vi.fn(async () => {}) },
    });

    // 1. 首次结算（0 运费）：(10*100 + 10*200) / 20 = 150
    await service.allocateCosts('po-diff');
    expect(sqlite.prepare("SELECT cost_price FROM product_variants WHERE id = 'v-diff'").get().cost_price).toBeCloseTo(150, 6);
    expect(sqlite.prepare("SELECT settled_landed_cost FROM purchase_order_items WHERE id = 'item-diff'").get().settled_landed_cost).toBeCloseTo(2000, 6);

    // 2. 售出 7 件，当前在库 13 件
    sqlite.prepare("UPDATE product_variants SET stock_quantity = 13 WHERE id = 'v-diff'").run();

    // 3. 补录实际运费 +200 并重分摊：差额 +200 按在库 13 件分摊 => 150 + 200/13 = 165.384615...
    //    绝不反解抹零旧库成本（旧算法会误算为 2200/13 = 169.23 甚至当售出 10 件时抹零为 220）
    po = { ...po, actual_shipping_cost: 200 };
    await service.allocateCosts('po-diff');
    expect(sqlite.prepare("SELECT cost_price FROM product_variants WHERE id = 'v-diff'").get().cost_price).toBeCloseTo(150 + 200 / 13, 6);

    // 4. 反向归零运费 -200：精确回到 150
    po = { ...po, actual_shipping_cost: 0 };
    await service.allocateCosts('po-diff');
    expect(sqlite.prepare("SELECT cost_price FROM product_variants WHERE id = 'v-diff'").get().cost_price).toBeCloseTo(150, 6);

    sqlite.close();
  });
});
