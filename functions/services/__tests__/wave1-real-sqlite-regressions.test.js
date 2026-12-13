import { afterEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { createRealSqliteD1 } from '../../../test/helpers/real-sqlite-d1.js';
import { OrderLineFulfillmentService } from '../OrderLineFulfillmentService/index.js';
import { isInventoryConstraintError } from '../_shared/inventory-write-statements.js';
import { CostAllocationService } from '../CostAllocationService.js';
import { DemandService } from '../DemandService.js';
import { InventoryService } from '../InventoryService.js';
import { OrderCommandService } from '../OrderCommandService.js';
import { executeAtomicBatch } from '../../lib/db/batch.js';
import { OrderProcurementReceiptReversalService } from '../OrderProcurementReceiptReversalService.js';
import { PurchaseOrderShortageClosureService } from '../PurchaseOrderShortageClosureService.js';
import { OrderRepository } from '../../repositories/OrderRepository.js';
import { PaymentRepository } from '../../repositories/PaymentRepository.js';
import { ProfitRepository } from '../../repositories/ProfitRepository.js';
import { OrderStatsRepository } from '../../repositories/OrderStatsRepository.js';
import { PurchaseOrderRepository } from '../../repositories/PurchaseOrderRepository.js';
import { StocktakeRepository } from '../../repositories/StocktakeRepository.js';
import logisticsApp from '../../lib/hono/routes/manage/orders/detail/logistics.js';
import { BadRequestError, ConflictError, NotFoundError } from '../../lib/hono/errors.js';

const openDbs = [];

function createTestDb() {
  const db = createRealSqliteD1();
  openDbs.push(db);
  return db;
}

afterEach(() => {
  while (openDbs.length > 0) {
    const db = openDbs.pop();
    try {
      db.close();
    } catch {
      // ignore already closed
    }
  }
});

async function seedBaseEntities(db, { nowTs = 1710000000000 } = {}) {
  await db
    .prepare(
      `INSERT INTO salespersons (id, name, store, access_token, password_hash, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'hash-placeholder', 1, ?, ?)`
    )
    .bind('sp-1', 'Alice', 'HQ', 'token-sp-1', nowTs, nowTs)
    .run();

  await db
    .prepare(
      `INSERT INTO products (id, name, brand, category, series, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .bind('prod-1', 'Cashmere Coat', 'BrandA', 'Outerwear', 'AW26', nowTs, nowTs)
    .run();

  await db
    .prepare(
      `INSERT INTO product_variants (id, product_id, sku, price, cost_price, stock_quantity, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`
    )
    .bind('var-1', 'prod-1', 'SKU-1', 500, 200, 10, nowTs, nowTs)
    .run();

  await db
    .prepare(
      `INSERT INTO product_variants (id, product_id, sku, price, cost_price, stock_quantity, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`
    )
    .bind('var-2', 'prod-1', 'SKU-2', 880, 350, 10, nowTs, nowTs)
    .run();

  await db
    .prepare(
      `INSERT INTO inventory_balances (variant_id, on_hand, reserved, updated_at)
       VALUES (?, ?, ?, ?)`
    )
    .bind('var-1', 10, 0, nowTs)
    .run();

  await db
    .prepare(
      `INSERT INTO inventory_balances (variant_id, on_hand, reserved, updated_at)
       VALUES (?, ?, ?, ?)`
    )
    .bind('var-2', 10, 0, nowTs)
    .run();
}

async function seedOrderWithLine(
  db,
  {
    orderId = 'ord-1',
    orderNo = 'SO-001',
    lineId = 'line-1',
    status = 'confirmed',
    deliveryStatus = 'not_shipped',
    deliveredAt = null,
    procurementStatus = 'none',
    variantId = 'var-1',
    productId = 'prod-1',
    orderedQty = 2,
    procuredQty = 0,
    receivedQty = 0,
    reservedQty = 0,
    shippedQty = 0,
    cancelledQty = 0,
    unitPrice = 500,
    archivedAt = null,
    nowTs = 1710000000000,
  } = {}
) {
  await db
    .prepare(
      `INSERT INTO orders (
         id, order_no, salesperson_id, product_id, variant_id, quantity,
         original_data, current_data, status, procurement_status, delivery_status,
         delivered_at, archived_at, created_at, updated_at
       ) VALUES (?, ?, 'sp-1', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      orderId,
      orderNo,
      productId,
      variantId,
      orderedQty,
      JSON.stringify({ name: 'Cashmere Coat' }),
      JSON.stringify({ name: 'Cashmere Coat' }),
      status,
      procurementStatus,
      deliveryStatus,
      deliveredAt,
      archivedAt,
      nowTs,
      nowTs
    )
    .run();

  await db
    .prepare(
      `INSERT INTO order_payloads (order_id, original_data, current_data, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)`
    )
    .bind(
      orderId,
      JSON.stringify({ name: 'Cashmere Coat' }),
      JSON.stringify({ name: 'Cashmere Coat' }),
      nowTs,
      nowTs
    )
    .run();

  await db
    .prepare(
      `INSERT INTO order_lines (
         id, order_id, product_id, variant_id, snapshot_name,
         ordered_qty, procured_qty, received_qty, reserved_qty, shipped_qty, cancelled_qty,
         unit_price, display_status, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 'Cashmere Coat', ?, ?, ?, ?, ?, ?, ?, 'unprocured', ?, ?)`
    )
    .bind(
      lineId,
      orderId,
      productId,
      variantId,
      orderedQty,
      procuredQty,
      receivedQty,
      reservedQty,
      shippedQty,
      cancelledQty,
      unitPrice,
      nowTs,
      nowTs
    )
    .run();
}

describe('Wave 1 real SQLite contract regressions', () => {
  it('P0-1: cancelReturn passes real inventory_events CHECK with inventory_adjusted_reversal and narrows isInventoryConstraintError', async () => {
    const db = createTestDb();
    await seedBaseEntities(db);
    await seedOrderWithLine(db, {
      status: 'fulfilled',
      deliveryStatus: 'delivered',
      deliveredAt: 1710000001000,
      orderedQty: 2,
      shippedQty: 2,
    });

    const fulfillment = new OrderLineFulfillmentService(db);
    await fulfillment.returnLine('ord-1', 'line-1', {
      quantity: 2,
      restock: true,
      reason: 'damage',
      actor: { id: 'admin-1', name: 'Admin' },
    });

    const returnRow = await db
      .prepare(`SELECT id FROM order_returns WHERE order_id = 'ord-1' ORDER BY created_at DESC LIMIT 1`)
      .first();
    expect(returnRow?.id).toBeTruthy();

    const orderAfterReturn = await db
      .prepare('SELECT delivery_status FROM orders WHERE id = ?')
      .bind('ord-1')
      .first();
    expect(orderAfterReturn.delivery_status).toBe('returned');

    await fulfillment.cancelReturn('ord-1', 'line-1', returnRow.id, {
      actor: { id: 'admin-1', name: 'Admin' },
    });
    const cancelledRow = await db
      .prepare('SELECT status FROM order_returns WHERE id = ?')
      .bind(returnRow.id)
      .first();
    expect(cancelledRow.status).toBe('cancelled');

    const evt = await db
      .prepare(
        `SELECT event_type, quantity_delta, metadata FROM inventory_events
         WHERE variant_id = 'var-1' ORDER BY created_at DESC, rowid DESC LIMIT 1`
      )
      .first();
    expect(evt.event_type).toBe('inventory_adjusted_reversal');
    expect(evt.quantity_delta).toBe(-2);
    expect(JSON.parse(evt.metadata)).toMatchObject({ action: 'return_cancel' });

    const orderAfterCancel = await db
      .prepare('SELECT delivery_status FROM orders WHERE id = ?')
      .bind('ord-1')
      .first();
    expect(orderAfterCancel.delivery_status).toBe('delivered');

    // ORD-06: 未签收（delivered_at IS NULL）的 fulfilled 单退货全部冲正后须回到 in_transit，严禁伪造 delivered
    await seedOrderWithLine(db, {
      orderId: 'ord-1-unsigned',
      orderNo: 'SO-001-U',
      lineId: 'line-1-unsigned',
      status: 'fulfilled',
      deliveryStatus: 'in_transit',
      deliveredAt: null,
      orderedQty: 2,
      shippedQty: 2,
    });
    await fulfillment.returnLine('ord-1-unsigned', 'line-1-unsigned', {
      quantity: 1,
      restock: true,
      reason: 'damage',
      actor: { id: 'admin-1', name: 'Admin' },
    });
    const unsignedReturnRow = await db
      .prepare(
        `SELECT id FROM order_returns WHERE order_id = 'ord-1-unsigned' ORDER BY created_at DESC LIMIT 1`
      )
      .first();
    await fulfillment.cancelReturn('ord-1-unsigned', 'line-1-unsigned', unsignedReturnRow.id, {
      actor: { id: 'admin-1', name: 'Admin' },
    });
    const unsignedOrderAfterCancel = await db
      .prepare('SELECT delivery_status, delivered_at FROM orders WHERE id = ?')
      .bind('ord-1-unsigned')
      .first();
    expect(unsignedOrderAfterCancel).toEqual({
      delivery_status: 'in_transit',
      delivered_at: null,
    });

    // Verify isInventoryConstraintError distinguishes inventory_balances vs inventory_events CHECK
    let eventCheckErr = null;
    try {
      await db
        .prepare(
          `INSERT INTO inventory_events (id, variant_id, event_type, quantity_delta, created_at)
           VALUES ('bad-evt', 'var-1', 'invalid_event_type', 1, 1)`
        )
        .run();
    } catch (e) {
      eventCheckErr = e;
    }
    expect(eventCheckErr).toBeTruthy();
    expect(isInventoryConstraintError(eventCheckErr)).toBe(false);

    let balanceCheckErr = null;
    try {
      await db
        .prepare(`UPDATE inventory_balances SET on_hand = -1 WHERE variant_id = 'var-1'`)
        .run();
    } catch (e) {
      balanceCheckErr = e;
    }
    expect(balanceCheckErr).toBeTruthy();
    expect(isInventoryConstraintError(balanceCheckErr)).toBe(true);
  });

  it('P0-4: CostAllocationService handles NULL cost_price, >50 variants in <=100-stmt chunks, and cross-instance reallocation', async () => {
    const db = createTestDb();
    await seedBaseEntities(db);
    const nowTs = 1710000000000;

    // 1. NULL cost_price + cross-Worker reallocation
    await db
      .prepare(
        `INSERT INTO product_variants (id, product_id, sku, price, cost_price, stock_quantity, status, created_at, updated_at)
         VALUES ('var-null', 'prod-1', 'SKU-NULL', 300, NULL, 10, 'active', ?, ?)`
      )
      .bind(nowTs, nowTs)
      .run();

    await db
      .prepare(
        `INSERT INTO purchase_orders (id, po_no, status, actual_shipping_cost, actual_tariff_cost, created_at, updated_at)
         VALUES ('po-null', 'PO-NULL-1', 'completed', 50, 0, ?, ?)`
      )
      .bind(nowTs, nowTs)
      .run();

    await db
      .prepare(
        `INSERT INTO purchase_order_items (id, po_id, product_id, variant_id, quantity, received_qty, unit_cost, allocated_freight, allocated_tariff, created_at)
         VALUES ('poi-null', 'po-null', 'prod-1', 'var-null', 10, 10, 100, 0, 0, ?)`
      )
      .bind(nowTs)
      .run();

    const poRepo = new PurchaseOrderRepository(db);
    const svc1 = new CostAllocationService(db, { repo: poRepo });
    await svc1.allocateCosts('po-null', { mode: 'initial' });
    const vAfterFirst = await db
      .prepare(`SELECT cost_price FROM product_variants WHERE id = 'var-null'`)
      .first();
    expect(vAfterFirst.cost_price).toBeCloseTo(105, 4);

    // Fresh CostAllocationService instance (cross-Worker) clearing freight back to 0:
    // Because settled marker is in DB (command_idempotency), MAC adjusts by freight delta (-5) -> 100.
    await db
      .prepare(`UPDATE purchase_orders SET actual_shipping_cost = 0 WHERE id = 'po-null'`)
      .run();
    const svc2 = new CostAllocationService(db, { repo: poRepo });
    await svc2.allocateCosts('po-null');
    const vAfterReset = await db
      .prepare(`SELECT cost_price FROM product_variants WHERE id = 'var-null'`)
      .first();
    expect(vAfterReset.cost_price).toBeCloseTo(100, 4);

    // 2. >50 variants (60 variants -> 120+ statements) must commit across <=100-stmt batches
    await db
      .prepare(
        `INSERT INTO purchase_orders (id, po_no, status, actual_shipping_cost, actual_tariff_cost, created_at, updated_at)
         VALUES ('po-60', 'PO-60', 'completed', 600, 0, ?, ?)`
      )
      .bind(nowTs, nowTs)
      .run();

    for (let i = 1; i <= 60; i++) {
      const vid = `var-bulk-${i}`;
      await db
        .prepare(
          `INSERT INTO product_variants (id, product_id, sku, price, cost_price, stock_quantity, status, created_at, updated_at)
           VALUES (?, 'prod-1', ?, 200, 50, 5, 'active', ?, ?)`
        )
        .bind(vid, `SKU-BULK-${i}`, nowTs, nowTs)
        .run();
      await db
        .prepare(
          `INSERT INTO purchase_order_items (id, po_id, product_id, variant_id, quantity, received_qty, unit_cost, allocated_freight, allocated_tariff, created_at)
           VALUES (?, 'po-60', 'prod-1', ?, 1, 1, 100, 0, 0, ?)`
        )
        .bind(`poi-bulk-${i}`, vid, nowTs)
        .run();
    }

    const bulkRes = await svc2.allocateCosts('po-60', { mode: 'initial' });
    expect(bulkRes.allocated).toBe(true);
    expect(bulkRes.variantIds).toHaveLength(60);
    const sampleItem = await db
      .prepare(`SELECT allocated_freight FROM purchase_order_items WHERE id = 'poi-bulk-60'`)
      .first();
    expect(sampleItem.allocated_freight).toBeCloseTo(10, 4);
  });

  it('P0-5: PATCH /:id/logistics atomically syncs order_payloads and returns 409 on concurrent update', async () => {
    const db = createTestDb();
    await seedBaseEntities(db);
    await seedOrderWithLine(db, { orderId: 'ord-log', orderNo: 'SO-LOG' });

    const app = new Hono();
    app.onError((err, c) =>
      c.json({ success: false, error: err?.message }, Number(err?.statusCode || 500))
    );
    app.use('/api/manage/orders/*', async (c, next) => {
      c.set('user', { id: 'admin-1', name: 'Admin', role: 'admin', type: 'admin' });
      await next();
    });
    app.route('/api/manage/orders', logisticsApp);

    const res = await app.request(
      '/api/manage/orders/ord-log/logistics',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ trackingNo: 'SF123456', carrier: 'sf' }),
      },
      { DB: db }
    );
    expect(res.status).toBe(200);

    const repo = new OrderRepository(db);
    const loaded = await repo.findById('ord-log');
    expect(loaded.currentData.trackingNo).toBe('SF123456');
    expect(loaded.currentData.carrier).toBe('sf');

    const payloadRow = await db
      .prepare(`SELECT current_data FROM order_payloads WHERE order_id = 'ord-log'`)
      .first();
    expect(JSON.parse(payloadRow.current_data)).toMatchObject({
      trackingNo: 'SF123456',
      carrier: 'sf',
    });
  });

  it('P0-7 & P1-10: unshipLine blocks below returned_qty/delivered; reserveLine unifies variant RHS; fulfilled guards incomplete shipment', async () => {
    const db = createTestDb();
    await seedBaseEntities(db);
    await seedOrderWithLine(db, {
      orderId: 'ord-u1',
      orderNo: 'SO-U1',
      lineId: 'line-u1',
      status: 'confirmed',
      deliveryStatus: 'in_transit',
      orderedQty: 3,
      shippedQty: 2,
    });

    const fulfillment = new OrderLineFulfillmentService(db);
    // Fulfilled transition must fail when shipped_qty (2) < ordered_qty (3)
    const orderRepo = new OrderRepository(db);
    await expect(orderRepo.updateStatus('ord-u1', 'fulfilled', 'admin')).rejects.toThrow();

    // Delivered order with return -> unshipLine must be blocked at SQL WHERE layer
    await seedOrderWithLine(db, {
      orderId: 'ord-u2',
      orderNo: 'SO-U2',
      lineId: 'line-u2',
      status: 'fulfilled',
      deliveryStatus: 'delivered',
      orderedQty: 2,
      shippedQty: 2,
    });
    await fulfillment.returnLine('ord-u2', 'line-u2', {
      quantity: 1,
      restock: true,
      reason: 'damage',
      actor: { id: 'admin-1', name: 'Admin' },
    });
    await expect(
      fulfillment.unshipLine('ord-u2', 'line-u2', {
        quantity: 2,
        actor: { id: 'admin-1', name: 'Admin' },
      })
    ).rejects.toThrow();

    // P1-10: reserveLine unified RHS scope allows reserving dedicated arrival when available = 0
    await db
      .prepare(`UPDATE inventory_balances SET on_hand = 2, reserved = 2 WHERE variant_id = 'var-2'`)
      .run();
    await seedOrderWithLine(db, {
      orderId: 'ord-r1',
      orderNo: 'SO-R1',
      lineId: 'line-r1',
      variantId: 'var-2',
      status: 'arrived',
      orderedQty: 1,
      receivedQty: 1,
    });
    await seedOrderWithLine(db, {
      orderId: 'ord-r2',
      orderNo: 'SO-R2',
      lineId: 'line-r2',
      variantId: 'var-2',
      status: 'arrived',
      orderedQty: 1,
      receivedQty: 1,
    });

    await expect(
      fulfillment.reserveLine('ord-r1', 'line-r1', {
        quantity: 1,
        actor: { id: 'admin-1', name: 'Admin' },
      })
    ).resolves.toMatchObject({ order_id: 'ord-r1', quantity: 1 });
    await expect(
      fulfillment.reserveLine('ord-r2', 'line-r2', {
        quantity: 1,
        actor: { id: 'admin-1', name: 'Admin' },
      })
    ).resolves.toMatchObject({ order_id: 'ord-r2', quantity: 1 });
  });

  it('P1-6 & P1-7: DemandService releases reservation on force-revert to pending; updateStatus enforces expectedCurrentStatus; createManagedOrder tracks per-line demand sync progress', async () => {
    const db = createTestDb();
    await seedBaseEntities(db);
    await seedOrderWithLine(db, {
      orderId: 'ord-d1',
      orderNo: 'SO-D1',
      lineId: 'line-d1',
      status: 'confirmed',
      orderedQty: 3,
    });

    const demand = new DemandService(db);
    await demand.syncOrderTransition({
      orderId: 'ord-d1',
      fromStatus: 'pending',
      toStatus: 'confirmed',
      variantId: 'var-1',
      quantity: 3,
    });
    let bal = await db
      .prepare(`SELECT reserved FROM inventory_balances WHERE variant_id = 'var-1'`)
      .first();
    expect(bal.reserved).toBe(3);

    // Force revert confirmed -> pending must release reservation
    await demand.syncOrderTransition({
      orderId: 'ord-d1',
      fromStatus: 'confirmed',
      toStatus: 'pending',
      variantId: 'var-1',
      quantity: 3,
    });
    bal = await db
      .prepare(`SELECT reserved FROM inventory_balances WHERE variant_id = 'var-1'`)
      .first();
    expect(bal.reserved).toBe(0);

    // expectedCurrentStatus blocks stale void
    const orderRepo = new OrderRepository(db);
    await expect(
      orderRepo.updateStatus('ord-d1', 'void', 'sales', { expectedCurrentStatus: 'pending' })
    ).rejects.toBeInstanceOf(ConflictError);

    // P1-7 / ORD-02: 同变体多行建单合并为单条净差额预留，且批处理失败时整批原子回滚、零半写状态
    const cmdService = new OrderCommandService(db);
    const preparedCreate = await cmdService.prepareManagedOrderCreateBatch(
      {
        salespersonId: 'sp-1',
        status: 'confirmed',
        lines: [
          { name: 'Coat L1', productId: 'prod-1', variantId: 'var-1', quantity: 1 },
          { name: 'Coat L2', productId: 'prod-1', variantId: 'var-1', quantity: 2 },
        ],
      },
      { id: 'admin-1', name: 'Admin' },
      { extraStatementSlots: 0 }
    );
    expect(preparedCreate.affectedVariantIds).toEqual(['var-1']);

    // 1. 模拟批处理末尾失败：整批原子回滚，orders / order_lines / inventory_balances / inventory_ledger 均零半写
    await expect(
      executeAtomicBatch(db, [
        ...preparedCreate.statements,
        db.prepare(`SELECT json_extract('not-json', '$')`),
      ])
    ).rejects.toThrow(/malformed JSON/i);
    expect(
      await db.prepare('SELECT id FROM orders WHERE id = ?').bind(preparedCreate.orderId).first()
    ).toBeNull();
    expect(
      await db
        .prepare('SELECT COUNT(*) AS cnt FROM order_lines WHERE order_id = ?')
        .bind(preparedCreate.orderId)
        .first()
    ).toEqual({ cnt: 0 });
    expect(
      await db.prepare(`SELECT reserved FROM inventory_balances WHERE variant_id = 'var-1'`).first()
    ).toEqual({ reserved: 0 });

    // 2. 正常提交：同批原子落库订单、两行明细，且同变体两行合并为单条净差额（+3）预留流水
    await executeAtomicBatch(db, preparedCreate.statements);
    expect(
      await db
        .prepare('SELECT COUNT(*) AS cnt FROM order_lines WHERE order_id = ?')
        .bind(preparedCreate.orderId)
        .first()
    ).toEqual({ cnt: 2 });
    expect(
      await db.prepare(`SELECT reserved FROM inventory_balances WHERE variant_id = 'var-1'`).first()
    ).toEqual({ reserved: 3 });
    const ledgerRows = (
      await db
        .prepare(
          `SELECT event_type, quantity_delta FROM inventory_ledger WHERE reference_id = ?`
        )
        .bind(preparedCreate.orderId)
        .all()
    ).results;
    expect(ledgerRows).toEqual([{ event_type: 'reservation_hold', quantity_delta: 3 }]);
  });

  it('P1-8: PaymentRepository ROUND(...,2) handles float precision, blocks archived orders, and rejects non-positive refund', async () => {
    const db = createTestDb();
    await seedBaseEntities(db);
    await seedOrderWithLine(db, {
      orderId: 'ord-pay',
      orderNo: 'SO-PAY',
      lineId: 'line-pay',
      status: 'confirmed',
      orderedQty: 1,
      unitPrice: 1000,
    });

    const payRepo = new PaymentRepository(db);
    const p1 = await payRepo.create({ orderId: 'ord-pay', amount: 100.1 });
    await payRepo.create({ orderId: 'ord-pay', amount: 200.2 });
    const p3 = await payRepo.create({ orderId: 'ord-pay', amount: 50.0 });
    const refund = await payRepo.createRefundIfWithinPaid({ orderId: 'ord-pay', amount: 300.3 });
    expect(refund).toBeTruthy();

    // Deleting p3 (50.0) leaves 100.1 + 200.2 - 300.3 = -5.68e-14 in IEEE-754; ROUND(..., 2) = 0 >= 0 must allow!
    await expect(payRepo.delete(p3.id, 'ord-pay')).resolves.toBe(true);
    // Deleting p1 (100.1) leaves -100.1 < 0 -> must reject with 409 ConflictError
    await expect(payRepo.delete(p1.id, 'ord-pay')).rejects.toBeInstanceOf(ConflictError);

    // Reject 0 / NaN refund up front
    await expect(
      payRepo.createRefundIfWithinPaid({ orderId: 'ord-pay', amount: 0 })
    ).rejects.toBeInstanceOf(BadRequestError);

    // Archived order blocks both refund and delete at SQL level
    await db
      .prepare(`UPDATE orders SET archived_at = 1710000999000 WHERE id = 'ord-pay'`)
      .run();
    await expect(
      payRepo.createRefundIfWithinPaid({ orderId: 'ord-pay', amount: 10 })
    ).resolves.toBeNull();
    await expect(payRepo.delete(p1.id, 'ord-pay')).rejects.toBeInstanceOf(BadRequestError);
  });

  it('P1-9 & P1-11: PurchaseOrderRepository status guards & StocktakeRepository lease/baseline guards', async () => {
    const db = createTestDb();
    await seedBaseEntities(db);
    const nowTs = 1710000000000;

    // P1-9: PO status SQL guards
    const poRepo = new PurchaseOrderRepository(db);
    await db
      .prepare(
        `INSERT INTO purchase_orders (id, po_no, status, created_at, updated_at)
         VALUES ('po-guard', 'PO-GUARD-1', 'ordered', ?, ?)`
      )
      .bind(nowTs, nowTs)
      .run();
    await db
      .prepare(
        `INSERT INTO purchase_order_items (id, po_id, product_id, variant_id, quantity, received_qty, cancelled_qty, unit_cost, created_at)
         VALUES ('poi-guard', 'po-guard', 'prod-1', 'var-1', 5, 2, 0, 100, ?)`
      )
      .bind(nowTs)
      .run();

    // Cannot cancel when received_qty > 0
    await expect(poRepo.updateStatusIfCurrent('po-guard', 'ordered', 'cancelled')).resolves.toBe(
      false
    );
    // Cannot arrive when outstanding (5 - 2 - 0 = 3) > 0
    await expect(poRepo.updateStatusIfCurrent('po-guard', 'ordered', 'arrived')).resolves.toBe(
      false
    );
    // Once remaining 3 are cancelled (shortage-closed), arrived succeeds
    await db
      .prepare(`UPDATE purchase_order_items SET cancelled_qty = 3 WHERE id = 'poi-guard'`)
      .run();
    await expect(poRepo.updateStatusIfCurrent('po-guard', 'ordered', 'arrived')).resolves.toBe(true);

    // P1-11: StocktakeRepository updateItems blocks active lease + adjustInventory falls back to product_variants.stock_quantity
    const stocktakeRepo = new StocktakeRepository(db, {
      InventoryServiceFactory: (database) => new InventoryService(database),
    });
    await db
      .prepare(
        `INSERT INTO product_variants (id, product_id, sku, price, cost_price, stock_quantity, status, created_at, updated_at)
         VALUES ('var-nobal', 'prod-1', 'SKU-NOBAL', 100, 40, 7, 'active', ?, ?)`
      )
      .bind(nowTs, nowTs)
      .run();

    const st = await stocktakeRepo.create({ createdBy: 'admin-1', note: 'test' });
    const detail = await stocktakeRepo.findById(st.id);
    const nobalItem = detail.items.find((it) => it.variantId === 'var-nobal');
    expect(nobalItem).toBeTruthy();

    // Simulate active adjusting_at lease -> updateItems must throw 409
    await db
      .prepare(`UPDATE stocktakes SET adjusting_at = ? WHERE id = ?`)
      .bind(Date.now(), st.id)
      .run();
    await expect(
      stocktakeRepo.updateItems(st.id, [{ itemId: nobalItem.id, actualQty: 9 }])
    ).rejects.toBeInstanceOf(ConflictError);

    // Clear lease, update actualQty to 9 (baseline from product_variants.stock_quantity = 7 -> diff +2), adjustInventory succeeds
    await db.prepare(`UPDATE stocktakes SET adjusting_at = NULL WHERE id = ?`).bind(st.id).run();
    await stocktakeRepo.updateItems(st.id, [{ itemId: nobalItem.id, actualQty: 9 }]);
    const adj = await stocktakeRepo.adjustInventory(st.id, 'admin-1');
    expect(adj.adjustedCount).toBe(1);

    const pvAfter = await db
      .prepare(`SELECT stock_quantity FROM product_variants WHERE id = 'var-nobal'`)
      .first();
    const balAfter = await db
      .prepare(`SELECT on_hand FROM inventory_balances WHERE variant_id = 'var-nobal'`)
      .first();
    expect(pvAfter.stock_quantity).toBe(9);
    expect(balAfter.on_hand).toBe(9);
  });

  it('P1-12, P1-13 & P2-11: updateComposite guards rebind & syncs unit_price; reversal guards shipped_qty; shortage closure rolls back procurement_status; deleteWithRelations & markDelivered guards', async () => {
    const db = createTestDb();
    await seedBaseEntities(db);
    const nowTs = 1710000000000;

    // P1-12: rebind variant_id syncs unit_price to new variant price (880), and blocks when shipped_qty > 0
    await seedOrderWithLine(db, {
      orderId: 'ord-rebind',
      orderNo: 'SO-REBIND',
      lineId: 'line-rebind',
      status: 'pending',
      variantId: 'var-1',
      unitPrice: 500,
    });
    const orderRepo = new OrderRepository(db);
    await orderRepo.updateComposite({
      id: 'ord-rebind',
      actorType: 'admin',
      productId: 'prod-1',
      variantId: 'var-2',
      newData: { name: 'Cashmere Coat' },
    });
    const lineAfterRebind = await db
      .prepare(`SELECT variant_id, unit_price FROM order_lines WHERE id = 'line-rebind'`)
      .first();
    expect(lineAfterRebind.variant_id).toBe('var-2');
    expect(lineAfterRebind.unit_price).toBe(880);

    // Simulate shipped_qty > 0 -> rebinding variant_id must be rejected at SQL level
    await db
      .prepare(`UPDATE order_lines SET shipped_qty = 1 WHERE id = 'line-rebind'`)
      .run();
    await expect(
      orderRepo.updateComposite({
        id: 'ord-rebind',
        actorType: 'admin',
        productId: 'prod-1',
        variantId: 'var-1',
        newData: { name: 'Cashmere Coat' },
      })
    ).rejects.toBeInstanceOf(ConflictError);

    // P2-11: Receipt reversal blocks reversing below shipped_qty
    await seedOrderWithLine(db, {
      orderId: 'ord-rev',
      orderNo: 'SO-REV',
      lineId: 'line-rev',
      status: 'arrived',
      procurementStatus: 'arrived',
      orderedQty: 3,
      procuredQty: 3,
      receivedQty: 3,
      shippedQty: 2,
    });
    await db
      .prepare(
        `INSERT INTO purchase_orders (id, po_no, status, created_at, updated_at)
         VALUES ('po-rev', 'PO-REV-1', 'arrived', ?, ?)`
      )
      .bind(nowTs, nowTs)
      .run();
    await db
      .prepare(
        `INSERT INTO purchase_order_items (id, po_id, product_id, variant_id, pre_order_id, order_line_id, quantity, received_qty, unit_cost, created_at)
         VALUES ('poi-rev', 'po-rev', 'prod-1', 'var-1', 'ord-rev', 'line-rev', 3, 3, 100, ?)`
      )
      .bind(nowTs)
      .run();
    await db
      .prepare(
        `INSERT INTO purchase_receipts (id, purchase_order_id, purchase_order_item_id, product_id, variant_id, order_line_id, receipt_no, received_qty, received_at, created_at, updated_at)
         VALUES ('rcpt-1', 'po-rev', 'poi-rev', 'prod-1', 'var-1', 'line-rev', 'RCV-1', 3, ?, ?, ?)`
      )
      .bind(nowTs, nowTs, nowTs)
      .run();

    const reversalSvc = new OrderProcurementReceiptReversalService(db);
    await expect(
      reversalSvc.reverseReceipt(
        'po-rev',
        'rcpt-1',
        { note: 'wrong receipt' },
        { actorId: 'admin-1', actorName: 'Admin' }
      )
    ).rejects.toThrow(/已发货|shipped/i);

    // P2-11: ShortageClosure rolls back orders.procurement_status from 'ordered' to 'none'
    await seedOrderWithLine(db, {
      orderId: 'ord-short',
      orderNo: 'SO-SHORT',
      lineId: 'line-short',
      status: 'confirmed',
      procurementStatus: 'ordered',
      orderedQty: 2,
      procuredQty: 2,
      receivedQty: 0,
    });
    await db
      .prepare(
        `INSERT INTO purchase_orders (id, po_no, status, created_at, updated_at)
         VALUES ('po-short', 'PO-SHORT-1', 'ordered', ?, ?)`
      )
      .bind(nowTs, nowTs)
      .run();
    await db
      .prepare(
        `INSERT INTO purchase_order_items (id, po_id, product_id, variant_id, pre_order_id, order_line_id, quantity, received_qty, cancelled_qty, unit_cost, created_at)
         VALUES ('poi-short', 'po-short', 'prod-1', 'var-1', 'ord-short', 'line-short', 2, 0, 0, 100, ?)`
      )
      .bind(nowTs)
      .run();

    const shortageSvc = new PurchaseOrderShortageClosureService(db);
    await shortageSvc.closeShortages(
      'po-short',
      {
        items: [{ purchase_order_item_id: 'poi-short', close_qty: 2 }],
        note: 'out of stock',
      },
      { actorId: 'admin-1', actorName: 'Admin' }
    );
    const ordAfterShortage = await db
      .prepare(`SELECT procurement_status FROM orders WHERE id = 'ord-short'`)
      .first();
    expect(ordAfterShortage.procurement_status).toBe('none');

    // P2-11: deleteWithRelations returns 404 for missing order, 409 for active PO item; markDelivered blocks unshipped order
    await expect(orderRepo.deleteOrderCascading('ord-does-not-exist')).rejects.toBeInstanceOf(
      NotFoundError
    );
    await db.prepare(`UPDATE orders SET status = 'void' WHERE id = 'ord-rev'`).run();
    await db.prepare(`UPDATE order_lines SET shipped_qty = 0 WHERE id = 'line-rev'`).run();
    await expect(orderRepo.deleteOrderCascading('ord-rev')).rejects.toBeInstanceOf(ConflictError);

    const markRes = await orderRepo.markDelivered('ord-short', { timestamp: nowTs });
    expect(markRes.changes).toBe(0);
  });

  it('P1-16 & P1-26: ProfitRepository received_qty weighting & truncation meta, OrderStatsRepository soft-delete filter, summary-projection OR precedence', async () => {
    const db = createTestDb();
    await seedBaseEntities(db);
    const nowTs = 1710000000000;

    // Order with 2 PO items: item1 shortage-closed (qty=10, received=4, cancelled=6, cost=100), item2 (qty=6, received=6, cost=120)
    // Weighted by received_qty: (4*100 + 6*120) / 10 = 112 (NOT 107.5!)
    await seedOrderWithLine(db, {
      orderId: 'ord-prof',
      orderNo: 'SO-PROF',
      lineId: 'line-prof',
      status: 'fulfilled',
      procurementStatus: 'ordered', // stale legacy procurement_status on a completed order!
      orderedQty: 10,
      shippedQty: 10,
      unitPrice: 200,
      nowTs,
    });
    await db
      .prepare(
        `INSERT INTO purchase_orders (id, po_no, status, created_at, updated_at)
         VALUES ('po-p1', 'PO-P1', 'arrived', ?, ?), ('po-p2', 'PO-P2', 'arrived', ?, ?)`
      )
      .bind(nowTs, nowTs, nowTs, nowTs)
      .run();
    await db
      .prepare(
        `INSERT INTO purchase_order_items (id, po_id, product_id, variant_id, pre_order_id, order_line_id, quantity, received_qty, cancelled_qty, unit_cost, created_at)
         VALUES
           ('poi-p1', 'po-p1', 'prod-1', 'var-1', 'ord-prof', 'line-prof', 10, 4, 6, 100, ?),
           ('poi-p2', 'po-p2', 'prod-1', 'var-1', 'ord-prof', 'line-prof', 6, 6, 0, 120, ?)`
      )
      .bind(nowTs, nowTs)
      .run();

    const profitRepo = new ProfitRepository(db);
    const orderProfitLines = await profitRepo.findOrderLinesForProfit('ord-prof');
    expect(orderProfitLines).toHaveLength(1);
    expect(orderProfitLines[0].po_unit_cost).toBeCloseTo(112, 4);

    // Truncation metadata check with limit = 1 when 2 lines exist
    await seedOrderWithLine(db, {
      orderId: 'ord-prof-2',
      orderNo: 'SO-PROF-2',
      lineId: 'line-prof-2',
      status: 'confirmed',
      orderedQty: 1,
      nowTs: nowTs + 1000,
    });
    const summaryLines = await profitRepo.findOrderLinesForProfitSummary({ limit: 1 });
    expect(summaryLines).toHaveLength(1);
    expect(summaryLines.truncated).toBe(true);

    // P1-16: OrderStatsRepository.getLast7DaysShareTrend excludes is_deleted = 1 folders
    await db
      .prepare(
        `INSERT INTO folders (id, name, is_public, is_deleted, created_at, updated_at)
         VALUES ('f-live', 'Live', 1, 0, ?, ?), ('f-del', 'Deleted', 1, 1, ?, ?)`
      )
      .bind(nowTs, nowTs, nowTs, nowTs)
      .run();
    const statsRepo = new OrderStatsRepository(db);
    const shareTrend = await statsRepo.getLast7DaysShareTrend(nowTs - 1000);
    const totalShares = shareTrend.reduce((sum, row) => sum + Number(row.count || 0), 0);
    expect(totalShares).toBe(1);

    // P1-16: findStalePending excludes archived pending orders and respects limit
    await seedOrderWithLine(db, {
      orderId: 'ord-pend-live',
      orderNo: 'SO-PL',
      lineId: 'line-pl',
      status: 'pending',
      archivedAt: null,
      nowTs: 1000,
    });
    await seedOrderWithLine(db, {
      orderId: 'ord-pend-arch',
      orderNo: 'SO-PA',
      lineId: 'line-pa',
      status: 'pending',
      archivedAt: 2000,
      nowTs: 1000,
    });
    const orderRepo = new OrderRepository(db);
    const stale = await orderRepo.findStalePending(5000, { limit: 10 });
    expect(stale.map((r) => r.id)).toEqual(['ord-pend-live']);

    // P1-26: summary-projection OR precedence: ord-prof has display_status='completed' (via trigger)
    // while legacy orders.procurement_status='ordered'; filtering by 'ordered' must NOT return ord-prof!
    const orderedList = await orderRepo.listForAdmin({ procurementStatus: 'ordered' });
    expect(orderedList.items.some((o) => o.id === 'ord-prof')).toBe(false);
  });
});
