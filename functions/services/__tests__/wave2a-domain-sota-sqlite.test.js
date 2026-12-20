// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

import { createRealSqliteD1 } from '../../../test/helpers/real-sqlite-d1.js';
import { AppError, BadRequestError, ConflictError } from '../../lib/hono/errors.js';
import { executeAtomicBatch } from '../../lib/db/batch.js';
import { InventoryService } from '../InventoryService.js';
import { DemandService } from '../DemandService.js';
import { syncOrderDemandTransitionsByLines } from '../../api/utils/order-demand-sync.js';
import {
  detectReservationLedgerAnomalies,
  projectInventoryBalances,
  projectOrderLineReservations,
} from '../InventoryProjectionService.js';
import { OrderLineFulfillmentService } from '../OrderLineFulfillmentService/index.js';
import { OrderStateTransitionService } from '../OrderStateTransitionService.js';
import { OrderProcurementDomainService } from '../OrderProcurementDomainService.js';
import { OrderProcurementReceiptReversalService } from '../OrderProcurementReceiptReversalService.js';
import { PurchaseOrderShortageClosureService } from '../PurchaseOrderShortageClosureService.js';
import { CostAllocationService } from '../CostAllocationService.js';
import { PurchaseOrderService } from '../PurchaseOrderService.js';
import { StocktakeService } from '../StocktakeService.js';
import { safeCleanupReservedCommand } from '../order-procurement-shared.js';
import { BlobRepository } from '../../repositories/BlobRepository.js';
import {
  prepareBatchUpdateStatusStatements,
  prepareUpdateStatusStatements,
} from '../../repositories/order/mutations.js';
import { PaymentRepository } from '../../repositories/PaymentRepository.js';
import { ProfitRepository } from '../../repositories/ProfitRepository.js';
import { PurchaseOrderRepository } from '../../repositories/PurchaseOrderRepository.js';
import { claimOrUploadCasBlob, uploadToBlobStorage } from '../../api/utils/blob-utils.js';
import { storeFile } from '../../api/utils/file-utils.js';
import { runIdempotentCommand } from '../../lib/hono/routes/_shared/command-idempotency.js';
import { reconcileInventoryBalances } from '../../api/cron/reconcile.js';
import { runOutboxPoller } from '../../api/cron/outbox.js';
import { onRequest as remindersOnRequest } from '../../api/cron/reminders.js';
import { getChinaDateStr } from '../../api/utils/date.js';
import storesRoute from '../../lib/hono/routes/manage/stores.js';
import storeTransfersRoute from '../../lib/hono/routes/manage/store-transfers.js';

function createMigratedDb() {
  return createRealSqliteD1({ applyMigrations: true, foreignKeys: true });
}

async function seedCatalog(db, { productId = 'prod-1', variantId = 'var-1', sku = 'SKU-1', stock = 10, price = 100, costPrice = 50, createBalance = true } = {}) {
  const ts = 1740000000000;
  await db
    .prepare(
      `INSERT OR IGNORE INTO products (id, name, created_at, updated_at) VALUES (?, 'Test Product', ?, ?)`
    )
    .bind(productId, ts, ts)
    .run();
  await db
    .prepare(
      `INSERT INTO product_variants (id, product_id, sku, price, cost_price, stock_quantity, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`
    )
    .bind(variantId, productId, sku, price, costPrice, stock, ts, ts)
    .run();
  if (createBalance) {
    await db
      .prepare(
        `INSERT INTO inventory_balances (variant_id, on_hand, reserved, available, updated_at)
         VALUES (?, ?, 0, ?, ?)`
      )
      .bind(variantId, stock, stock, ts)
      .run();
    if (stock > 0) {
      await db
        .prepare(
          `INSERT INTO inventory_ledger (id, variant_id, event_type, quantity_delta, reference_type, reference_id, occurred_at, metadata, created_at)
           VALUES (?, ?, 'purchase_received', ?, 'seed', ?, ?, '{}', ?)`
        )
        .bind(`seed-led-${variantId}`, variantId, stock, variantId, ts, ts)
        .run();
      await db
        .prepare(
          `INSERT INTO inventory_events (id, variant_id, event_type, quantity_delta, source_type, source_id, metadata, occurred_at, created_at)
           VALUES (?, ?, 'purchase_received', ?, 'seed', ?, '{}', ?, ?)`
        )
        .bind(`seed-evt-${variantId}`, variantId, stock, variantId, ts, ts)
        .run();
    }
  }
}

async function seedOrderWithLines(db, {
  orderId,
  orderNo = null,
  status = 'pending',
  storeId = null,
  salespersonId = 'sp-default',
  deadlineDate = null,
  createdAt = 1740000000000,
  lines = [],
}) {
  if (salespersonId) {
    await db
      .prepare(
        `INSERT OR IGNORE INTO salespersons (id, name, store, password_hash, access_token, created_at, updated_at)
         VALUES (?, 'Default Sales', 'Main', 'hash', ?, ?, ?)`
      )
      .bind(salespersonId, `tok-${salespersonId}`, createdAt, createdAt)
      .run();
  }
  await db
    .prepare(
      `INSERT INTO orders (id, order_no, salesperson_id, store_id, original_data, current_data, status, deadline_date, created_at, updated_at)
       VALUES (?, ?, ?, ?, '{}', '{}', ?, ?, ?, ?)`
    )
    .bind(
      orderId,
      orderNo || `SO-${orderId}`,
      salespersonId,
      storeId,
      status,
      deadlineDate,
      createdAt,
      createdAt
    )
    .run();

  for (const line of lines) {
    await db
      .prepare(
        `INSERT INTO order_lines (
           id, order_id, product_id, variant_id, ordered_qty, procured_qty,
           received_qty, reserved_qty, shipped_qty, cancelled_qty,
           unit_price, snapshot_name, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        line.id,
        orderId,
        line.productId || 'prod-1',
        line.variantId || 'var-1',
        line.orderedQty ?? 1,
        line.procuredQty ?? 0,
        line.receivedQty ?? 0,
        line.reservedQty ?? 0,
        line.shippedQty ?? 0,
        line.cancelledQty ?? 0,
        line.unitPrice ?? 100,
        line.snapshotName || 'Test Product',
        createdAt,
        createdAt
      )
      .run();
  }
}

describe('Wave 2A Domain SOTA Invariants & Concurrency Suite (Real SQLite)', () => {
  it('P0-1: B1 atomic event engine pairs shipment/unshipment with line-scoped reservations, prevents cross-order theft, and replays deterministically', async () => {
    const db = createMigratedDb();
    try {
      await seedCatalog(db, { variantId: 'var-b1', stock: 10 });
      await seedOrderWithLines(db, {
        orderId: 'ord-a',
        status: 'pending',
        lines: [{ id: 'line-a', variantId: 'var-b1', orderedQty: 3 }],
      });
      await seedOrderWithLines(db, {
        orderId: 'ord-b',
        status: 'pending',
        lines: [{ id: 'line-b', variantId: 'var-b1', orderedQty: 4 }],
      });

      const transitionSvc = new OrderStateTransitionService(db, { now: () => 1740000001000 });
      const fulfillmentSvc = new OrderLineFulfillmentService(db, { now: () => 1740000002000 });

      // 两单依次确认：order_line_reservations 各自记录 3 与 4，总 reserved = 7
      await transitionSvc.transitionOrderStatus({
        order: { id: 'ord-a', status: 'pending' },
        targetStatus: 'confirmed',
        expectedCurrentStatus: 'pending',
      });
      await transitionSvc.transitionOrderStatus({
        order: { id: 'ord-b', status: 'pending' },
        targetStatus: 'confirmed',
        expectedCurrentStatus: 'pending',
      });

      const resA1 = await db
        .prepare("SELECT held_qty FROM order_line_reservations WHERE order_line_id = 'line-a'")
        .first();
      const resB1 = await db
        .prepare("SELECT held_qty FROM order_line_reservations WHERE order_line_id = 'line-b'")
        .first();
      expect(resA1.held_qty).toBe(3);
      expect(resB1.held_qty).toBe(4);

      // 订单 A 发货 3 件：仅释放订单 A 的 3 件预留，绝不触碰订单 B 的 4 件预留
      await fulfillmentSvc.shipLine('ord-a', 'line-a', { quantity: 3 });

      const balAfterShip = await db
        .prepare("SELECT on_hand, reserved, available FROM inventory_balances WHERE variant_id = 'var-b1'")
        .first();
      expect(balAfterShip).toEqual({ on_hand: 7, reserved: 4, available: 3 });
      expect(
        (await db.prepare("SELECT held_qty FROM order_line_reservations WHERE order_line_id = 'line-a'").first()).held_qty
      ).toBe(0);
      expect(
        (await db.prepare("SELECT held_qty FROM order_line_reservations WHERE order_line_id = 'line-b'").first()).held_qty
      ).toBe(4);

      // 撤发订单 A 2 件：成对恢复 on_hand(+2) 与本行预留(+2)
      await fulfillmentSvc.unshipLine('ord-a', 'line-a', { quantity: 2 });

      const balAfterUnship = await db
        .prepare("SELECT on_hand, reserved, available FROM inventory_balances WHERE variant_id = 'var-b1'")
        .first();
      expect(balAfterUnship).toEqual({ on_hand: 9, reserved: 6, available: 3 });
      expect(
        (await db.prepare("SELECT held_qty FROM order_line_reservations WHERE order_line_id = 'line-a'").first()).held_qty
      ).toBe(2);

      // InventoryProjectionService 全量重放 inventory_events 与 inventory_balances / order_line_reservations 100% 确定性一致
      const { results: events } = await db
        .prepare("SELECT * FROM inventory_events WHERE variant_id = 'var-b1' ORDER BY occurred_at ASC, rowid ASC")
        .all();
      expect(detectReservationLedgerAnomalies(events)).toEqual([]);
      expect(projectInventoryBalances(events)).toEqual({
        on_hand: 9,
        reserved: 6,
        available: 3,
      });
      expect(projectOrderLineReservations(events)).toEqual({
        byLine: { 'line-a': 2, 'line-b': 4 },
        totalReserved: 6,
      });

      // 多行订单回退 confirmed -> pending：若并发发货改变了行进度，旧快照回退被 CAS 拦截返回 409
      await seedOrderWithLines(db, {
        orderId: 'ord-multi',
        status: 'pending',
        lines: [
          { id: 'line-m1', variantId: 'var-b1', orderedQty: 2 },
          { id: 'line-m2', variantId: 'var-b1', orderedQty: 2 },
        ],
      });
      await transitionSvc.transitionOrderStatus({
        order: { id: 'ord-multi', status: 'pending' },
        targetStatus: 'confirmed',
        expectedCurrentStatus: 'pending',
      });
      // 先在并发发货前准备回退语句组（捕获旧行进度快照）
      const stalePrepared = await prepareUpdateStatusStatements(
        db,
        'ord-multi',
        'void',
        'admin',
        { expectedCurrentStatus: 'confirmed', timestamp: 1740000003000 }
      );
      // 并发发货 1 件改变 line-m1.shipped_qty
      await fulfillmentSvc.shipLine('ord-multi', 'line-m1', { quantity: 1 });
      // 提交持旧快照准备的回退 batch：多行聚合进度 CAS 必须原子拦截回滚！
      await expect(executeAtomicBatch(db, stalePrepared.statements)).rejects.toThrow(/malformed JSON/i);
    } finally {
      db.close();
    }
  });

  it('P0-2: R2 CAS uses immutable cas/<hash>/<uuid> keys, claimActiveBlobReturning defeats ABA, and race loser cleans orphan key', async () => {
    const db = createMigratedDb();
    try {
      const r2Objects = new Map();
      const deletedKeys = [];
      const r2Bucket = {
        put: vi.fn(async (key, body) => {
          r2Objects.set(key, body);
        }),
        delete: vi.fn(async (key) => {
          deletedKeys.push(key);
          r2Objects.delete(key);
        }),
      };
      const env = { DB: db, R2_BUCKET: r2Bucket };
      const hash = 'c'.repeat(64);
      const blobRepo = new BlobRepository(db);

      // 1. 首次上传必须写入不可变物理键 cas/<hash>/<uuid>，绝不写裸 hash
      const first = await uploadToBlobStorage(env, hash, new Uint8Array([1, 2, 3]), 'image/png', 3);
      expect(first.storageKey).toMatch(new RegExp(`^cas/${hash}/[0-9a-f-]{36}$`, 'i'));
      expect(first.storageKey).not.toBe(hash);
      expect(r2Objects.has(first.storageKey)).toBe(true);

      // 2. 模拟 ABA：旧键 K_old 进入 deleting，被新上传者原子替换为 K_new
      await blobRepo.decrementRefCount(hash, { graceMs: 0 });
      const claimedForGc = await blobRepo.claimBlobsForGc({ nowTs: Date.now() + 1000, eligibleBeforeTs: Date.now() + 1000 });
      expect(claimedForGc).toHaveLength(1);
      expect(claimedForGc[0].storage_key).toBe(first.storageKey);

      const second = await uploadToBlobStorage(env, hash, new Uint8Array([1, 2, 3]), 'image/png', 3);
      expect(second.storageKey).toMatch(new RegExp(`^cas/${hash}/[0-9a-f-]{36}$`, 'i'));
      expect(second.storageKey).not.toBe(first.storageKey);

      // 旧 GC 终结失败（不删新活跃行）
      expect(await blobRepo.completeBlobGc(hash, claimedForGc[0].gc_token)).toBe(false);

      // 3. claimActiveBlobReturning 单条 SQL 原子拿到 K_new 与 ref_count = 2（零 Read-Then-Increment ABA）
      const claimed = await blobRepo.claimActiveBlobReturning(hash);
      expect(claimed).toEqual(
        expect.objectContaining({
          content_hash: hash,
          storage_key: second.storageKey,
          ref_count: 2,
        })
      );

      // 4. 并发竞争败北（tryClaimFirst=false 强制先写 freshKey）：自动补偿删除孤儿 freshKey 并返回胜出者 K_new
      const raceRes = await claimOrUploadCasBlob(env, {
        hash,
        body: new Uint8Array([1, 2, 3]),
        mimeType: 'image/png',
        size: 3,
        tryClaimFirst: false,
      });
      expect(raceRes.storageKey).toBe(second.storageKey);
      expect(deletedKeys).toHaveLength(1);
      expect(deletedKeys[0]).not.toBe(second.storageKey);
      expect(r2Objects.has(deletedKeys[0])).toBe(false);

      // 5. storeFile 端到端走同一 CAS 状态机并落库不可变物理键
      const payload = new Uint8Array([9, 8, 7, 6]);
      const file = new File([payload], 'cas-test.png', { type: 'image/png' });
      const stored = await storeFile(env, file, { folderId: 'root', createdBy: 'admin-1' });
      expect(stored.storageKey).toMatch(/^cas\/[a-f0-9]{64}\/[0-9a-f-]{36}$/i);
      const dbFile = await db.prepare('SELECT storage_key, content_hash FROM files WHERE id = ?').bind(stored.id).first();
      const dbBlob = await blobRepo.findByHash(dbFile.content_hash);
      expect(dbFile.storage_key).toBe(dbBlob.storage_key);
    } finally {
      db.close();
    }
  });

  it('P1-2: OrderMutationRepository accepts historical delivered status as equivalent to fulfilled across single, batch, and composite updates', async () => {
    const db = createMigratedDb();
    try {
      await seedCatalog(db, { variantId: 'var-deliv', stock: 10 });
      await seedOrderWithLines(db, {
        orderId: 'ord-legacy-1',
        status: 'delivered',
        lines: [{ id: 'line-leg-1', variantId: 'var-deliv', orderedQty: 2, shippedQty: 2 }],
      });
      await seedOrderWithLines(db, {
        orderId: 'ord-legacy-2',
        status: 'delivered',
        lines: [{ id: 'line-leg-2', variantId: 'var-deliv', orderedQty: 1, shippedQty: 1 }],
      });

      // 期望旧状态为规范值 'fulfilled'，强制流转时应成功匹配历史 'delivered' 行而不 409 死锁
      const singlePrepared = await prepareUpdateStatusStatements(
        db,
        'ord-legacy-1',
        'arrived',
        'admin',
        { expectedCurrentStatus: 'fulfilled', forceStatusTransition: true, timestamp: 1740000005000 }
      );
      await executeAtomicBatch(db, singlePrepared.statements);
      expect((await db.prepare("SELECT status FROM orders WHERE id = 'ord-legacy-1'").first()).status).toBe('arrived');

      const batchPrepared = await prepareBatchUpdateStatusStatements(
        db,
        null,
        ['ord-legacy-2'],
        'arrived',
        null,
        { forceStatusTransition: true, timestamp: 1740000006000 }
      );
      await executeAtomicBatch(db, batchPrepared.statements);
      expect((await db.prepare("SELECT status FROM orders WHERE id = 'ord-legacy-2'").first()).status).toBe('arrived');
    } finally {
      db.close();
    }
  });

  it('P1-3: enforces physical on_hand cap on reserveLine, global hard-allocation lower bound on non-shipment deductions, and post-mutation nextInventory on returns', async () => {
    const db = createMigratedDb();
    try {
      // 变体缺 inventory_balances 行，product_variants.stock_quantity = 4
      await seedCatalog(db, { variantId: 'var-alloc', stock: 4, createBalance: false });
      await seedOrderWithLines(db, {
        orderId: 'ord-alloc',
        status: 'confirmed',
        lines: [{ id: 'line-alloc', variantId: 'var-alloc', orderedQty: 10, receivedQty: 10 }],
      });

      const fulfillmentSvc = new OrderLineFulfillmentService(db, { now: () => 1740000010000 });

      // 尽管 received_qty=10，但物理 on_hand=4：超物理上限硬分配 5 件必须被拒
      await expect(
        fulfillmentSvc.reserveLine('ord-alloc', 'line-alloc', { quantity: 5 })
      ).rejects.toThrow(/available stock: 4|物理可用库存不足|超过可分配数量/);

      // 硬分配 4 件成功并自动初始化 inventory_balances
      await fulfillmentSvc.reserveLine('ord-alloc', 'line-alloc', { quantity: 4 });
      const bal = await db
        .prepare("SELECT on_hand FROM inventory_balances WHERE variant_id = 'var-alloc'")
        .first();
      expect(bal.on_hand).toBe(4);

      // 全局下界守卫：此时 active 硬分配 = 4，禁止任意非发货扣减把 on_hand 扣穿至 3
      const invSvc = new InventoryService(db, { now: () => 1740000011000 });
      const manualDeduct = await invSvc.buildMutationStatements({
        type: 'manual_adjustment',
        variantId: 'var-alloc',
        quantityDelta: -1,
        referenceType: 'test',
        referenceId: 'deduct-1',
      });
      await expect(executeAtomicBatch(db, manualDeduct.statements)).rejects.toThrow(/malformed JSON/i);

      // 采购收货冲销同样受硬分配下界守卫保护（即使 on_hand=4 >= reversal=1，但 4 - 1 = 3 < 4 必须拒 409）
      await db.batch([
        db
          .prepare(
            `INSERT INTO purchase_orders (id, po_no, status, created_at, updated_at)
             VALUES ('po-rev', 'PO-REV-1', 'ordered', 1740000000000, 1740000000000)`
          ),
        db
          .prepare(
            `INSERT INTO purchase_order_items (id, po_id, product_id, variant_id, quantity, received_qty, cancelled_qty, unit_cost, created_at)
             VALUES ('poi-rev', 'po-rev', 'prod-1', 'var-alloc', 4, 4, 0, 50, 1740000000000)`
          ),
        db
          .prepare(
            `INSERT INTO purchase_receipts (id, purchase_order_id, purchase_order_item_id, product_id, variant_id, received_qty, received_at, created_at, updated_at)
             VALUES ('rcpt-rev', 'po-rev', 'poi-rev', 'prod-1', 'var-alloc', 1, 1740000000000, 1740000000000, 1740000000000)`
          ),
      ]);
      const reversalSvc = new OrderProcurementReceiptReversalService(db, { now: () => 1740000012000 });
      await expect(
        reversalSvc.reverseReceipt('po-rev', 'rcpt-rev', { reason: 'test' })
      ).rejects.toThrow(BadRequestError);
      await expect(
        reversalSvc.reverseReceipt('po-rev', 'rcpt-rev', { reason: 'test' })
      ).rejects.toThrow(/活跃订单硬分配锁定/);

      // 退货入库与取消退货返回准确变更后 nextInventory
      await seedOrderWithLines(db, {
        orderId: 'ord-ret',
        status: 'fulfilled',
        lines: [{ id: 'line-ret', variantId: 'var-alloc', orderedQty: 2, shippedQty: 2 }],
      });
      const retPlan = await fulfillmentSvc.prepareReturnLine('ord-ret', 'line-ret', {
        quantity: 2,
        restock: true,
        reason: 'damage',
      });
      expect(retPlan.result.inventory.on_hand).toBe(6);
      await executeAtomicBatch(db, retPlan.statements);

      const retRow = await db
        .prepare("SELECT id FROM order_returns WHERE order_id = 'ord-ret' AND order_line_id = 'line-ret'")
        .first();
      const cancelPlan = await fulfillmentSvc.prepareCancelReturn('ord-ret', 'line-ret', retRow.id);
      expect(cancelPlan.result.inventory.on_hand).toBe(4);
      await executeAtomicBatch(db, cancelPlan.statements);
      expect(
        (await db.prepare("SELECT on_hand FROM inventory_balances WHERE variant_id = 'var-alloc'").first()).on_hand
      ).toBe(4);
    } finally {
      db.close();
    }
  });

  it('P1-4: projects order_lines.procured_qty deterministically from active PO net committed qty (never inflates to ordered_qty)', async () => {
    const db = createMigratedDb();
    try {
      await seedCatalog(db, { variantId: 'var-p4', stock: 0 });
      await seedOrderWithLines(db, {
        orderId: 'ord-p4',
        status: 'confirmed',
        lines: [{ id: 'line-p4', variantId: 'var-p4', orderedQty: 10, procuredQty: 0 }],
      });
      await db.batch([
        db.prepare(
          `INSERT INTO purchase_orders (id, po_no, status, created_at, updated_at)
           VALUES ('po-p4', 'PO-P4-1', 'ordered', 1740000000000, 1740000000000)`
        ),
        db.prepare(
          `INSERT INTO purchase_order_items (id, po_id, product_id, variant_id, pre_order_id, order_line_id, quantity, received_qty, cancelled_qty, unit_cost, created_at)
           VALUES ('poi-p4', 'po-p4', 'prod-1', 'var-p4', 'ord-p4', 'line-p4', 4, 0, 0, 50, 1740000000000)`
        ),
      ]);

      // 部分采购（ordered=10, PO=4）：收货 2 件后 procured_qty 必须精确为 4（绝不虚增为 10）
      const procurementSvc = new OrderProcurementDomainService(db, { now: () => 1740000020000 });
      await procurementSvc.recordPurchaseOrderReceipts('po-p4', {
        items: [{ purchase_order_item_id: 'poi-p4', received_qty: 2 }],
      });
      const afterRecv = await db
        .prepare("SELECT procured_qty, received_qty FROM order_lines WHERE id = 'line-p4'")
        .first();
      expect(afterRecv).toEqual({ procured_qty: 4, received_qty: 2 });

      // 短缺关闭剩余 2 件后 procured_qty 精确降为 2（绝非 10 - 2 = 8）
      const closureSvc = new PurchaseOrderShortageClosureService(db, { now: () => 1740000021000 });
      await closureSvc.closeShortages('po-p4', {
        items: [{ purchase_order_item_id: 'poi-p4', close_qty: 2 }],
      });
      const afterClose = await db
        .prepare("SELECT procured_qty, received_qty FROM order_lines WHERE id = 'line-p4'")
        .first();
      expect(afterClose).toEqual({ procured_qty: 2, received_qty: 2 });
    } finally {
      db.close();
    }
  });

  it('P1-5: CostAllocationService checkpoints via purchase_order_cost_allocations, keeps version unchanged on chunk 2 crash, and resumes remaining variants with exact first-time MAC', async () => {
    const db = createMigratedDb();
    try {
      const ts = 1740000000000;
      await db
        .prepare(`INSERT INTO products (id, name, created_at, updated_at) VALUES ('prod-mac', 'MAC Prod', ?, ?)`)
        .bind(ts, ts)
        .run();
      await db
        .prepare(
          `INSERT INTO purchase_orders (id, po_no, status, allocation_method, actual_shipping_cost, actual_tariff_cost, cost_allocation_version, created_at, updated_at)
           VALUES ('po-big-mac', 'PO-MAC-1', 'completed', 'by_quantity', 350, 0, 0, ?, ?)`
        )
        .bind(ts, ts)
        .run();

      // 35 个变体：每变体旧库存 10@100 + 本单已收 10@200 => stock_quantity=20，350元/350件=每件+1元 => 目标 MAC = (10*100 + 10*201)/20 = 150.5
      const variantCount = 35;
      const seedStmts = [];
      for (let i = 1; i <= variantCount; i += 1) {
        const vid = `var-mac-${String(i).padStart(2, '0')}`;
        const itemId = `poi-mac-${String(i).padStart(2, '0')}`;
        seedStmts.push(
          db
            .prepare(
              `INSERT INTO product_variants (id, product_id, sku, price, cost_price, stock_quantity, status, created_at, updated_at)
               VALUES (?, 'prod-mac', ?, 300, 100, 20, 'active', ?, ?)`
            )
            .bind(vid, `SKU-MAC-${i}`, ts, ts),
          db
            .prepare(
              `INSERT INTO purchase_order_items (id, po_id, product_id, variant_id, quantity, received_qty, cancelled_qty, unit_cost, created_at)
               VALUES (?, 'po-big-mac', 'prod-mac', ?, 10, 10, 0, 200, ?)`
            )
            .bind(itemId, vid, ts)
        );
      }
      await db.batch(seedStmts);

      const poRepo = new PurchaseOrderRepository(db);
      const costSvc = new CostAllocationService(db, {
        repo: poRepo,
        productProjectionRefreshService: { refreshByVariantIds: vi.fn(async () => {}) },
        now: () => 1740000030000,
      });

      // 拦截第 3 次 batch（batch 1 = Phase 1 计划落库，batch 2 = Chunk 1 成功，batch 3 = Chunk 2 注入故障）
      const origBatch = db.batch.bind(db);
      let callCount = 0;
      const spy = vi.spyOn(db, 'batch').mockImplementation(async (stmts) => {
        callCount += 1;
        if (callCount === 3) {
          throw new Error('D1 transient outage on chunk 2');
        }
        return origBatch(stmts);
      });

      let caughtError = null;
      try {
        await costSvc.allocateCosts('po-big-mac');
      } catch (err) {
        caughtError = err;
      }
      spy.mockRestore();

      expect(caughtError).toBeTruthy();
      expect(caughtError.partialApplied).toBe(true);
      // 关键断言 1：版本号绝不可提前推进
      const poMid = await db
        .prepare("SELECT cost_allocation_version FROM purchase_orders WHERE id = 'po-big-mac'")
        .first();
      expect(poMid.cost_allocation_version).toBe(0);

      const midStats = await db
        .prepare(
          `SELECT
             SUM(CASE WHEN applied_at IS NOT NULL THEN 1 ELSE 0 END) AS applied,
             SUM(CASE WHEN applied_at IS NULL THEN 1 ELSE 0 END) AS pending
           FROM purchase_order_cost_allocations
           WHERE purchase_order_id = 'po-big-mac' AND target_version = 1`
        )
        .first();
      expect(midStats.applied).toBeGreaterThan(0);
      expect(midStats.pending).toBeGreaterThan(0);
      expect(midStats.applied + midStats.pending).toBe(variantCount);

      // 重试断点续跑：已落账 Chunk 1 跳过不双算，未落账 Chunk 2 按首次 MAC 精确计入 unit_cost+运费
      await costSvc.allocateCosts('po-big-mac');

      const poAfter = await db
        .prepare("SELECT cost_allocation_version FROM purchase_orders WHERE id = 'po-big-mac'")
        .first();
      expect(poAfter.cost_allocation_version).toBe(1);

      const { results: variantsAfter } = await db
        .prepare("SELECT id, cost_price FROM product_variants WHERE product_id = 'prod-mac' ORDER BY id ASC")
        .all();
      expect(variantsAfter).toHaveLength(variantCount);
      for (const v of variantsAfter) {
        expect(v.cost_price).toBeCloseTo(150.5, 6);
      }
    } finally {
      db.close();
    }
  });

  it('P1-6: createFromOrders locks sorted pre_order IDs before querying and atomically aborts with zero draft PO on concurrent void', async () => {
    const db = createMigratedDb();
    try {
      await seedCatalog(db, { variantId: 'var-p6', stock: 0 });
      await seedOrderWithLines(db, {
        orderId: 'ord-p6-b',
        status: 'confirmed',
        lines: [{ id: 'line-p6-b', variantId: 'var-p6', orderedQty: 3 }],
      });
      await seedOrderWithLines(db, {
        orderId: 'ord-p6-a',
        status: 'confirmed',
        lines: [{ id: 'line-p6-a', variantId: 'var-p6', orderedQty: 2 }],
      });

      const poSvc = new PurchaseOrderService(db, { now: () => 1740000040000 });
      // 在 createWithItemsAtomic 真正执行 batch 前，模拟并发请求把 ord-p6-a 作废
      const origCreateAtomic = poSvc.repo.createWithItemsAtomic.bind(poSvc.repo);
      const atomicSpy = vi
        .spyOn(poSvc.repo, 'createWithItemsAtomic')
        .mockImplementationOnce(async (...args) => {
          await db.prepare("UPDATE orders SET status = 'void' WHERE id = 'ord-p6-a'").run();
          return origCreateAtomic(...args);
        });

      await expect(poSvc.createFromOrders(['ord-p6-b', 'ord-p6-a'])).rejects.toThrow(ConflictError);
      atomicSpy.mockRestore();

      // 单 batch 原子回滚：purchase_orders 与 purchase_order_items 零草稿残留
      expect((await db.prepare('SELECT COUNT(*) AS cnt FROM purchase_orders').first()).cnt).toBe(0);
      expect((await db.prepare('SELECT COUNT(*) AS cnt FROM purchase_order_items').first()).cnt).toBe(0);
    } finally {
      db.close();
    }
  });

  it('P1-7: PaymentRepository blocks deleting refund causing overpayment; ProfitRepository trend fallback enforces storeIds/endTimestamp/status and fail-closed', async () => {
    const db = createMigratedDb();
    try {
      const ts = 1740000000000;
      await seedCatalog(db, { variantId: 'var-p7', stock: 10, price: 100, costPrice: 40 });
      await db.batch([
        db.prepare(`INSERT INTO stores (id, code, name, is_active, created_at, updated_at) VALUES ('st-a', 'A', 'Store A', 1, ?, ?)`).bind(ts, ts),
        db.prepare(`INSERT INTO stores (id, code, name, is_active, created_at, updated_at) VALUES ('st-b', 'B', 'Store B', 1, ?, ?)`).bind(ts, ts),
      ]);

      // 订单 1：100 元，全额收款 100，退货 40（净应收 60），再退款 40（净已付 60）
      await seedOrderWithLines(db, {
        orderId: 'ord-pay-1',
        status: 'confirmed',
        storeId: 'st-a',
        createdAt: ts + 1000,
        lines: [{ id: 'line-pay-1', variantId: 'var-p7', orderedQty: 1, unitPrice: 100 }],
      });
      await seedOrderWithLines(db, {
        orderId: 'ord-store-b',
        status: 'fulfilled',
        storeId: 'st-b',
        createdAt: ts + 2000,
        lines: [{ id: 'line-store-b', variantId: 'var-p7', orderedQty: 2, unitPrice: 100 }],
      });

      const payRepo = new PaymentRepository(db);
      await payRepo.createIfWithinRemaining({ orderId: 'ord-pay-1', amount: 100 });
      // 插入一条 0.4 * 100 等价：为了整件退货，构造 2 件×50=100 更清晰，这里直接更新订单行为 2×50 并退 1 件
      await db
        .prepare("UPDATE order_lines SET ordered_qty = 2, unit_price = 50 WHERE id = 'line-pay-1'")
        .run();
      await db
        .prepare(
          `INSERT INTO order_returns (id, order_id, order_line_id, variant_id, quantity, status, created_at, updated_at)
           VALUES ('ret-1', 'ord-pay-1', 'line-pay-1', 'var-p7', 1, 'restocked', ?, ?)`
        )
        .bind(ts, ts)
        .run();
      const refund = await payRepo.createRefundIfWithinPaid({ orderId: 'ord-pay-1', amount: 50 });
      expect(refund).toBeTruthy();

      // 删掉 -50 退款将使 net_paid=100 > order_net_amount=50，必须 409 拦截
      await expect(payRepo.delete(refund.id, 'ord-pay-1')).rejects.toThrow(ConflictError);

      // ProfitRepository.findOrderLinesForProfitTrend 严格隔离 storeIds、endTimestamp、status 且非法作用域 Fail-Closed
      const profitRepo = new ProfitRepository(db);
      const storeAOnly = await profitRepo.findOrderLinesForProfitTrend(ts, {
        storeIds: ['st-a'],
        endTimestamp: ts + 1500,
        status: 'confirmed',
      });
      expect(storeAOnly).toHaveLength(1);
      expect(storeAOnly[0].ordered_qty).toBe(2);

      const emptyScope = await profitRepo.findOrderLinesForProfitTrend(ts, { storeIds: [] });
      expect(emptyScope).toEqual([]);

      const invalidScope = await profitRepo.findOrderLinesForProfitTrend(ts, { storeIds: 'st-a' });
      expect(invalidScope).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('P1-8: 409/425/retryable errors release idempotency reservation for retry; safeCleanup preserves original error; stores/transfers commit atomically in single batch', async () => {
    const db = createMigratedDb();
    try {
      // 1. 409 释放预留后同 Idempotency-Key 重试成功
      const fakeCtx = (key) => ({
        env: { DB: db, ALLOW_MISSING_IDEMPOTENCY_KEY: 'false' },
        req: { header: (name) => (name.toLowerCase() === 'idempotency-key' ? key : null) },
        get: () => ({ id: 'u-1' }),
        json: (body, status = 200) => ({ body, status }),
      });

      let attempt = 0;
      await expect(
        runIdempotentCommand(fakeCtx('idem-retry-409'), {
          commandType: 'test_retry_409',
          requestFingerprint: 'fp-409',
          execute: async () => {
            attempt += 1;
            throw new ConflictError('乐观锁冲突');
          },
        })
      ).rejects.toThrow(ConflictError);

      const retryRes = await runIdempotentCommand(fakeCtx('idem-retry-409'), {
        commandType: 'test_retry_409',
        requestFingerprint: 'fp-409',
        execute: async () => {
          attempt += 1;
          return { success: true, attempt };
        },
      });
      expect(retryRes.status).toBe(200);
      expect(retryRes.body).toEqual({ success: true, attempt: 2 });

      // 2. retryable: true 的 400 错误也释放预留允许重试
      await expect(
        runIdempotentCommand(fakeCtx('idem-retry-flag'), {
          commandType: 'test_retry_flag',
          requestFingerprint: 'fp-flag',
          execute: async () => {
            const err = new AppError('temporary lock', 423, 'LOCKED');
            err.retryable = true;
            throw err;
          },
        })
      ).rejects.toMatchObject({ statusCode: 423 });

      const retryFlagRes = await runIdempotentCommand(fakeCtx('idem-retry-flag'), {
        commandType: 'test_retry_flag',
        requestFingerprint: 'fp-flag',
        execute: async () => ({ success: true }),
      });
      expect(retryFlagRes.status).toBe(200);

      // 3. safeCleanupReservedCommand 在清理失败时不抛异常覆盖原始业务错误
      const cleanupOk = await safeCleanupReservedCommand(
        {
          commandIdempotencyRepo: {
            buildAbortInFlightCommandStatement: () => ({
              run: async () => {
                throw new Error('D1 transient cleanup failure');
              },
            }),
          },
          ownsReservation: true,
          commandId: 'cmd-1',
        },
        'test'
      );
      expect(cleanupOk).toBe(false);

      // 4. stores.js (mode='delta') 与 store-transfers.js 均在单次 db.batch 中同时落库业务写 + command_idempotency committed
      const ts = 1740000000000;
      await seedCatalog(db, { variantId: 'var-st', stock: 10 });
      await db.batch([
        db
          .prepare(
            `INSERT INTO stores (id, code, name, is_active, has_local_inventory, created_at, updated_at)
             VALUES ('store-1', 'S1', 'Store 1', 1, 1, ?, ?)`
          )
          .bind(ts, ts),
        db
          .prepare(
            `INSERT INTO stores (id, code, name, is_active, has_local_inventory, created_at, updated_at)
             VALUES ('store-2', 'S2', 'Store 2', 1, 1, ?, ?)`
          )
          .bind(ts, ts),
      ]);

      const app = new Hono();
      app.use('*', async (c, next) => {
        c.set('user', { id: 'admin-1', role: 'admin', permissions: ['admin:full'] });
        c.set('dataScope', { mode: 'global', storeIds: null });
        await next();
      });
      app.route('/api/manage/stores', storesRoute);
      app.route('/api/manage/store-transfers', storeTransfersRoute);

      const stmtSqlMap = new WeakMap();
      const origPrepare = db.prepare.bind(db);
      vi.spyOn(db, 'prepare').mockImplementation((sql) => {
        const stmt = origPrepare(sql);
        stmtSqlMap.set(stmt, sql);
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...args) => {
          const bound = origBind(...args);
          stmtSqlMap.set(bound, sql);
          return bound;
        };
        return stmt;
      });
      const batchSpy = vi.spyOn(db, 'batch');
      const adjRes = await app.request(
        'http://localhost/api/manage/stores/store-1/inventory',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'st-delta-1' },
          body: JSON.stringify({ variantId: 'var-st', mode: 'delta', quantity: 5 }),
        },
        { DB: db, ALLOW_MISSING_IDEMPOTENCY_KEY: 'false' }
      );
      expect(adjRes.status).toBe(200);
      const adjJson = await adjRes.json();
      expect(adjJson.data.onHand).toBe(5);
      // 验证同一次 db.batch 同时包含 store_inventory_balances 与 command_idempotency finalize
      const hasAtomicAdjustBatch = batchSpy.mock.calls.some(([stmts]) => {
        const sqls = stmts.map((s) => String(stmtSqlMap.get(s) || ''));
        return (
          sqls.some((s) => s.includes('store_inventory_balances')) &&
          sqls.some((s) => s.includes('UPDATE command_idempotency'))
        );
      });
      expect(hasAtomicAdjustBatch).toBe(true);

      batchSpy.mockClear();
      const trfRes = await app.request(
        'http://localhost/api/manage/store-transfers',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'trf-create-1' },
          body: JSON.stringify({
            fromStoreId: 'store-1',
            toStoreId: 'store-2',
            variantId: 'var-st',
            quantity: 2,
          }),
        },
        { DB: db, ALLOW_MISSING_IDEMPOTENCY_KEY: 'false' }
      );
      expect(trfRes.status).toBe(201);
      const hasAtomicTransferBatch = batchSpy.mock.calls.some(([stmts]) => {
        const sqls = stmts.map((s) => String(stmtSqlMap.get(s) || ''));
        return (
          sqls.some((s) => s.includes('INSERT INTO store_inventory_transfers')) &&
          sqls.some((s) => s.includes('UPDATE command_idempotency'))
        );
      });
      expect(hasAtomicTransferBatch).toBe(true);
    } finally {
      db.close();
    }
  });

  it('P1-9 & P1-10: 4D reconcile detects all 4 drift dimensions & publishes idempotent Outbox alert; reminders catches missing sales gap & dispatches without retention/GC', async () => {
    const db = createMigratedDb();
    try {
      const nowTs = Date.now();
      await seedCatalog(db, { variantId: 'var-d1', stock: 10 });
      await seedOrderWithLines(db, {
        orderId: 'ord-d1',
        status: 'confirmed',
        lines: [{ id: 'line-d1', variantId: 'var-d1', orderedQty: 5 }],
      });

      // 制造全部 4 维漂移：
      // 1) physicalLedger: on_hand=10 vs ledger=10 -> 改 on_hand=8 (漂移 -2)
      // 2) activeReservations: reserved=3 vs order_line_reservations=0
      // 3) variantStock: product_variants.stock_quantity=10 vs ib.on_hand=8
      // 4) hardAllocations: active allocated_qty=9 > on_hand=8
      await db.batch([
        db
          .prepare("UPDATE inventory_balances SET on_hand = 8, reserved = 3, available = 5 WHERE variant_id = 'var-d1'"),
        db
          .prepare(
            `INSERT INTO order_line_allocations (id, order_line_id, variant_id, allocated_qty, released_qty, status, allocated_at, created_at, updated_at)
             VALUES ('alloc-drift', 'line-d1', 'var-d1', 9, 0, 'active', ?, ?, ?)`
          )
          .bind(nowTs, nowTs, nowTs),
      ]);

      const report1 = await reconcileInventoryBalances(db, { nowTs });
      expect(report1.dimensions.physicalLedger.count).toBe(1);
      expect(report1.dimensions.activeReservations.count).toBe(1);
      expect(report1.dimensions.variantStock.count).toBe(1);
      expect(report1.dimensions.hardAllocations.count).toBe(1);
      expect(report1.totalDriftCount).toBe(4);
      expect(report1.alertPublished).toBe(true);

      // 同日同漂移二次运行幂等不重复发告警
      const report2 = await reconcileInventoryBalances(db, { nowTs });
      expect(report2.alertPublished).toBe(false);
      const alertRows = await db
        .prepare("SELECT id, event_type FROM domain_outbox WHERE event_type = 'admin_notification_created'")
        .all();
      expect(alertRows.results).toHaveLength(1);

      // P1-10a：dispatchOnly 绝不触发 Retention 或 R2 Blob GC
      const r2DeleteSpy = vi.fn();
      const pollRes = await runOutboxPoller({
        env: { DB: db, R2_BUCKET: { delete: r2DeleteSpy } },
        requestUrl: 'https://kk.example.com/api/cron/reminders',
        mode: 'cron',
        dispatchOnly: true,
        scope: 'reminders_dispatch',
        minRunIntervalMs: 0,
      });
      expect(pollRes.retention).toBeUndefined();
      expect(pollRes.blobGc).toBeUndefined();
      expect(r2DeleteSpy).not.toHaveBeenCalled();

      // P1-10b：临期订单仅有 admin 提醒、缺失 sales 提醒时，reminders 必须精准识别并补发 sales 提醒
      const tomorrowStr = getChinaDateStr(nowTs + 24 * 60 * 60 * 1000);
      await db
        .prepare(
          `INSERT INTO salespersons (id, name, store, password_hash, access_token, created_at, updated_at)
           VALUES ('sp-gap', 'Gap Sales', 'Main', 'hash', 'tok-gap', ?, ?)`
        )
        .bind(nowTs, nowTs)
        .run();
      await seedOrderWithLines(db, {
        orderId: 'ord-gap',
        status: 'confirmed',
        salespersonId: 'sp-gap',
        deadlineDate: tomorrowStr,
        createdAt: nowTs,
      });
      // 预置 admin 提醒已落库，但 sales 提醒缺失
      await db
        .prepare(
          `INSERT INTO domain_outbox (id, command_id, sequence_in_command, event_type, event_version, aggregate_type, aggregate_id, correlation_id, idempotency_key, payload_json, occurred_at, created_at)
           VALUES ('evt-admin-pre', 'cmd-pre', 1, 'order_deadline_reminder_due', 1, 'order', 'ord-gap', 'corr-pre', ?, '{}', ?, ?)`
        )
        .bind(`order_deadline_reminder_due:admin:ord-gap:${tomorrowStr}`, nowTs, nowTs)
        .run();

      const remRes = await remindersOnRequest({
        env: { DB: db, CRON_SECRET: 'cron-secret-test' },
        request: new Request('https://kk.example.com/api/cron/reminders', {
          method: 'POST',
          headers: { Authorization: 'Bearer cron-secret-test' },
        }),
      });
      expect(remRes.status).toBe(200);
      const salesReminder = await db
        .prepare('SELECT idempotency_key FROM domain_outbox WHERE idempotency_key = ?')
        .bind(`order_deadline_reminder_due:sales:sp-gap:ord-gap:${tomorrowStr}`)
        .first();
      expect(salesReminder).toBeTruthy();
    } finally {
      db.close();
    }
  });

  it('P2-1: StocktakeService marks hard-deleted missing variant as skipped_missing_variant and keeps item auditable via LEFT JOIN', async () => {
    const db = createMigratedDb();
    try {
      await seedCatalog(db, { variantId: 'var-keep', stock: 10 });
      await seedCatalog(db, { variantId: 'var-gone', sku: 'SKU-GONE', stock: 5 });

      let clock = 1740000100000;
      const stSvc = new StocktakeService(db, { now: () => clock });
      const created = await stSvc.create({ createdBy: 'admin-1', notes: 'missing variant test' });
      const detailBefore = await stSvc.findById(created.id);
      const keepItem = detailBefore.items.find((i) => i.variantId === 'var-keep');
      const goneItem = detailBefore.items.find((i) => i.variantId === 'var-gone');

      clock = 1740000101000;
      await stSvc.updateItems(created.id, [
        { itemId: keepItem.id, actualQty: 12 },
        { itemId: goneItem.id, actualQty: 4 },
      ]);

      // 模拟过账前变体 var-gone 被硬删（临时关 FK 保留 stocktake_items 引用以复现孤儿明细）
      db.sqlite.exec('PRAGMA foreign_keys = OFF');
      db.sqlite.prepare("DELETE FROM inventory_balances WHERE variant_id = 'var-gone'").run();
      db.sqlite.prepare("DELETE FROM product_variants WHERE id = 'var-gone'").run();
      db.sqlite.exec('PRAGMA foreign_keys = ON');

      clock = 1740000102000;
      const adjRes = await stSvc.adjustInventory(created.id, { adjustedBy: 'admin-1' });
      expect(adjRes.adjustedCount).toBe(2);
      expect(adjRes.skippedMissingCount).toBe(1);
      expect(adjRes.totalDelta).toBe(2);

      const detailAfter = await stSvc.findById(created.id);
      expect(detailAfter.status).toBe('adjusted');
      const keepAfter = detailAfter.items.find((i) => i.id === keepItem.id);
      const goneAfter = detailAfter.items.find((i) => i.id === goneItem.id);
      expect(keepAfter.resolutionStatus).toBe('adjusted');
      expect(goneAfter).toBeTruthy();
      expect(goneAfter.resolutionStatus).toBe('skipped_missing_variant');
      expect(goneAfter.difference).toBe(0);
      expect(goneAfter.adjustedAt).toBe(1740000102000);
    } finally {
      db.close();
    }
  });

  it('Verifier #33-1: DemandService.syncOrderTransition consumes payload.lineDeltas for multi-line same-variant orders without BadRequestError', async () => {
    const db = createMigratedDb();
    try {
      await seedCatalog(db, { variantId: 'var-ml', stock: 20 });
      await seedOrderWithLines(db, {
        orderId: 'ord-ml',
        status: 'confirmed',
        lines: [
          { id: 'line-ml-1', variantId: 'var-ml', orderedQty: 2 },
          { id: 'line-ml-2', variantId: 'var-ml', orderedQty: 3 },
        ],
      });

      const demandService = new DemandService(db);
      // 1) 新建/确认多行同变体订单进入活跃预留（此前会因单行 resolveOrderLineId 抛 400）
      await syncOrderDemandTransitionsByLines(demandService, {
        orderId: 'ord-ml',
        previousStatus: 'pending',
        nextStatus: 'confirmed',
        previousLines: [],
        nextLines: [
          { id: 'line-ml-1', variant_id: 'var-ml', ordered_qty: 2, shipped_qty: 0, cancelled_qty: 0 },
          { id: 'line-ml-2', variant_id: 'var-ml', ordered_qty: 3, shipped_qty: 0, cancelled_qty: 0 },
        ],
      });

      const balAfterConfirm = await db
        .prepare("SELECT on_hand, reserved, available FROM inventory_balances WHERE variant_id = 'var-ml'")
        .first();
      expect(balAfterConfirm).toEqual({ on_hand: 20, reserved: 5, available: 15 });

      const { results: lineResAfterConfirm } = await db
        .prepare("SELECT order_line_id, held_qty FROM order_line_reservations WHERE order_id = 'ord-ml' ORDER BY order_line_id ASC")
        .all();
      expect(lineResAfterConfirm).toEqual([
        { order_line_id: 'line-ml-1', held_qty: 2 },
        { order_line_id: 'line-ml-2', held_qty: 3 },
      ]);

      const { results: confirmEvents } = await db
        .prepare(
          "SELECT order_line_id, event_type, quantity_delta FROM inventory_events WHERE source_id = 'ord-ml' ORDER BY order_line_id ASC"
        )
        .all();
      expect(confirmEvents).toEqual([
        { order_line_id: 'line-ml-1', event_type: 'reservation_hold', quantity_delta: 2 },
        { order_line_id: 'line-ml-2', event_type: 'reservation_hold', quantity_delta: 3 },
      ]);

      // 2) 同变体两行之间零净额重分配（line-ml-1: 2->4 [+2], line-ml-2: 3->1 [-2]，总变体差额=0）
      await syncOrderDemandTransitionsByLines(demandService, {
        orderId: 'ord-ml',
        previousStatus: 'confirmed',
        nextStatus: 'confirmed',
        previousLines: [
          { id: 'line-ml-1', variant_id: 'var-ml', ordered_qty: 2, shipped_qty: 0, cancelled_qty: 0 },
          { id: 'line-ml-2', variant_id: 'var-ml', ordered_qty: 3, shipped_qty: 0, cancelled_qty: 0 },
        ],
        nextLines: [
          { id: 'line-ml-1', variant_id: 'var-ml', ordered_qty: 4, shipped_qty: 0, cancelled_qty: 0 },
          { id: 'line-ml-2', variant_id: 'var-ml', ordered_qty: 1, shipped_qty: 0, cancelled_qty: 0 },
        ],
      });

      const { results: lineResAfterSwap } = await db
        .prepare("SELECT order_line_id, held_qty FROM order_line_reservations WHERE order_id = 'ord-ml' ORDER BY order_line_id ASC")
        .all();
      expect(lineResAfterSwap).toEqual([
        { order_line_id: 'line-ml-1', held_qty: 4 },
        { order_line_id: 'line-ml-2', held_qty: 1 },
      ]);
      const balAfterSwap = await db
        .prepare("SELECT on_hand, reserved, available FROM inventory_balances WHERE variant_id = 'var-ml'")
        .first();
      expect(balAfterSwap).toEqual({ on_hand: 20, reserved: 5, available: 15 });

      // 3) 多行同变体回退 pending 释放全部行级预留，事件投影 100% 对齐无异常
      await syncOrderDemandTransitionsByLines(demandService, {
        orderId: 'ord-ml',
        previousStatus: 'confirmed',
        nextStatus: 'pending',
        previousLines: [
          { id: 'line-ml-1', variant_id: 'var-ml', ordered_qty: 4, shipped_qty: 0, cancelled_qty: 0 },
          { id: 'line-ml-2', variant_id: 'var-ml', ordered_qty: 1, shipped_qty: 0, cancelled_qty: 0 },
        ],
        nextLines: [
          { id: 'line-ml-1', variant_id: 'var-ml', ordered_qty: 4, shipped_qty: 0, cancelled_qty: 0 },
          { id: 'line-ml-2', variant_id: 'var-ml', ordered_qty: 1, shipped_qty: 0, cancelled_qty: 0 },
        ],
      });

      const { results: lineResAfterRelease } = await db
        .prepare("SELECT order_line_id, held_qty FROM order_line_reservations WHERE order_id = 'ord-ml' ORDER BY order_line_id ASC")
        .all();
      expect(lineResAfterRelease).toEqual([
        { order_line_id: 'line-ml-1', held_qty: 0 },
        { order_line_id: 'line-ml-2', held_qty: 0 },
      ]);
      const balAfterRelease = await db
        .prepare("SELECT on_hand, reserved, available FROM inventory_balances WHERE variant_id = 'var-ml'")
        .first();
      expect(balAfterRelease).toEqual({ on_hand: 20, reserved: 0, available: 20 });

      const { results: allEvents } = await db
        .prepare("SELECT * FROM inventory_events WHERE variant_id = 'var-ml' ORDER BY rowid ASC")
        .all();
      expect(projectInventoryBalances(allEvents)).toEqual({
        on_hand: 20,
        reserved: 0,
        available: 20,
      });
      expect(projectOrderLineReservations(allEvents)).toEqual({
        byLine: { 'line-ml-1': 0, 'line-ml-2': 0 },
        totalReserved: 0,
      });
      expect(detectReservationLedgerAnomalies(allEvents)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('Verifier #33-2: StocktakeService merges single-chunk finalize+Outbox into ONE atomic batch and forces per-chunk Outbox when >100 statements', async () => {
    // Case A: 小规模盘点（2 变体 <= 100 语句）单批原子提交 + 并发失败 0 脏写
    const dbSmall = createMigratedDb();
    try {
      await seedCatalog(dbSmall, { variantId: 'var-st-1', sku: 'SKU-ST-1', stock: 10 });
      await seedCatalog(dbSmall, { variantId: 'var-st-2', sku: 'SKU-ST-2', stock: 8 });

      let clock = 1740000200000;
      const stSvc = new StocktakeService(dbSmall, { now: () => clock });
      const created = await stSvc.create({ createdBy: 'admin-1', notes: 'single batch atomic' });
      const detail = await stSvc.findById(created.id);
      await stSvc.updateItems(
        created.id,
        detail.items.map((item) => ({ itemId: item.id, actualQty: item.systemQty + 2 }))
      );

      // 先测试单批原子失败：在执行主批前并发篡改盘点单状态为 cancelled，验证 0 库存落盘、0 Outbox、租约释放
      const origBatchFail = dbSmall.batch.bind(dbSmall);
      let tampered = false;
      const failSpy = vi.spyOn(dbSmall, 'batch').mockImplementation(async (stmts) => {
        if (!tampered) {
          tampered = true;
          await dbSmall
            .prepare("UPDATE stocktakes SET status = 'cancelled' WHERE id = ?")
            .bind(created.id)
            .run();
        }
        return origBatchFail(stmts);
      });

      clock = 1740000201000;
      await expect(stSvc.adjustInventory(created.id, { adjustedBy: 'admin-1' })).rejects.toThrow(
        ConflictError
      );
      failSpy.mockRestore();

      const bal1AfterFail = await dbSmall
        .prepare("SELECT on_hand FROM inventory_balances WHERE variant_id = 'var-st-1'")
        .first();
      const bal2AfterFail = await dbSmall
        .prepare("SELECT on_hand FROM inventory_balances WHERE variant_id = 'var-st-2'")
        .first();
      expect(bal1AfterFail.on_hand).toBe(10);
      expect(bal2AfterFail.on_hand).toBe(8);
      const outboxAfterFail = await dbSmall
        .prepare("SELECT COUNT(*) AS cnt FROM domain_outbox WHERE event_type = 'stocktake_adjusted'")
        .first();
      expect(outboxAfterFail.cnt).toBe(0);

      // 恢复为 counting 并执行正常单批原子提交，断言仅调用 1 次主写入 db.batch（不含后续投影刷新）
      await dbSmall
        .prepare("UPDATE stocktakes SET status = 'counting', adjusting_at = NULL WHERE id = ?")
        .bind(created.id)
        .run();
      const stmtSqlMap = new WeakMap();
      const origPrepareOk = dbSmall.prepare.bind(dbSmall);
      const prepSpy = vi.spyOn(dbSmall, 'prepare').mockImplementation((sql) => {
        const stmt = origPrepareOk(sql);
        stmtSqlMap.set(stmt, sql);
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...args) => {
          const bound = origBind(...args);
          stmtSqlMap.set(bound, sql);
          return bound;
        };
        return stmt;
      });
      const batchSqlGroups = [];
      const origBatchOk = dbSmall.batch.bind(dbSmall);
      const okSpy = vi.spyOn(dbSmall, 'batch').mockImplementation(async (stmts) => {
        batchSqlGroups.push(stmts.map((s) => String(stmtSqlMap.get(s) || '')));
        return origBatchOk(stmts);
      });

      clock = 1740000202000;
      const res = await stSvc.adjustInventory(created.id, { adjustedBy: 'admin-1' });
      okSpy.mockRestore();
      prepSpy.mockRestore();

      expect(res.adjustedCount).toBe(2);
      expect(res.totalDelta).toBe(4);
      // 唯一一次主写批同时包含项级调整、终态推进与 stocktake_adjusted Outbox（第 2 批仅为主批后的投影刷新）
      const mainWriteBatches = batchSqlGroups.filter(
        (sqls) =>
          sqls.some((s) => s.includes('UPDATE stocktake_items')) ||
          sqls.some((s) => s.includes("SET status = 'adjusted'")) ||
          sqls.some((s) => s.includes('INSERT INTO domain_outbox'))
      );
      expect(mainWriteBatches).toHaveLength(1);
      expect(mainWriteBatches[0].some((s) => s.includes('UPDATE stocktake_items'))).toBe(true);
      expect(mainWriteBatches[0].some((s) => s.includes("SET status = 'adjusted'"))).toBe(true);
      expect(mainWriteBatches[0].some((s) => s.includes('INSERT INTO domain_outbox'))).toBe(true);
      const outboxAfterOk = await dbSmall
        .prepare("SELECT payload_json FROM domain_outbox WHERE event_type = 'stocktake_adjusted'")
        .all();
      expect(outboxAfterOk.results).toHaveLength(1);
      expect(JSON.parse(outboxAfterOk.results[0].payload_json).partial).toBe(false);
    } finally {
      dbSmall.close();
    }

    // Case B: 超大盘点（15 变体 > 100 语句触发分块）每块强制携带事务性 Outbox，即使末尾 finalize 409 也零缓存失效盲区
    const dbLarge = createMigratedDb();
    try {
      const variantCount = 15;
      for (let i = 1; i <= variantCount; i += 1) {
        await seedCatalog(dbLarge, {
          productId: 'prod-st-lg',
          variantId: `var-lg-${i}`,
          sku: `SKU-LG-${i}`,
          stock: 10,
        });
      }

      let clock = 1740000300000;
      const stSvc = new StocktakeService(dbLarge, { now: () => clock });
      const created = await stSvc.create({ createdBy: 'admin-1', notes: 'multi chunk outbox' });
      const detail = await stSvc.findById(created.id);
      await stSvc.updateItems(
        created.id,
        detail.items.map((item) => ({ itemId: item.id, actualQty: item.systemQty + 1 }))
      );

      // 在所有分块完成后、执行最终 finalizeStatements 前并发篡改状态触发 409
      const origFinalize = stSvc.repo.buildFinalizeAdjustedStatement.bind(stSvc.repo);
      const finalizeSpy = vi
        .spyOn(stSvc.repo, 'buildFinalizeAdjustedStatement')
        .mockImplementationOnce((args) => {
          dbLarge.sqlite
            .prepare("UPDATE stocktakes SET status = 'cancelled' WHERE id = ?")
            .run(created.id);
          return origFinalize(args);
        });

      clock = 1740000301000;
      await expect(stSvc.adjustInventory(created.id, { adjustedBy: 'admin-1' })).rejects.toThrow(
        ConflictError
      );
      finalizeSpy.mockRestore();

      // 验证：即使 finalize 409，前面已提交的所有分块均已原子落盘 partial stocktake_adjusted Outbox，覆盖全部 15 个变体
      const { results: outboxRows } = await dbLarge
        .prepare("SELECT payload_json FROM domain_outbox WHERE event_type = 'stocktake_adjusted'")
        .all();
      expect(outboxRows.length).toBeGreaterThanOrEqual(2);
      const coveredVariants = new Set();
      for (const row of outboxRows) {
        const payload = JSON.parse(row.payload_json);
        expect(payload.partial).toBe(true);
        for (const vid of payload.variantIds || []) {
          coveredVariants.add(vid);
        }
      }
      expect(coveredVariants.size).toBe(variantCount);

      // 验证租约已释放
      const stRow = await dbLarge
        .prepare('SELECT adjusting_at FROM stocktakes WHERE id = ?')
        .bind(created.id)
        .first();
      expect(stRow.adjusting_at).toBeNull();
    } finally {
      dbLarge.close();
    }
  });

  it('Verifier #33-3: PurchaseOrderRepository.createWithItemsAtomic >98 fallback enforces requireConfirmedPreOrder and atomically cleans draft PO+items on failure', async () => {
    const db = createMigratedDb();
    try {
      await seedCatalog(db, { productId: 'prod-po-lg', variantId: 'var-po-lg', sku: 'SKU-PO-LG', stock: 0 });
      const totalItems = 105;
      const items = [];
      const orderIds = [];

      for (let i = 1; i <= totalItems; i += 1) {
        const orderId = `ord-lg-${i}`;
        const lineId = `line-lg-${i}`;
        orderIds.push(orderId);
        await seedOrderWithLines(db, {
          orderId,
          orderNo: `ORD-LG-${String(i).padStart(3, '0')}`,
          status: 'confirmed',
          lines: [{ id: lineId, productId: 'prod-po-lg', variantId: 'var-po-lg', orderedQty: 1 }],
        });
        items.push({
          product_id: 'prod-po-lg',
          variant_id: 'var-po-lg',
          pre_order_id: orderId,
          order_line_id: lineId,
          quantity: 1,
          unit_cost: 10,
        });
      }

      const poRepo = new PurchaseOrderRepository(db);

      // 场景 A：第 2 块（第 102 条）对应的预订单在落库前已被并发作废 -> addItems 透传 requireConfirmedPreOrder 拦截 + 原子删草稿头与第 1 块明细
      await db.prepare("UPDATE orders SET status = 'void' WHERE id = 'ord-lg-102'").run();
      await expect(
        poRepo.createWithItemsAtomic({ remark: 'big po fail chunk2' }, items, {
          requiredConfirmedOrderIds: orderIds,
        })
      ).rejects.toThrow(ConflictError);

      expect((await db.prepare('SELECT COUNT(*) AS cnt FROM purchase_orders').first()).cnt).toBe(0);
      expect(
        (await db.prepare('SELECT COUNT(*) AS cnt FROM purchase_order_items').first()).cnt
      ).toBe(0);

      // 场景 B：全部 105 条通过 addItems 后、最终确认态断言前某关联订单被并发作废 -> deleteDraftWithItems 原子清理 105 条明细 + 草稿头
      await db.prepare("UPDATE orders SET status = 'confirmed' WHERE id = 'ord-lg-102'").run();
      const origAddItems = poRepo.addItems.bind(poRepo);
      const spyAddItems = vi.spyOn(poRepo, 'addItems').mockImplementationOnce(async (...args) => {
        const res = await origAddItems(...args);
        await db.prepare("UPDATE orders SET status = 'void' WHERE id = 'ord-lg-1'").run();
        return res;
      });

      await expect(
        poRepo.createWithItemsAtomic({ remark: 'big po fail final assert' }, items, {
          requiredConfirmedOrderIds: orderIds,
        })
      ).rejects.toThrow(ConflictError);
      spyAddItems.mockRestore();

      expect((await db.prepare('SELECT COUNT(*) AS cnt FROM purchase_orders').first()).cnt).toBe(0);
      expect(
        (await db.prepare('SELECT COUNT(*) AS cnt FROM purchase_order_items').first()).cnt
      ).toBe(0);
    } finally {
      db.close();
    }
  });
});
