import { describe, expect, it, vi } from 'vitest';
import { createRealSqliteD1 } from '../../../test/helpers/real-sqlite-d1.js';
import {
  findActiveBindingsByPreOrderIds,
  getLastPurchasePricesByVariant,
  getLinkedOrderIds,
} from '../purchase-order-links.js';

describe('purchase-order links helpers', () => {
  it('loads linked pre-order ids from repository rows', async () => {
    const db = {
      prepare: vi.fn(() => ({
        bind: vi.fn(() => ({
          all: vi.fn(async () => ({
            results: [{ pre_order_id: 'order-1' }, { pre_order_id: 'order-2' }],
          })),
        })),
      })),
    };

    await expect(getLinkedOrderIds({ db, poId: 'po-1' })).resolves.toEqual(['order-1', 'order-2']);
  });

  it('chunks active binding lookups and flattens results', async () => {
    const all = vi.fn(async () => ({
      results: [{ pre_order_id: 'order-1', po_id: 'po-1', po_no: 'PO-1', po_status: 'ordered' }],
    }));
    const db = {
      prepare: vi.fn(() => ({
        bind: vi.fn(() => ({ all })),
      })),
    };

    await expect(
      findActiveBindingsByPreOrderIds({ db, preOrderIds: ['order-1', 'order-1'] })
    ).resolves.toEqual([
      { pre_order_id: 'order-1', po_id: 'po-1', po_no: 'PO-1', po_status: 'ordered' },
    ]);
    expect(db.prepare.mock.calls[0][0]).toContain('poi.order_line_id');
  });

  it('maps latest purchase prices once per variant id and filters out zero-received shortage-closed lines', async () => {
    const db = {
      prepare: vi.fn(() => ({
        bind: vi.fn(() => ({
          all: vi.fn(async () => ({
            results: [
              { variant_id: 'variant-1', last_purchase_price: 20 },
              { variant_id: 'variant-1', last_purchase_price: 30 },
              { variant_id: 'variant-2', last_purchase_price: 15 },
            ],
          })),
        })),
      })),
    };

    await expect(
      getLastPurchasePricesByVariant({ db, variantIds: ['variant-1', 'variant-2'] })
    ).resolves.toEqual({
      'variant-1': 20,
      'variant-2': 15,
    });
    expect(db.prepare.mock.calls[0][0]).toContain('COALESCE(poi2.received_qty, 0) > 0');
    expect(db.prepare.mock.calls[0][0]).toContain('COALESCE(poi.received_qty, 0) > 0');
  });

  it('locks outer driving table to materialized latest (EXPLAIN QUERY PLAN) and preserves latest-price semantics on real SQLite', async () => {
    const db = createRealSqliteD1({ applyMigrations: true, foreignKeys: true });
    try {
      const t0 = 1_700_000_000_000;
      for (const v of ['v1', 'v2']) {
        await db
          .prepare('INSERT INTO products (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
          .bind(`p-${v}`, `商品${v}`, t0, t0)
          .run();
        await db
          .prepare(
            "INSERT INTO product_variants (id, product_id, sku, price, status, created_at, updated_at) VALUES (?, ?, ?, 10, 'active', ?, ?)"
          )
          .bind(v, `p-${v}`, `SKU-${v}`, t0, t0)
          .run();
      }
      const poRows = [
        { id: 'po-old', v: 'v1', ts: t0 - 5000, cost: 30, received: 5, status: 'completed' },
        { id: 'po-new', v: 'v1', ts: t0 - 1000, cost: 20, received: 3, status: 'completed' },
        { id: 'po-zerorecv', v: 'v1', ts: t0, cost: 99, received: 0, status: 'completed' },
        { id: 'po-open', v: 'v1', ts: t0 + 1000, cost: 88, received: 2, status: 'ordered' },
        { id: 'po-v2', v: 'v2', ts: t0 - 2000, cost: 15, received: 1, status: 'completed' },
      ];
      for (const po of poRows) {
        await db
          .prepare(
            'INSERT INTO purchase_orders (id, po_no, status, created_at, updated_at, completed_at) VALUES (?, ?, ?, ?, ?, ?)'
          )
          .bind(po.id, po.id, po.status, po.ts, po.ts, po.status === 'completed' ? po.ts : null)
          .run();
        await db
          .prepare(
            'INSERT INTO purchase_order_items (id, po_id, product_id, variant_id, quantity, unit_cost, received_qty, created_at) VALUES (?, ?, ?, ?, 10, ?, ?, ?)'
          )
          .bind(`poi-${po.id}`, po.id, `p-${po.v}`, po.v, po.cost, po.received, po.ts)
          .run();
      }

      let capturedSql = '';
      const origPrepare = db.prepare.bind(db);
      const spyDb = {
        prepare(sql) {
          capturedSql = sql;
          return origPrepare(sql);
        },
      };
      const prices = await getLastPurchasePricesByVariant({
        db: spyDb,
        variantIds: ['v1', 'v2', 'v3'],
      });
      expect(prices).toEqual({ v1: 20, v2: 15 });

      const planRows = await db
        .prepare(`EXPLAIN QUERY PLAN ${capturedSql}`)
        .bind('v1', 'v2', 'v3')
        .all();
      const details = (planRows.results || []).map((r) => String(r.detail || ''));
      const outerIdx = details.findIndex((d) => d.includes('SCAN latest'));
      expect(outerIdx).toBeGreaterThanOrEqual(0);
      // 顶层循环之后紧接 poi 走 idx_po_items_variant 探测，po 走主键点查
      expect(details[outerIdx]).toContain('SCAN latest');
      expect(details[outerIdx + 1]).toContain('idx_po_items_variant');
      expect(details[outerIdx + 2]).toContain('SEARCH po USING');
    } finally {
      db.close?.();
    }
  });
});
