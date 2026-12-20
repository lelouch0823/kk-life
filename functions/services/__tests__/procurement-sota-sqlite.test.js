// @vitest-environment node
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';

import { CommandIdempotencyRepository } from '../../repositories/CommandIdempotencyRepository.js';
import { PurchaseOrderRepository } from '../../repositories/PurchaseOrderRepository.js';
import { OrderProcurementDomainService } from '../OrderProcurementDomainService.js';
import { OrderProcurementReceiptReversalService } from '../OrderProcurementReceiptReversalService.js';
import { PurchaseOrderService } from '../PurchaseOrderService.js';
import { PurchaseOrderShortageClosureService } from '../PurchaseOrderShortageClosureService.js';
import { cleanupReservedCommand } from '../order-procurement-shared.js';
import { acquireProcurementLockHierarchy } from '../order-procurement-resource-locks.js';

function createProcurementSqliteDb() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE products (
      id TEXT PRIMARY KEY,
      name TEXT,
      spu TEXT,
      brand TEXT,
      images TEXT,
      specifications TEXT
    );
    CREATE TABLE product_variants (
      id TEXT PRIMARY KEY,
      product_id TEXT NOT NULL,
      sku TEXT,
      options_values TEXT,
      stock_quantity INTEGER NOT NULL DEFAULT 0 CHECK(stock_quantity >= 0),
      cost_price REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      moq INTEGER DEFAULT 1,
      pack_size INTEGER DEFAULT 1,
      order_step INTEGER DEFAULT 1,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE inventory_balances (
      variant_id TEXT PRIMARY KEY,
      on_hand INTEGER NOT NULL DEFAULT 0 CHECK(on_hand >= 0),
      reserved INTEGER NOT NULL DEFAULT 0 CHECK(reserved >= 0),
      available INTEGER NOT NULL DEFAULT 0 CHECK(available >= 0),
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE inventory_ledger (
      id TEXT PRIMARY KEY,
      variant_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      quantity_delta INTEGER NOT NULL,
      reference_type TEXT,
      reference_id TEXT,
      occurred_at INTEGER NOT NULL,
      metadata TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE inventory_events (
      id TEXT PRIMARY KEY,
      variant_id TEXT NOT NULL,
      order_line_id TEXT,
      purchase_receipt_id TEXT,
      event_type TEXT NOT NULL,
      quantity_delta INTEGER NOT NULL,
      source_type TEXT,
      source_id TEXT,
      metadata TEXT,
      occurred_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE orders (
      id TEXT PRIMARY KEY,
      order_no TEXT,
      status TEXT NOT NULL,
      procurement_status TEXT DEFAULT 'none',
      archived_at INTEGER,
      product_id TEXT,
      variant_id TEXT,
      quantity INTEGER DEFAULT 1,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE order_lines (
      id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL,
      product_id TEXT,
      variant_id TEXT,
      ordered_qty INTEGER NOT NULL DEFAULT 0,
      procured_qty INTEGER NOT NULL DEFAULT 0,
      received_qty INTEGER NOT NULL DEFAULT 0,
      reserved_qty INTEGER NOT NULL DEFAULT 0,
      shipped_qty INTEGER NOT NULL DEFAULT 0,
      cancelled_qty INTEGER NOT NULL DEFAULT 0,
      display_status TEXT,
      snapshot_name TEXT,
      snapshot_sku TEXT,
      snapshot_specs TEXT,
      snapshot_image TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE order_line_allocations (
      id TEXT PRIMARY KEY,
      order_line_id TEXT NOT NULL,
      variant_id TEXT,
      inventory_event_id TEXT,
      allocated_qty INTEGER NOT NULL DEFAULT 0,
      released_qty INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      allocated_at INTEGER NOT NULL DEFAULT 0,
      released_at INTEGER,
      created_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE purchase_order_cost_allocations (
      id TEXT PRIMARY KEY,
      purchase_order_id TEXT NOT NULL,
      po_item_id TEXT NOT NULL,
      variant_id TEXT NOT NULL,
      target_version INTEGER NOT NULL,
      prev_landed_cost REAL NOT NULL,
      next_landed_cost REAL NOT NULL,
      applied_at INTEGER,
      created_at INTEGER NOT NULL,
      UNIQUE(po_item_id, target_version)
    );
    CREATE TABLE purchase_orders (
      id TEXT PRIMARY KEY,
      po_no TEXT UNIQUE NOT NULL,
      status TEXT NOT NULL,
      currency TEXT DEFAULT 'CNY',
      allocation_method TEXT DEFAULT 'by_quantity',
      estimated_shipping_cost REAL DEFAULT 0,
      estimated_tariff_cost REAL DEFAULT 0,
      actual_shipping_cost REAL,
      actual_tariff_cost REAL,
      cost_allocation_version INTEGER NOT NULL DEFAULT 0,
      remark TEXT,
      completed_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE purchase_order_items (
      id TEXT PRIMARY KEY,
      po_id TEXT NOT NULL,
      product_id TEXT NOT NULL,
      variant_id TEXT NOT NULL,
      pre_order_id TEXT,
      order_line_id TEXT,
      quantity INTEGER NOT NULL,
      received_qty INTEGER NOT NULL DEFAULT 0,
      cancelled_qty INTEGER NOT NULL DEFAULT 0,
      display_status TEXT DEFAULT 'open',
      unit_cost REAL NOT NULL DEFAULT 0,
      allocated_freight REAL DEFAULT 0,
      allocated_tariff REAL DEFAULT 0,
      settled_landed_cost REAL,
      snapshot_name TEXT,
      snapshot_sku TEXT,
      snapshot_specs TEXT,
      snapshot_image TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE purchase_receipts (
      id TEXT PRIMARY KEY,
      purchase_order_id TEXT NOT NULL,
      purchase_order_item_id TEXT NOT NULL,
      order_line_id TEXT,
      product_id TEXT,
      variant_id TEXT,
      receipt_no TEXT,
      received_qty INTEGER NOT NULL,
      note TEXT,
      received_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE purchase_receipt_reversals (
      id TEXT PRIMARY KEY,
      original_receipt_id TEXT UNIQUE NOT NULL,
      purchase_order_id TEXT NOT NULL,
      purchase_order_item_id TEXT NOT NULL,
      reversal_qty INTEGER NOT NULL,
      reason TEXT,
      command_id TEXT,
      correlation_id TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE command_idempotency (
      id TEXT PRIMARY KEY,
      command_type TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      command_id TEXT UNIQUE NOT NULL,
      request_fingerprint TEXT NOT NULL,
      response_json TEXT,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(command_type, scope_key, idempotency_key)
    );
    CREATE TABLE domain_outbox (
      id TEXT PRIMARY KEY,
      command_id TEXT NOT NULL,
      sequence_in_command INTEGER NOT NULL,
      event_type TEXT NOT NULL,
      event_version INTEGER NOT NULL DEFAULT 1,
      aggregate_type TEXT NOT NULL,
      aggregate_id TEXT NOT NULL,
      correlation_id TEXT,
      causation_id TEXT,
      idempotency_key TEXT UNIQUE NOT NULL,
      payload_json TEXT NOT NULL,
      occurred_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE outbox_consumer_jobs (
      id TEXT PRIMARY KEY,
      event_id TEXT NOT NULL,
      consumer_name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      attempt_count INTEGER NOT NULL DEFAULT 0,
      available_at INTEGER NOT NULL DEFAULT 0,
      leased_by TEXT,
      leased_until INTEGER,
      last_error TEXT,
      processed_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(event_id, consumer_name)
    );
  `);

  function execStatement(sql, params) {
    const stmt = sqlite.prepare(sql);
    const upper = sql.trim().toUpperCase();
    if (upper.startsWith('SELECT') || upper.startsWith('WITH')) {
      return { success: true, results: stmt.all(...params) };
    }
    const info = stmt.run(...params);
    return { success: true, meta: { changes: Number(info.changes || 0) } };
  }

  const db = {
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
        async run() {
          return execStatement(sql, bound);
        },
        async first() {
          return sqlite.prepare(sql).get(...bound) || null;
        },
        async all() {
          return { success: true, results: sqlite.prepare(sql).all(...bound) };
        },
      };
      return stmt;
    },
    async batch(statements) {
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        const out = [];
        for (const stmt of statements) {
          out.push(await stmt.run());
        }
        sqlite.exec('COMMIT');
        return out;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
  };

  return db;
}

describe('procurement SOTA invariants (real SQLite)', () => {
  it('INV-01: post-commit error never deletes a committed idempotency record', async () => {
    const db = createProcurementSqliteDb();
    const repo = new CommandIdempotencyRepository(db, { now: () => 1000 });
    const reservation = await repo.reserveReceiptCommand('po-1', 'k-net-err', '{"po":"po-1"}');
    await repo
      .buildFinalizeStatement(reservation.record.command_id, { purchase_order_id: 'po-1' }, 'committed')
      .run();

    // 模拟 batch 提交成功后链路异常进入 catch 调用 cleanupReservedCommand
    await cleanupReservedCommand({
      commandIdempotencyRepo: repo,
      db,
      ownsReservation: true,
      commandId: reservation.record.command_id,
    });

    const row = db.sqlite
      .prepare('SELECT status, response_json FROM command_idempotency WHERE command_id = ?')
      .get(reservation.record.command_id);
    expect(row).toEqual({
      status: 'committed',
      response_json: JSON.stringify({ purchase_order_id: 'po-1' }),
    });
    db.sqlite.close();
  });

  it('INV-01: global purchase_order lock serializes concurrent PO operations (409 on contention)', async () => {
    const db = createProcurementSqliteDb();
    db.sqlite.exec(`
      INSERT INTO products (id, name) VALUES ('p-1', 'Bag');
      INSERT INTO product_variants (id, product_id, sku, stock_quantity, cost_price, updated_at)
      VALUES ('v-1', 'p-1', 'BAG-1', 10, 100, 1000);
      INSERT INTO purchase_orders (id, po_no, status, created_at, updated_at)
      VALUES ('po-lock', 'PO-LOCK', 'ordered', 1000, 1000);
      INSERT INTO purchase_order_items (id, po_id, product_id, variant_id, quantity, received_qty, cancelled_qty, unit_cost, created_at)
      VALUES ('poi-lock', 'po-lock', 'p-1', 'v-1', 5, 0, 0, 50, 1000);
    `);

    const idempotencyRepo = new CommandIdempotencyRepository(db, { now: () => 2000 });
    const heldLocks = await acquireProcurementLockHierarchy({
      commandIdempotencyRepo: idempotencyRepo,
      locks: [{ resourceType: 'purchase_order', resourceIds: ['po-lock'] }],
      timestamp: 2000,
      commandId: 'holder-cmd',
    });
    expect(heldLocks).toHaveLength(1);

    const poService = new PurchaseOrderService(db, {
      commandIdempotencyRepo: idempotencyRepo,
      now: () => 2001,
    });
    const receiptService = new OrderProcurementDomainService(db, {
      commandIdempotencyRepo: idempotencyRepo,
      variantDemandProjectionRefreshService: { refreshByVariantIds: vi.fn(async () => []) },
      productProjectionRefreshService: { refreshByVariantIds: vi.fn(async () => []) },
      now: () => 2001,
    });
    const shortageService = new PurchaseOrderShortageClosureService(db, {
      commandIdempotencyRepo: idempotencyRepo,
      variantDemandProjectionRefreshService: { refreshByVariantIds: vi.fn(async () => []) },
      now: () => 2001,
    });

    // 同一 PO 持锁期间，状态变更、收货、短缺关闭、头更新全部 409 拒绝且零脏写
    await expect(poService.updateStatus('po-lock', 'shipping')).rejects.toMatchObject({
      statusCode: 409,
    });
    await expect(poService.updatePurchaseOrder('po-lock', { remark: 'race' })).rejects.toMatchObject({
      statusCode: 409,
    });
    await expect(
      receiptService.recordPurchaseOrderReceipts(
        'po-lock',
        { items: [{ purchase_order_item_id: 'poi-lock', received_qty: 2 }] },
        { idempotencyKey: 'k-race-receipt' }
      )
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      shortageService.closeShortages(
        'po-lock',
        { items: [{ purchase_order_item_id: 'poi-lock', close_qty: 1 }] },
        { idempotencyKey: 'k-race-shortage' }
      )
    ).rejects.toMatchObject({ statusCode: 409 });

    expect(
      db.sqlite.prepare("SELECT status, remark FROM purchase_orders WHERE id = 'po-lock'").get()
    ).toEqual({ status: 'ordered', remark: null });
    db.sqlite.close();
  });

  it('INV-04: ordered_qty=5 receive 3+3 reverse 3 yields exact received_qty=3; archived order never blocks reversal', async () => {
    const db = createProcurementSqliteDb();
    db.sqlite.exec(`
      INSERT INTO products (id, name) VALUES ('p-1', 'Shoe');
      INSERT INTO product_variants (id, product_id, sku, stock_quantity, cost_price, updated_at)
      VALUES ('v-1', 'p-1', 'SHOE-1', 0, 100, 1000);
      INSERT INTO inventory_balances (variant_id, on_hand, reserved, available, updated_at)
      VALUES ('v-1', 0, 0, 0, 1000);

      INSERT INTO orders (id, order_no, status, procurement_status, archived_at, updated_at)
      VALUES ('ord-active', 'SO-ACT', 'confirmed', 'ordered', NULL, 1000),
             ('ord-arch', 'SO-ARCH', 'confirmed', 'ordered', NULL, 1000);
      INSERT INTO order_lines (id, order_id, product_id, variant_id, ordered_qty, procured_qty, received_qty, reserved_qty, shipped_qty, cancelled_qty, created_at, updated_at)
      VALUES ('ol-active', 'ord-active', 'p-1', 'v-1', 5, 5, 0, 0, 0, 0, 1000, 1000),
             ('ol-arch', 'ord-arch', 'p-1', 'v-1', 4, 4, 0, 0, 0, 0, 1000, 1000);

      INSERT INTO purchase_orders (id, po_no, status, created_at, updated_at)
      VALUES ('po-over', 'PO-OVER', 'shipping', 1000, 1000);
      -- 采购数量 6 > 订单行数量 5（超采/多收场景）
      INSERT INTO purchase_order_items (id, po_id, product_id, variant_id, pre_order_id, order_line_id, quantity, received_qty, cancelled_qty, unit_cost, created_at)
      VALUES ('poi-over', 'po-over', 'p-1', 'v-1', 'ord-active', 'ol-active', 6, 0, 0, 100, 1000),
             ('poi-arch', 'po-over', 'p-1', 'v-1', 'ord-arch', 'ol-arch', 4, 0, 0, 100, 1000);
    `);

    const deps = {
      variantDemandProjectionRefreshService: { refreshByVariantIds: vi.fn(async () => []) },
      productProjectionRefreshService: { refreshByVariantIds: vi.fn(async () => []) },
      now: () => 2000,
    };
    const receiptService = new OrderProcurementDomainService(db, deps);
    const reversalService = new OrderProcurementReceiptReversalService(db, deps);

    // 收货 3 + 收货 3 => order_lines.received_qty 钳位为 5（ordered_qty=5），物理库存 = 6
    await receiptService.recordPurchaseOrderReceipts(
      'po-over',
      { items: [{ purchase_order_item_id: 'poi-over', received_qty: 3 }] },
      { idempotencyKey: 'rec-1' }
    );
    const r2 = await receiptService.recordPurchaseOrderReceipts(
      'po-over',
      { items: [{ purchase_order_item_id: 'poi-over', received_qty: 3 }] },
      { idempotencyKey: 'rec-2' }
    );
    expect(
      db.sqlite.prepare("SELECT received_qty FROM order_lines WHERE id = 'ol-active'").get()
        .received_qty
    ).toBe(5);

    // 冲销第 2 笔收货（3 件）：按净收货重算应为 MIN(3, 5) = 3，绝不是错误减法 5 - 3 = 2！
    await reversalService.reverseReceipt(
      'po-over',
      r2.receipts[0].id,
      { reason: 'over-received' },
      { idempotencyKey: 'rev-2' }
    );
    expect(
      db.sqlite.prepare("SELECT received_qty FROM order_lines WHERE id = 'ol-active'").get()
        .received_qty
    ).toBe(3);
    expect(
      db.sqlite.prepare("SELECT procurement_status FROM orders WHERE id = 'ord-active'").get()
        .procurement_status
    ).toBe('partially_arrived');
    expect(
      db.sqlite.prepare("SELECT on_hand FROM inventory_balances WHERE variant_id = 'v-1'").get()
        .on_hand
    ).toBe(3);

    // 场景 2：为 ord-arch 收货 4 件后，将 ord-arch 归档 -> 冲销仍可正常完成，不死锁仓库实物退库
    const rArch = await receiptService.recordPurchaseOrderReceipts(
      'po-over',
      { items: [{ purchase_order_item_id: 'poi-arch', received_qty: 4 }] },
      { idempotencyKey: 'rec-arch' }
    );
    db.sqlite.prepare("UPDATE orders SET archived_at = 2500 WHERE id = 'ord-arch'").run();

    await expect(
      reversalService.reverseReceipt(
        'po-over',
        rArch.receipts[0].id,
        { reason: 'archived order return' },
        { idempotencyKey: 'rev-arch' }
      )
    ).resolves.toMatchObject({ reversal_qty: 4 });

    expect(
      db.sqlite.prepare("SELECT received_qty FROM purchase_order_items WHERE id = 'poi-arch'").get()
        .received_qty
    ).toBe(0);
    expect(
      db.sqlite.prepare("SELECT on_hand FROM inventory_balances WHERE variant_id = 'v-1'").get()
        .on_hand
    ).toBe(3);
    db.sqlite.close();
  });

  it('INV-04 & INV-01: merges multi-line same-order receipts into 1 order_procurement_progressed outbox event and keeps shortage conditionalReset replay-identical', async () => {
    const db = createProcurementSqliteDb();
    db.sqlite.exec(`
      INSERT INTO products (id, name) VALUES ('p-1', 'Item A'), ('p-2', 'Item B');
      INSERT INTO product_variants (id, product_id, sku, stock_quantity, cost_price, updated_at)
      VALUES ('v-1', 'p-1', 'SKU-A', 0, 10, 1000), ('v-2', 'p-2', 'SKU-B', 0, 20, 1000);
      INSERT INTO inventory_balances (variant_id, on_hand, reserved, available, updated_at)
      VALUES ('v-1', 0, 0, 0, 1000), ('v-2', 0, 0, 0, 1000);

      INSERT INTO orders (id, order_no, status, procurement_status, archived_at, updated_at)
      VALUES ('ord-multi', 'SO-M', 'confirmed', 'ordered', NULL, 1000),
             ('ord-close', 'SO-C', 'confirmed', 'ordered', NULL, 1000);
      INSERT INTO order_lines (id, order_id, product_id, variant_id, ordered_qty, procured_qty, received_qty, reserved_qty, shipped_qty, cancelled_qty, created_at, updated_at)
      VALUES ('ol-m1', 'ord-multi', 'p-1', 'v-1', 2, 2, 0, 0, 0, 0, 1000, 1000),
             ('ol-m2', 'ord-multi', 'p-2', 'v-2', 3, 3, 0, 0, 0, 0, 1000, 1000),
             ('ol-c1', 'ord-close', 'p-1', 'v-1', 4, 0, 0, 0, 0, 0, 1000, 1000);

      INSERT INTO purchase_orders (id, po_no, status, created_at, updated_at)
      VALUES ('po-multi', 'PO-M', 'shipping', 1000, 1000),
             ('po-close', 'PO-C', 'ordered', 1000, 1000);
      INSERT INTO purchase_order_items (id, po_id, product_id, variant_id, pre_order_id, order_line_id, quantity, received_qty, cancelled_qty, unit_cost, created_at)
      VALUES ('poi-m1', 'po-multi', 'p-1', 'v-1', 'ord-multi', 'ol-m1', 2, 0, 0, 10, 1000),
             ('poi-m2', 'po-multi', 'p-2', 'v-2', 'ord-multi', 'ol-m2', 3, 0, 0, 20, 1000),
             ('poi-c1', 'po-close', 'p-1', 'v-1', 'ord-close', 'ol-c1', 4, 0, 0, 10, 1000);
    `);

    const deps = {
      variantDemandProjectionRefreshService: { refreshByVariantIds: vi.fn(async () => []) },
      productProjectionRefreshService: { refreshByVariantIds: vi.fn(async () => []) },
      now: () => 3000,
    };
    const receiptService = new OrderProcurementDomainService(db, deps);
    await receiptService.recordPurchaseOrderReceipts(
      'po-multi',
      {
        items: [
          { purchase_order_item_id: 'poi-m1', received_qty: 2 },
          { purchase_order_item_id: 'poi-m2', received_qty: 3 },
        ],
      },
      { idempotencyKey: 'multi-line-rec' }
    );

    const progressedEvents = db.sqlite
      .prepare("SELECT * FROM domain_outbox WHERE event_type = 'order_procurement_progressed'")
      .all();
    expect(progressedEvents).toHaveLength(1);
    expect(JSON.parse(progressedEvents[0].payload_json)).toMatchObject({
      order_id: 'ord-multi',
      order_line_ids: ['ol-m1', 'ol-m2'],
      received_qty_delta: 5,
      order_procurement_status_after: 'arrived',
    });

    // 短缺关闭未收货订单 -> 锁内预计算 conditionalReset，首次响应与幂等重放完全一致
    const shortageService = new PurchaseOrderShortageClosureService(db, deps);
    const firstClose = await shortageService.closeShortages(
      'po-close',
      { items: [{ purchase_order_item_id: 'poi-c1', close_qty: 4 }] },
      { idempotencyKey: 'close-reset-key' }
    );
    const replayClose = await shortageService.closeShortages(
      'po-close',
      { items: [{ purchase_order_item_id: 'poi-c1', close_qty: 4 }] },
      { idempotencyKey: 'close-reset-key' }
    );
    expect(firstClose.changedOrderStatuses).toEqual([
      { orderId: 'ord-close', procurementStatus: 'none' },
    ]);
    expect(replayClose).toEqual(firstClose);
    expect(
      db.sqlite.prepare("SELECT procurement_status FROM orders WHERE id = 'ord-close'").get()
        .procurement_status
    ).toBe('none');
    db.sqlite.close();
  });

  it('INV-02: PurchaseOrderService.updatePurchaseOrder atomically updates completed PO freight, reallocates MAC, and emits outbox in one batch', async () => {
    const db = createProcurementSqliteDb();
    db.sqlite.exec(`
      INSERT INTO products (id, name) VALUES ('p-1', 'Coat');
      INSERT INTO product_variants (id, product_id, sku, stock_quantity, cost_price, updated_at)
      VALUES ('v-1', 'p-1', 'COAT-1', 10, 150, 1000);
      INSERT INTO purchase_orders (id, po_no, status, allocation_method, actual_shipping_cost, actual_tariff_cost, cost_allocation_version, created_at, updated_at)
      VALUES ('po-done', 'PO-DONE', 'completed', 'by_quantity', 0, 0, 1, 1000, 1000);
      INSERT INTO purchase_order_items (id, po_id, product_id, variant_id, quantity, received_qty, cancelled_qty, unit_cost, allocated_freight, allocated_tariff, settled_landed_cost, created_at)
      VALUES ('poi-done', 'po-done', 'p-1', 'v-1', 10, 10, 0, 200, 0, 0, 2000, 1000);
    `);

    const poService = new PurchaseOrderService(db, {
      now: () => 5000,
    });
    poService.costAllocationService.productProjectionRefreshService = {
      refreshByVariantIds: vi.fn(async () => []),
    };

    // 过期 expectedUpdatedAt 409 拒绝且零修改
    await expect(
      poService.updatePurchaseOrder('po-done', {
        actual_shipping_cost: 200,
        expectedUpdatedAt: 999,
      })
    ).rejects.toMatchObject({ statusCode: 409 });

    // 正确 expectedUpdatedAt 原子更新运费 + 差额重分摊 MAC (150 + 200/10 = 170) + Outbox
    const updated = await poService.updatePurchaseOrder('po-done', {
      actual_shipping_cost: 200,
      expectedUpdatedAt: 1000,
    });
    expect(updated.reallocatedCosts).toBe(true);
    expect(
      db.sqlite.prepare("SELECT cost_price FROM product_variants WHERE id = 'v-1'").get().cost_price
    ).toBeCloseTo(170, 6);
    expect(
      db.sqlite
        .prepare("SELECT cost_allocation_version, actual_shipping_cost FROM purchase_orders WHERE id = 'po-done'")
        .get()
    ).toEqual({ cost_allocation_version: 2, actual_shipping_cost: 200 });
    expect(
      db.sqlite.prepare("SELECT COUNT(*) AS cnt FROM domain_outbox WHERE event_type = 'purchase_order_updated'").get()
        .cnt
    ).toBe(1);
    db.sqlite.close();
  });

  it('INV-02: non-divisible integer MAC reallocation & initial settlement cast to REAL (prevents D1 integer division truncation)', async () => {
    const db = createProcurementSqliteDb();
    db.sqlite.exec(`
      INSERT INTO products (id, name) VALUES ('p-1', 'Coat');
      INSERT INTO product_variants (id, product_id, sku, stock_quantity, cost_price, updated_at)
      VALUES
        ('v-gt', 'p-1', 'SKU-GT', 13, 150, 1000),
        ('v-le', 'p-1', 'SKU-LE', 8, 150, 1000),
        ('v-init', 'p-1', 'SKU-INIT', 10, 0, 1000);
      INSERT INTO purchase_orders (id, po_no, status, allocation_method, actual_shipping_cost, actual_tariff_cost, cost_allocation_version, created_at, updated_at)
      VALUES
        ('po-gt', 'PO-GT', 'completed', 'by_quantity', 0, 0, 1, 1000, 1000),
        ('po-le', 'PO-LE', 'completed', 'by_quantity', 0, 0, 1, 1000, 1000),
        ('po-init', 'PO-INIT', 'arrived', 'by_quantity', 15, 0, 0, 1000, 1000);
      INSERT INTO purchase_order_items (id, po_id, product_id, variant_id, quantity, received_qty, cancelled_qty, unit_cost, allocated_freight, allocated_tariff, settled_landed_cost, created_at)
      VALUES
        ('poi-gt', 'po-gt', 'p-1', 'v-gt', 10, 10, 0, 200, 0, 0, 2000, 1000),
        ('poi-le', 'po-le', 'p-1', 'v-le', 10, 10, 0, 200, 0, 0, 2000, 1000),
        ('poi-init', 'po-init', 'p-1', 'v-init', 10, 10, 0, 0, 0, 0, NULL, 1000);
    `);

    const poService = new PurchaseOrderService(db, { now: () => 6000 });
    poService.costAllocationService.productProjectionRefreshService = {
      refreshByVariantIds: vi.fn(async () => []),
    };

    // 1. stock_quantity=13 > arrived=10, costDelta=+200 => 150 + 200/13 = 165.384615...（D1 整数除法会错算为 165）
    await poService.updatePurchaseOrder('po-gt', {
      actual_shipping_cost: 200,
      expectedUpdatedAt: 1000,
    });
    const gtCost = db.sqlite
      .prepare("SELECT cost_price FROM product_variants WHERE id = 'v-gt'")
      .get().cost_price;
    expect(gtCost).toBeCloseTo(150 + 200 / 13, 6);

    // 2. stock_quantity=8 <= arrived=10, costDelta=+5 => 150 + 5/10 = 150.5（D1 整数除法会错算为 150）
    await poService.updatePurchaseOrder('po-le', {
      actual_shipping_cost: 5,
      expectedUpdatedAt: 1000,
    });
    const leCost = db.sqlite
      .prepare("SELECT cost_price FROM product_variants WHERE id = 'v-le'")
      .get().cost_price;
    expect(leCost).toBeCloseTo(150.5, 6);

    // 3. 首次结算 cost_price=NULL, stock_quantity=10, newTotalCost=15 => 15/10 = 1.5（D1 整数除法会错算为 1）
    await poService.updateStatus('po-init', 'completed');
    const initCost = db.sqlite
      .prepare("SELECT cost_price FROM product_variants WHERE id = 'v-init'")
      .get().cost_price;
    expect(initCost).toBeCloseTo(1.5, 6);

    // 4. 确认 SQL 显式含 CAST(... AS REAL)，即使绑定为 SQLite INTEGER 也不发生整除截断
    const initPlan = await poService.costAllocationService.prepareAllocationPlan('po-gt', {
      poOverride: {
        id: 'po-gt',
        status: 'completed',
        allocation_method: 'by_quantity',
        actual_shipping_cost: 205,
        actual_tariff_cost: 0,
        cost_allocation_version: 2,
      },
    });
    const macSql = initPlan.allStatements
      .map((s) => s?.sql || '')
      .find((sql) => sql.includes('UPDATE product_variants'));
    expect(macSql).toContain('CAST(? AS REAL)');
    expect(macSql).toContain('AS REAL)');

    db.sqlite.close();
  });

  it('INV-01/04: PurchaseOrderService.updateStatus single-batch emits zero spurious order_procurement_progressed outbox events for ineligible orders', async () => {
    const db = createProcurementSqliteDb();
    db.sqlite.exec(`
      INSERT INTO products (id, name) VALUES ('p-1', 'Coat');
      INSERT INTO product_variants (id, product_id, sku, stock_quantity, cost_price, updated_at)
      VALUES ('v-1', 'p-1', 'SKU-1', 10, 100, 1000);
      INSERT INTO orders (id, order_no, status, procurement_status, archived_at, updated_at)
      VALUES
        ('ord-shared', 'SO-SHARED', 'confirmed', 'ordered', NULL, 1000),
        ('ord-deliv', 'SO-DELIV', 'delivered', 'ordered', NULL, 1000),
        ('ord-elig', 'SO-ELIG', 'confirmed', 'ordered', NULL, 1000),
        ('ord-fwd-already', 'SO-FWD-ALREADY', 'confirmed', 'ordered', NULL, 1000),
        ('ord-fwd-elig', 'SO-FWD-ELIG', 'confirmed', 'none', NULL, 1000);
      INSERT INTO purchase_orders (id, po_no, status, allocation_method, created_at, updated_at)
      VALUES
        ('po-c1', 'PO-C1', 'ordered', 'by_quantity', 1000, 1000),
        ('po-c2', 'PO-C2', 'ordered', 'by_quantity', 1000, 1000),
        ('po-fwd', 'PO-FWD', 'draft', 'by_quantity', 1000, 1000);
      INSERT INTO purchase_order_items (id, po_id, product_id, variant_id, pre_order_id, quantity, received_qty, cancelled_qty, unit_cost, created_at)
      VALUES
        ('poi-c1-shared', 'po-c1', 'p-1', 'v-1', 'ord-shared', 2, 0, 0, 100, 1000),
        ('poi-c1-deliv', 'po-c1', 'p-1', 'v-1', 'ord-deliv', 2, 0, 0, 100, 1000),
        ('poi-c1-elig', 'po-c1', 'p-1', 'v-1', 'ord-elig', 2, 0, 0, 100, 1000),
        ('poi-c2-shared', 'po-c2', 'p-1', 'v-1', 'ord-shared', 2, 0, 0, 100, 1000),
        ('poi-fwd-1', 'po-fwd', 'p-1', 'v-1', 'ord-fwd-already', 1, 0, 0, 100, 1000),
        ('poi-fwd-2', 'po-fwd', 'p-1', 'v-1', 'ord-fwd-elig', 1, 0, 0, 100, 1000);
    `);

    const poService = new PurchaseOrderService(db, { now: () => 7000 });

    // 1. 取消 po-c1：仅 ord-elig 符合回退 none 资格；ord-shared(另有活跃 po-c2) 与 ord-deliv(已 delivered) 均未变态，绝不能发假 Outbox 事件
    const cancelRes = await poService.updateStatus('po-c1', 'cancelled');
    expect(cancelRes.changedOrderIds).toEqual(['ord-elig']);

    const cancelOrderEvents = db.sqlite
      .prepare(
        "SELECT aggregate_id, payload_json FROM domain_outbox WHERE event_type = 'order_procurement_progressed'"
      )
      .all();
    expect(cancelOrderEvents).toHaveLength(1);
    expect(cancelOrderEvents[0].aggregate_id).toBe('ord-elig');
    expect(JSON.parse(cancelOrderEvents[0].payload_json)).toMatchObject({
      order_id: 'ord-elig',
      procurement_status_after: 'none',
    });

    // 2. 正向流转 po-fwd (draft -> ordered)：仅 ord-fwd-elig 符合推进资格；ord-fwd-already 绝不发假事件
    const fwdRes = await poService.updateStatus('po-fwd', 'ordered');
    expect(fwdRes.changedOrderIds).toEqual(['ord-fwd-elig']);

    const allOrderEvents = db.sqlite
      .prepare(
        "SELECT aggregate_id, payload_json FROM domain_outbox WHERE event_type = 'order_procurement_progressed' ORDER BY created_at ASC, sequence_in_command ASC"
      )
      .all();
    expect(allOrderEvents.map((e) => e.aggregate_id)).toEqual(['ord-elig', 'ord-fwd-elig']);

    db.sqlite.close();
  });

  it('B-P2-1: PurchaseOrderRepository.getStats counts cancelled POs so status counts sum strictly to total', async () => {
    const db = createProcurementSqliteDb();
    const repo = new PurchaseOrderRepository(db);

    // 空表基线：所有状态计数及 cancelled_count 均为数值 0（绝不为 null/NaN）
    const emptyStats = await repo.getStats();
    expect(emptyStats).toMatchObject({
      total: 0,
      draft_count: 0,
      ordered_count: 0,
      shipping_count: 0,
      arrived_count: 0,
      completed_count: 0,
      cancelled_count: 0,
      ordered_qty: 0,
      received_qty: 0,
      cancelled_qty: 0,
      outstanding_qty: 0,
    });

    db.sqlite.exec(`
      INSERT INTO products (id, name) VALUES ('p-stat-1', 'Ceramic Vase');
      INSERT INTO product_variants (id, product_id, sku, stock_quantity, cost_price, updated_at)
      VALUES ('v-stat-1', 'p-stat-1', 'SKU-STAT-1', 0, 120, 1000);
      INSERT INTO purchase_orders (id, po_no, status, allocation_method, created_at, updated_at)
      VALUES
        ('po-s-draft', 'PO-S-1', 'draft', 'by_quantity', 1000, 1000),
        ('po-s-ordered', 'PO-S-2', 'ordered', 'by_quantity', 1001, 1001),
        ('po-s-shipping', 'PO-S-3', 'shipping', 'by_quantity', 1002, 1002),
        ('po-s-arrived', 'PO-S-4', 'arrived', 'by_quantity', 1003, 1003),
        ('po-s-completed', 'PO-S-5', 'completed', 'by_quantity', 1004, 1004),
        ('po-s-cancel-1', 'PO-S-6', 'cancelled', 'by_quantity', 1005, 1005),
        ('po-s-cancel-2', 'PO-S-7', 'cancelled', 'by_quantity', 1006, 1006);
      INSERT INTO purchase_order_items (id, po_id, product_id, variant_id, quantity, received_qty, cancelled_qty, unit_cost, created_at)
      VALUES
        ('poi-s-draft', 'po-s-draft', 'p-stat-1', 'v-stat-1', 9, 0, 0, 100, 1000),
        ('poi-s-ordered', 'po-s-ordered', 'p-stat-1', 'v-stat-1', 10, 4, 1, 100, 1001),
        ('poi-s-cancel', 'po-s-cancel-1', 'p-stat-1', 'v-stat-1', 50, 0, 0, 100, 1005);
    `);

    const stats = await repo.getStats();
    expect(stats.total).toBe(7);
    expect(stats.draft_count).toBe(1);
    expect(stats.ordered_count).toBe(1);
    expect(stats.shipping_count).toBe(1);
    expect(stats.arrived_count).toBe(1);
    expect(stats.completed_count).toBe(1);
    expect(stats.cancelled_count).toBe(2);

    const statusSum =
      stats.draft_count +
      stats.ordered_count +
      stats.shipping_count +
      stats.arrived_count +
      stats.completed_count +
      stats.cancelled_count;
    expect(statusSum).toBe(stats.total);

    // 取消单与草稿单明细仍被排除在在途/采购量聚合之外
    expect(stats.ordered_qty).toBe(10);
    expect(stats.received_qty).toBe(4);
    expect(stats.cancelled_qty).toBe(1);
    expect(stats.outstanding_qty).toBe(5);

    db.sqlite.close();
  });
});
