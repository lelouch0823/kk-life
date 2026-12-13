// @vitest-environment node
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  buildAtomicFulfillmentShipBalanceStatement,
  buildBalanceReservedNetDeltaStatement,
  buildChangesAssertionStatement,
  buildInitialBalanceStatement,
  buildVariantStockDeltaStatement,
  isInventoryConstraintError,
  normalizeInventoryWriteError,
} from '../_shared/inventory-write-statements.js';

function createInventorySqliteDb() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE product_variants (
      id TEXT PRIMARY KEY,
      stock_quantity INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE inventory_balances (
      variant_id TEXT PRIMARY KEY,
      on_hand INTEGER NOT NULL DEFAULT 0 CHECK(on_hand >= 0),
      reserved INTEGER NOT NULL DEFAULT 0 CHECK(reserved >= 0),
      available INTEGER NOT NULL DEFAULT 0 CHECK(available >= 0),
      updated_at INTEGER NOT NULL
    );
  `);

  function runStmt(sql, params) {
    const stmt = sqlite.prepare(sql);
    if (sql.trim().toUpperCase().startsWith('SELECT')) {
      return { success: true, results: stmt.all(...params) };
    }
    const info = stmt.run(...params);
    return { success: true, meta: { changes: Number(info.changes || 0) } };
  }

  return {
    sqlite,
    prepare(sql) {
      let bound = [];
      const stmt = {
        sql,
        get params() {
          return bound;
        },
        bind(...params) {
          bound = params;
          return stmt;
        },
        run: async () => runStmt(sql, bound),
        all: async () => runStmt(sql, bound),
      };
      return stmt;
    },
    async batch(statements) {
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        const results = statements.map((s) => runStmt(s.sql, s.params));
        sqlite.exec('COMMIT');
        return results;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
  };
}

describe('inventory-write-statements SOTA builders (real SQLite)', () => {
  it('buildInitialBalanceStatement clamps negative stock to 0 and never overwrites existing balance', async () => {
    const db = createInventorySqliteDb();
    await db.batch([
      buildInitialBalanceStatement(db, { variantId: 'v-neg', initialStock: -5, timestamp: 1000 }),
      buildInitialBalanceStatement(db, { variantId: 'v-pos', initialStock: 12, timestamp: 1000 }),
    ]);

    expect(
      db.sqlite.prepare('SELECT on_hand, reserved, available FROM inventory_balances WHERE variant_id = ?').get('v-neg')
    ).toEqual({ on_hand: 0, reserved: 0, available: 0 });
    expect(
      db.sqlite.prepare('SELECT on_hand, reserved, available FROM inventory_balances WHERE variant_id = ?').get('v-pos')
    ).toEqual({ on_hand: 12, reserved: 0, available: 12 });

    // Re-running INSERT OR IGNORE must not overwrite existing row
    await db.batch([
      buildInitialBalanceStatement(db, { variantId: 'v-pos', initialStock: 99, timestamp: 2000 }),
    ]);
    expect(
      db.sqlite.prepare('SELECT on_hand FROM inventory_balances WHERE variant_id = ?').get('v-pos').on_hand
    ).toBe(12);
  });

  it('buildVariantStockDeltaStatement guards BOTH positive and negative deltas (object & positional)', async () => {
    const db = createInventorySqliteDb();
    db.sqlite
      .prepare("INSERT INTO product_variants (id, stock_quantity, updated_at) VALUES ('v1', 5, 1000)")
      .run();

    // Positional positive delta on existing variant -> guarded: true, succeeds
    const pos = buildVariantStockDeltaStatement(db, 'v1', 3, 2000);
    expect(pos.guarded).toBe(true);
    await db.batch([pos.statement, buildChangesAssertionStatement(db)]);
    expect(
      db.sqlite.prepare("SELECT stock_quantity FROM product_variants WHERE id = 'v1'").get()
        .stock_quantity
    ).toBe(8);

    // Positive delta on NON-EXISTENT variant -> rolls back via changes()=1 assertion
    const ghostPos = buildVariantStockDeltaStatement(db, {
      variantId: 'missing-var',
      quantityDelta: 5,
      timestamp: 2000,
    });
    expect(ghostPos.guarded).toBe(true);
    let caught = null;
    try {
      await db.batch([ghostPos.statement, buildChangesAssertionStatement(db)]);
    } catch (err) {
      caught = err;
    }
    expect(isInventoryConstraintError(caught)).toBe(true);
    expect(normalizeInventoryWriteError(caught).statusCode).toBe(409);

    // Negative delta exceeding stock -> rolls back
    const overNeg = buildVariantStockDeltaStatement(db, {
      variantId: 'v1',
      quantityDelta: -9,
      timestamp: 3000,
    });
    expect(overNeg.guarded).toBe(true);
    await expect(
      db.batch([overNeg.statement, buildChangesAssertionStatement(db)])
    ).rejects.toThrow();
    expect(
      db.sqlite.prepare("SELECT stock_quantity FROM product_variants WHERE id = 'v1'").get()
        .stock_quantity
    ).toBe(8);
  });

  it('buildAtomicFulfillmentShipBalanceStatement eliminates exact-match/backorder deadlocks while blocking unreserved theft', async () => {
    const db = createInventorySqliteDb();

    // Scenario A: Exact match on_hand=10, reserved=10 -> ship 4 + ship 6 -> 0/0 with zero deadlock
    db.sqlite
      .prepare(
        "INSERT INTO inventory_balances (variant_id, on_hand, reserved, available, updated_at) VALUES ('v-exact', 10, 10, 0, 1000)"
      )
      .run();
    await db.batch(
      buildAtomicFulfillmentShipBalanceStatement(db, {
        variantId: 'v-exact',
        shipQty: 4,
        consumeReservedQty: 4,
        timestamp: 2000,
      })
    );
    expect(
      db.sqlite
        .prepare("SELECT on_hand, reserved, available FROM inventory_balances WHERE variant_id = 'v-exact'")
        .get()
    ).toEqual({ on_hand: 6, reserved: 6, available: 0 });

    await db.batch(
      buildAtomicFulfillmentShipBalanceStatement(db, {
        variantId: 'v-exact',
        shipQty: 6,
        consumeReservedQty: 6,
        timestamp: 3000,
      })
    );
    expect(
      db.sqlite
        .prepare("SELECT on_hand, reserved, available FROM inventory_balances WHERE variant_id = 'v-exact'")
        .get()
    ).toEqual({ on_hand: 0, reserved: 0, available: 0 });

    // Scenario B: Backorder (on_hand=5, reserved=10) -> confirmed order ships 4 consuming own reserved -> succeeds!
    db.sqlite
      .prepare(
        "INSERT INTO inventory_balances (variant_id, on_hand, reserved, available, updated_at) VALUES ('v-backorder', 5, 10, 0, 1000)"
      )
      .run();
    await db.batch(
      buildAtomicFulfillmentShipBalanceStatement(db, {
        variantId: 'v-backorder',
        shipQty: 4,
        consumeReservedQty: 4,
        timestamp: 2000,
      })
    );
    expect(
      db.sqlite
        .prepare("SELECT on_hand, reserved, available FROM inventory_balances WHERE variant_id = 'v-backorder'")
        .get()
    ).toEqual({ on_hand: 1, reserved: 6, available: 0 });

    // Scenario C: Unreserved theft prevention (on_hand=10, reserved=8 -> free=2; shipping 4 unreserved MUST fail 409!)
    db.sqlite
      .prepare(
        "INSERT INTO inventory_balances (variant_id, on_hand, reserved, available, updated_at) VALUES ('v-protected', 10, 8, 2, 1000)"
      )
      .run();
    let theftErr = null;
    try {
      await db.batch(
        buildAtomicFulfillmentShipBalanceStatement(db, {
          variantId: 'v-protected',
          shipQty: 4,
          consumeReservedQty: 0,
          timestamp: 2000,
        })
      );
    } catch (err) {
      theftErr = err;
    }
    expect(isInventoryConstraintError(theftErr)).toBe(true);
    expect(
      db.sqlite
        .prepare("SELECT on_hand, reserved, available FROM inventory_balances WHERE variant_id = 'v-protected'")
        .get()
    ).toEqual({ on_hand: 10, reserved: 8, available: 2 });

    // Scenario D: Partial reserve ship (consumeReserved=2 + unreserved=2 = 4 <= free=2) succeeds cleanly
    await db.batch(
      buildAtomicFulfillmentShipBalanceStatement(db, {
        variantId: 'v-protected',
        shipQty: 4,
        consumeReservedQty: 2,
        timestamp: 3000,
      })
    );
    expect(
      db.sqlite
        .prepare("SELECT on_hand, reserved, available FROM inventory_balances WHERE variant_id = 'v-protected'")
        .get()
    ).toEqual({ on_hand: 6, reserved: 6, available: 0 });
  });

  it('buildBalanceReservedNetDeltaStatement applies single-statement net delta safely', async () => {
    const db = createInventorySqliteDb();
    db.sqlite
      .prepare("INSERT INTO product_variants (id, stock_quantity, updated_at) VALUES ('v-net', 15, 1000)")
      .run();

    // Missing row -> seeds on_hand from product_variants (15), reserved=10, available=5
    await db.batch([
      buildBalanceReservedNetDeltaStatement(db, {
        variantId: 'v-net',
        reservedDelta: 10,
        timestamp: 2000,
      }),
    ]);
    expect(
      db.sqlite
        .prepare("SELECT on_hand, reserved, available FROM inventory_balances WHERE variant_id = 'v-net'")
        .get()
    ).toEqual({ on_hand: 15, reserved: 10, available: 5 });

    // Edit confirmed qty 10 -> 12 (net +2) in single atomic statement
    await db.batch([
      buildBalanceReservedNetDeltaStatement(db, {
        variantId: 'v-net',
        reservedDelta: 2,
        timestamp: 3000,
      }),
    ]);
    expect(
      db.sqlite
        .prepare("SELECT on_hand, reserved, available FROM inventory_balances WHERE variant_id = 'v-net'")
        .get()
    ).toEqual({ on_hand: 15, reserved: 12, available: 3 });

    // Release exceeding reserved clamps to 0 without violating CHECK(reserved >= 0)
    await db.batch([
      buildBalanceReservedNetDeltaStatement(db, {
        variantId: 'v-net',
        reservedDelta: -20,
        timestamp: 4000,
      }),
    ]);
    expect(
      db.sqlite
        .prepare("SELECT on_hand, reserved, available FROM inventory_balances WHERE variant_id = 'v-net'")
        .get()
    ).toEqual({ on_hand: 15, reserved: 0, available: 15 });
  });
});
