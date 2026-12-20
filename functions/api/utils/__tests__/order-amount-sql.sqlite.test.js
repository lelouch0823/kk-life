import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  ORDER_LINE_JOINED_NET_AMOUNT_SQL,
  ORDER_LINE_JOINED_NET_QTY_SQL,
  ORDER_LINE_NET_AMOUNT_SQL,
  ORDER_LINE_NET_QTY_SQL,
  ORDER_LINE_RETURNED_QTY_SQL,
  buildOrderLineReturnsCte,
} from '../order-amount-sql.js';

const INIT_SQL = fs.readFileSync(
  path.resolve(process.cwd(), 'scripts/init-database.sql'),
  'utf8'
);

function createFixtureDb() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(INIT_SQL);

  const now = 1_700_000_000_000;
  db.prepare(
    `INSERT INTO salespersons (id, name, access_token, password_hash, created_at, updated_at)
     VALUES ('sp-1', 'Sales A', 'tok-1', 'hash', ?, ?)`
  ).run(now, now);

  db.prepare(
    `INSERT INTO products (id, name, spu, product_code, created_at, updated_at)
     VALUES ('prod-1', 'Porcelain Plate', 'PLT-1', 'P-PROD1', ?, ?)`
  ).run(now, now);

  db.prepare(
    `INSERT INTO product_variants (id, product_id, sku, price, created_at, updated_at)
     VALUES ('var-1', 'prod-1', 'SKU-1', 150, ?, ?),
            ('var-2', 'prod-1', 'SKU-2', 200, ?, ?)`
  ).run(now, now, now, now);

  db.prepare(
    `INSERT INTO orders (id, order_no, salesperson_id, original_data, current_data, status, created_at, updated_at)
     VALUES ('ord-1', 'ORD-001', 'sp-1', '{}', '{}', 'confirmed', ?, ?)`
  ).run(now, now);

  const insertLine = db.prepare(
    `INSERT INTO order_lines (id, order_id, product_id, variant_id, snapshot_name, ordered_qty, cancelled_qty, unit_price, created_at, updated_at)
     VALUES (?, 'ord-1', ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  // line-1: ordered=10, cancelled=2, non-cancelled returns=3 (plus 4 cancelled return ignored) -> net=5, unit_price=120 -> 600
  insertLine.run('line-1', 'prod-1', 'var-1', 'Snapshot price line', 10, 2, 120, now, now);
  // line-2: ordered=4, cancelled=0, returns=1 -> net=3, unit_price=NULL -> fallback pv.price=200 -> 600
  insertLine.run('line-2', 'prod-1', 'var-2', 'Fallback variant price line', 4, 0, null, now, now);
  // line-3: ordered=2, cancelled=1, returns=5 (exceeds remaining) -> clamped to net=0 -> 0
  insertLine.run('line-3', 'prod-1', 'var-1', 'Over-returned clamped line', 2, 1, 100, now, now);
  // line-4: explicit 0 unit_price gift line (must NOT fall back to pv.price=150!) -> 0
  insertLine.run('line-4', 'prod-1', 'var-1', 'Gift line', 3, 0, 0, now, now);
  // line-5: unbound manual line with NULL variant & NULL unit_price -> price 0 -> 0
  insertLine.run('line-5', null, null, 'Unbound manual line', 5, 0, null, now, now);

  const insertReturn = db.prepare(
    `INSERT INTO order_returns (id, order_id, order_line_id, variant_id, quantity, status, created_at, updated_at)
     VALUES (?, 'ord-1', ?, ?, ?, ?, ?, ?)`
  );
  insertReturn.run('ret-1', 'line-1', 'var-1', 1, 'requested', now, now);
  insertReturn.run('ret-2', 'line-1', 'var-1', 2, 'restocked', now, now);
  insertReturn.run('ret-3', 'line-1', 'var-1', 4, 'cancelled', now, now); // ignored!
  insertReturn.run('ret-4', 'line-2', 'var-2', 1, 'received', now, now);
  insertReturn.run('ret-5', 'line-3', 'var-1', 5, 'restocked', now, now);

  return db;
}

describe('order-amount-sql SSOT (real SQLite verification)', () => {
  let db;

  beforeEach(() => {
    db = createFixtureDb();
  });

  it('computes exact returned_qty, net_qty, and net_amount with unit_price > pv.price > 0 fallback and zero clamping', () => {
    const rows = db
      .prepare(
        `SELECT
           ol.id,
           ${ORDER_LINE_RETURNED_QTY_SQL} AS returned_qty,
           ${ORDER_LINE_NET_QTY_SQL} AS net_qty,
           ${ORDER_LINE_NET_AMOUNT_SQL} AS net_amount
         FROM order_lines ol
         LEFT JOIN product_variants pv ON pv.id = ol.variant_id
         WHERE ol.order_id = 'ord-1'
         ORDER BY ol.id ASC`
      )
      .all();

    expect(rows).toEqual([
      { id: 'line-1', returned_qty: 3, net_qty: 5, net_amount: 600 },
      { id: 'line-2', returned_qty: 1, net_qty: 3, net_amount: 600 },
      { id: 'line-3', returned_qty: 5, net_qty: 0, net_amount: 0 },
      { id: 'line-4', returned_qty: 0, net_qty: 3, net_amount: 0 },
      { id: 'line-5', returned_qty: 0, net_qty: 5, net_amount: 0 },
    ]);
  });

  it('produces 100% identical per-line results between pre-aggregated returns CTE and correlated scalar subquery', () => {
    const scalarRows = db
      .prepare(
        `SELECT
           ol.id,
           ${ORDER_LINE_NET_QTY_SQL} AS net_qty,
           ${ORDER_LINE_NET_AMOUNT_SQL} AS net_amount
         FROM order_lines ol
         LEFT JOIN product_variants pv ON pv.id = ol.variant_id
         WHERE ol.order_id = 'ord-1'
         ORDER BY ol.id ASC`
      )
      .all();

    const cteSql = `
      WITH
        target_lines AS (
          SELECT id FROM order_lines WHERE order_id = 'ord-1'
        ),
        ${buildOrderLineReturnsCte('target_lines', 'id', 'lr')}
      SELECT
        ol.id,
        ${ORDER_LINE_JOINED_NET_QTY_SQL} AS net_qty,
        ${ORDER_LINE_JOINED_NET_AMOUNT_SQL} AS net_amount
      FROM order_lines ol
      LEFT JOIN product_variants pv ON pv.id = ol.variant_id
      LEFT JOIN lr ON lr.order_line_id = ol.id
      WHERE ol.id IN (SELECT id FROM target_lines)
      ORDER BY ol.id ASC
    `;
    const cteRows = db.prepare(cteSql).all();

    expect(cteRows).toEqual(scalarRows);

    // Verify EXPLAIN QUERY PLAN uses pre-aggregated CTE without correlated subquery per line
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${cteSql}`).all();
    const planText = plan.map((row) => String(row.detail || '')).join('\n');
    expect(planText).not.toMatch(/CORRELATED SCALAR SUBQUERY/i);
  });
});
