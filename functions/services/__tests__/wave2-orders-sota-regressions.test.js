import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { errorHandler } from '../../lib/hono/middleware/errorHandler.js';
import { OrderLineFulfillmentService } from '../OrderLineFulfillmentService/index.js';
import { OrderStateTransitionService } from '../OrderStateTransitionService.js';
import { OrderCommandService } from '../OrderCommandService.js';
import { OrderCreationService } from '../OrderCreationService.js';
import { OrderDeliveryService } from '../OrderDeliveryService.js';
import { SalesOrderApplicationService } from '../SalesOrderApplicationService.js';
import { ProfitService } from '../ProfitService.js';
import { LogisticsService } from '../LogisticsService.js';
import { isProductInNonSellableCategory } from '../SalesCatalogPolicy.js';
import { OrderRepository } from '../../repositories/OrderRepository.js';
import { PaymentRepository } from '../../repositories/PaymentRepository.js';
import { OrderStatsRepository } from '../../repositories/OrderStatsRepository.js';
import { executeAtomicBatch } from '../../lib/db/batch.js';
import { ConflictError, ForbiddenError } from '../../lib/hono/errors.js';
import { toSalesFileDto } from '../../lib/hono/routes/sales/spaces.js';
import paymentsApp from '../../lib/hono/routes/manage/orders/payments.js';
import linesApp from '../../lib/hono/routes/manage/orders/lines.js';
import detailMutationsApp from '../../lib/hono/routes/manage/orders/detail/mutations.js';

const INIT_SQL = fs.readFileSync(
  path.resolve(process.cwd(), 'scripts/init-database.sql'),
  'utf8'
);
const MIGRATION_0129_SQL = fs.readFileSync(
  path.resolve(process.cwd(), 'migrations/0129_domain_invariants_and_ledgers.sql'),
  'utf8'
);

/**
 * 真实 `node:sqlite` D1 事务适配器：
 * `batch(statements)` 在 `BEGIN ... COMMIT / ROLLBACK` 中执行，完整还原 Cloudflare D1 单批原子语义。
 */
function createRealD1() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = OFF;');
  sqlite.exec(INIT_SQL);
  sqlite.exec(MIGRATION_0129_SQL);

  const db = {
    sqlite,
    prepare(sql) {
      const makeBound = (params = []) => ({
        sql,
        params,
        bind: (...nextParams) => makeBound(nextParams),
        first: async () => {
          const stmt = sqlite.prepare(sql);
          return stmt.get(...params) ?? null;
        },
        all: async () => {
          const stmt = sqlite.prepare(sql);
          return { results: stmt.all(...params) };
        },
        run: async () => {
          const stmt = sqlite.prepare(sql);
          const info = stmt.run(...params);
          return { success: true, meta: { changes: Number(info.changes || 0) } };
        },
      });
      return makeBound();
    },
    async batch(statements = []) {
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        const results = [];
        for (const bound of statements) {
          const stmt = sqlite.prepare(bound.sql);
          const trimmed = String(bound.sql || '').trim().toUpperCase();
          if (trimmed.startsWith('SELECT') || trimmed.startsWith('WITH')) {
            const rows = stmt.all(...(bound.params || []));
            results.push({ success: true, results: rows, meta: { changes: 0 } });
          } else {
            const info = stmt.run(...(bound.params || []));
            results.push({
              success: true,
              results: [],
              meta: { changes: Number(info.changes || 0) },
            });
          }
        }
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };

  return db;
}

function seedCoreFixtures(db) {
  const nowTs = Date.now();
  db.sqlite
    .prepare(
      `INSERT INTO stores (id, code, name, is_active, created_at, updated_at)
       VALUES (?, ?, ?, 1, ?, ?)`
    )
    .run('store-a', 'ST-A', '上海静安店', nowTs, nowTs);
  db.sqlite
    .prepare(
      `INSERT INTO stores (id, code, name, is_active, created_at, updated_at)
       VALUES (?, ?, ?, 1, ?, ?)`
    )
    .run('store-b', 'ST-B', '北京三里屯店', nowTs, nowTs);

  db.sqlite
    .prepare(
      `INSERT INTO salespersons (id, name, store, store_id, access_token, password_hash, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'dummy-hash', 1, ?, ?)`
    )
    .run('sp-1', '王销售', '上海静安店', 'store-a', 'tok-sp-1', nowTs, nowTs);

  db.sqlite
    .prepare(
      `INSERT INTO products (id, name, brand, category, spu, product_code, currency, images, specifications, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'P-PROD1', 'CNY', '[]', '{}', ?, ?)`
    )
    .run('prod-1', '羊绒大衣', 'Loro', '外套', 'SPU-1', nowTs, nowTs);

  db.sqlite
    .prepare(
      `INSERT INTO product_variants (id, product_id, sku, price, cost_price, stock_quantity, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`
    )
    .run('var-1', 'prod-1', 'SKU-1', 1000, 400, 10, nowTs, nowTs);

  db.sqlite
    .prepare(
      `INSERT INTO product_projection (product_id, active_variant_count, min_price, min_cost_price, total_stock, total_available, updated_at)
       VALUES (?, 1, 1000, 400, 10, 10, ?)`
    )
    .run('prod-1', nowTs);

  db.sqlite
    .prepare(
      `INSERT INTO inventory_balances (variant_id, on_hand, reserved, updated_at)
       VALUES (?, 10, 0, ?)`
    )
    .run('var-1', nowTs);
}

describe('Wave 2 Orders SOTA Real-SQLite Regressions (ORD-01 ~ ORD-10)', () => {
  let db;

  beforeEach(() => {
    db = createRealD1();
    seedCoreFixtures(db);
  });

  // ── ORD-01: 统一预留与履约扣减闭环 ────────────────────────────────
  it('[ORD-01] breaks confirmed in-stock available=0 deadlock, prevents double-counting, blocks pending fulfillment, and restores both on_hand & reserved on unship', async () => {
    const orderRepo = new OrderRepository(db);
    const transitionSvc = new OrderStateTransitionService(db);
    const fulfillmentSvc = new OrderLineFulfillmentService(db);

    const created = await orderRepo.create({
      id: 'ord-1',
      orderNo: 'SO-ORD01',
      salespersonId: 'sp-1',
      storeId: 'store-a',
      data: { name: '羊绒大衣', sku: 'SKU-1' },
      quantity: 10,
      status: 'pending',
      productId: 'prod-1',
      variantId: 'var-1',
      lines: [{ name: '羊绒大衣', sku: 'SKU-1', productId: 'prod-1', variantId: 'var-1', quantity: 10 }],
    });

    const lineRow = db.sqlite
      .prepare('SELECT id FROM order_lines WHERE order_id = ?')
      .get(created.id);

    // pending 态禁止 reserveLine / shipLine
    await expect(
      fulfillmentSvc.reserveLine(created.id, lineRow.id, {
        quantity: 4,
        actor: { id: 'admin-1', name: 'Admin' },
      })
    ).rejects.toThrow(/pending|confirmed|确认|不允许/i);

    await expect(
      fulfillmentSvc.shipLine(created.id, lineRow.id, {
        quantity: 4,
        actor: { id: 'admin-1', name: 'Admin' },
      })
    ).rejects.toThrow(/pending|confirmed|确认|不允许/i);

    // pending -> confirmed：reserved=10, available=0（全部现货被本单需求占满）
    const pendingOrder = await orderRepo.findById(created.id);
    await transitionSvc.transitionOrderStatus({
      order: pendingOrder,
      targetStatus: 'confirmed',
      actor: { id: 'admin-1', name: 'Admin' },
    });
    const balAfterConfirm = db.sqlite
      .prepare('SELECT on_hand, reserved, available FROM inventory_balances WHERE variant_id = ?')
      .get('var-1');
    expect(balAfterConfirm).toEqual({ on_hand: 10, reserved: 10, available: 0 });

    // ORD-01 核心闭环：即使 available=0，reserveLine(4) 也不再死锁！
    await fulfillmentSvc.reserveLine(created.id, lineRow.id, {
      quantity: 4,
      actor: { id: 'admin-1', name: 'Admin' },
    });

    // 发货 4 件：on_hand=6, reserved=6, available=0（不双扣！）
    await fulfillmentSvc.shipLine(created.id, lineRow.id, {
      quantity: 4,
      actor: { id: 'admin-1', name: 'Admin' },
    });
    const balAfterShip4 = db.sqlite
      .prepare('SELECT on_hand, reserved, available FROM inventory_balances WHERE variant_id = ?')
      .get('var-1');
    expect(balAfterShip4).toEqual({ on_hand: 6, reserved: 6, available: 0 });

    // 撤销 1 件发货（活跃订单 shipping）：同时恢复 on_hand (+1 -> 7) 与 reserved (+1 -> 7)
    await fulfillmentSvc.unshipLine(created.id, lineRow.id, {
      quantity: 1,
      actor: { id: 'admin-1', name: 'Admin' },
    });
    const balAfterUnship1 = db.sqlite
      .prepare('SELECT on_hand, reserved, available FROM inventory_balances WHERE variant_id = ?')
      .get('var-1');
    expect(balAfterUnship1).toEqual({ on_hand: 7, reserved: 7, available: 0 });

    // 补发剩余 7 件 -> 全部发完，on_hand=0, reserved=0, available=0；流转至 fulfilled 后释放残留分配
    await fulfillmentSvc.shipLine(created.id, lineRow.id, {
      quantity: 7,
      actor: { id: 'admin-1', name: 'Admin' },
    });
    const balFinal = db.sqlite
      .prepare('SELECT on_hand, reserved, available FROM inventory_balances WHERE variant_id = ?')
      .get('var-1');
    expect(balFinal).toEqual({ on_hand: 0, reserved: 0, available: 0 });

    // 流转至 fulfilled（confirmed -> fulfilled，符合状态机）
    await transitionSvc.transitionOrderStatus({
      order: await orderRepo.findById(created.id),
      targetStatus: 'fulfilled',
      actor: { id: 'admin-1', name: 'Admin' },
    });
    const orderFinal = db.sqlite.prepare('SELECT status FROM orders WHERE id = ?').get(created.id);
    expect(orderFinal.status).toBe('fulfilled');

    const activeAllocs = db.sqlite
      .prepare("SELECT COUNT(*) AS cnt FROM order_line_allocations WHERE order_line_id = ? AND status = 'active'")
      .get(lineRow.id);
    expect(activeAllocs.cnt).toBe(0);
  });

  // ── ORD-02: 并发状态机 CAS 与单净差额调量 ─────────────────────────
  it('[ORD-02] guards concurrent confirm/void via expectedCurrentStatus CAS without harming peer orders, and adjusts active quantity with single net delta', async () => {
    const orderRepo = new OrderRepository(db);
    const transitionSvc = new OrderStateTransitionService(db);
    const cmdSvc = new OrderCommandService(db);

    await orderRepo.create({
      id: 'ord-a',
      orderNo: 'SO-A',
      salespersonId: 'sp-1',
      storeId: 'store-a',
      data: { name: '羊绒大衣' },
      quantity: 5,
      status: 'pending',
      productId: 'prod-1',
      variantId: 'var-1',
      lines: [{ name: '羊绒大衣', productId: 'prod-1', variantId: 'var-1', quantity: 5 }],
    });
    await orderRepo.create({
      id: 'ord-b',
      orderNo: 'SO-B',
      salespersonId: 'sp-1',
      storeId: 'store-a',
      data: { name: '羊绒大衣' },
      quantity: 3,
      status: 'pending',
      productId: 'prod-1',
      variantId: 'var-1',
      lines: [{ name: '羊绒大衣', productId: 'prod-1', variantId: 'var-1', quantity: 3 }],
    });

    // 模拟并发读取到同一 pending 快照并同时确认
    const staleSnapshotA = await orderRepo.findById('ord-a');
    const res1 = await transitionSvc.transitionOrderStatus({
      order: staleSnapshotA,
      targetStatus: 'confirmed',
      expectedCurrentStatus: 'pending',
      actor: { id: 'admin-1', name: 'Admin' },
    });
    expect(res1.transitioned).toBe(true);

    // 第二个并发请求拿着过期快照 pending -> confirmed 必须 409，绝不双扣预留
    await expect(
      transitionSvc.transitionOrderStatus({
        order: staleSnapshotA,
        targetStatus: 'confirmed',
        expectedCurrentStatus: 'pending',
        actor: { id: 'admin-2', name: 'Admin2' },
      })
    ).rejects.toThrow(ConflictError);

    expect(
      db.sqlite.prepare('SELECT reserved FROM inventory_balances WHERE variant_id = ?').get('var-1').reserved
    ).toBe(5);

    // 确认订单 B -> 共 reserved = 8
    const orderB = await orderRepo.findById('ord-b');
    await transitionSvc.transitionOrderStatus({
      order: orderB,
      targetStatus: 'confirmed',
      actor: { id: 'admin-1', name: 'Admin' },
    });
    expect(
      db.sqlite.prepare('SELECT reserved FROM inventory_balances WHERE variant_id = ?').get('var-1').reserved
    ).toBe(8);

    // 活跃订单 A 数量 5 -> 7：单条净差额 +2，不伪造 confirmed->void
    const confirmedA = await orderRepo.findById('ord-a');
    const preparedEdit = await cmdSvc.prepareManagedOrderUpdateBatch({
      order: confirmedA,
      finalUpdates: { quantity: 7 },
      allowedFields: ['quantity'],
      actor: { type: 'admin', id: 'admin-1', name: 'Admin' },
      reason: '客户加单 2 件',
      salespersonId: 'sp-1',
      extraStatementSlots: 0,
    });
    await executeAtomicBatch(db, preparedEdit.statements);
    expect(
      db.sqlite.prepare('SELECT reserved FROM inventory_balances WHERE variant_id = ?').get('var-1').reserved
    ).toBe(10);

    const adjustEvents = db.sqlite
      .prepare("SELECT event_type, quantity_delta, metadata FROM inventory_events WHERE source_id = 'ord-a' ORDER BY created_at ASC")
      .all();
    expect(adjustEvents.some((e) => e.event_type === 'reservation_hold' && e.quantity_delta === 2)).toBe(true);
    expect(adjustEvents.some((e) => String(e.metadata || '').includes('"toStatus":"void"'))).toBe(false);

    // 并发作废订单 A：仅第 1 次扣 7 留订单 B 的 3，第 2 次 409
    const confirmedA7 = await orderRepo.findById('ord-a');
    await transitionSvc.transitionOrderStatus({
      order: confirmedA7,
      targetStatus: 'void',
      expectedCurrentStatus: 'confirmed',
      actor: { id: 'admin-1', name: 'Admin' },
    });
    await expect(
      transitionSvc.transitionOrderStatus({
        order: confirmedA7,
        targetStatus: 'void',
        expectedCurrentStatus: 'confirmed',
        actor: { id: 'admin-2', name: 'Admin2' },
      })
    ).rejects.toThrow(ConflictError);

    expect(
      db.sqlite.prepare('SELECT reserved FROM inventory_balances WHERE variant_id = ?').get('var-1').reserved
    ).toBe(3);
  });

  // ── ORD-03: 单行大数量订单编辑省略 quantity 不静默归 1 ─────────────
  it('[ORD-03] preserves quantity=50 on single-line order when PATCH omits quantity', async () => {
    const orderRepo = new OrderRepository(db);
    const cmdSvc = new OrderCommandService(db);
    const paymentRepo = new PaymentRepository(db);

    await orderRepo.create({
      id: 'ord-50',
      orderNo: 'SO-50',
      salespersonId: 'sp-1',
      storeId: 'store-a',
      data: { name: '手工定制款', unitPrice: 100 },
      quantity: 50,
      status: 'pending',
      lines: [{ name: '手工定制款', quantity: 50, unitPrice: 100 }],
    });

    const before = await orderRepo.findById('ord-50');
    const prepared = await cmdSvc.prepareManagedOrderUpdateBatch({
      order: before,
      finalUpdates: { status: 'confirmed', remark: '加急出货' },
      allowedFields: ['status', 'remark', 'quantity'],
      actor: { type: 'admin', id: 'admin-1', name: 'Admin' },
      reason: '确认并加备注',
      salespersonId: 'sp-1',
      extraStatementSlots: 0,
    });
    await executeAtomicBatch(db, prepared.statements);

    const afterOrder = db.sqlite.prepare('SELECT quantity, status FROM orders WHERE id = ?').get('ord-50');
    const afterLine = db.sqlite.prepare('SELECT ordered_qty, unit_price FROM order_lines WHERE order_id = ?').get('ord-50');
    expect(afterOrder).toEqual({ quantity: 50, status: 'confirmed' });
    expect(afterLine).toEqual({ ordered_qty: 50, unit_price: 100 });
    expect(await paymentRepo.getOrderAmount('ord-50')).toBe(5000);
  });

  // ── ORD-04: 聚合不变量（进度行重塑拦截 + 金额覆款断言 + 3 行作废 + 销售多行保护 & 重开） ──
  it('[ORD-04] blocks line rewrite with PO/shipment progress, blocks reducing order total below paid, cancels all 3 lines on void, and protects sales multi-line edit & atomic reopen', async () => {
    const orderRepo = new OrderRepository(db);
    const cmdSvc = new OrderCommandService(db);
    const transitionSvc = new OrderStateTransitionService(db);
    const paymentRepo = new PaymentRepository(db);
    const salesAppSvc = new SalesOrderApplicationService(db);

    // 1. 3 行单作废：3 行全部取消，应收归 0
    await orderRepo.create({
      id: 'ord-3lines',
      orderNo: 'SO-3L',
      salespersonId: 'sp-1',
      storeId: 'store-a',
      data: { name: '三行订单' },
      quantity: 6,
      status: 'pending',
      lines: [
        { name: '行1', quantity: 1, unitPrice: 100 },
        { name: '行2', quantity: 2, unitPrice: 200 },
        { name: '行3', quantity: 3, unitPrice: 300 },
      ],
    });

    // 销售端禁止用单行字段改多行单数量
    const multiOrder = await orderRepo.findByIdAndSalesperson('ord-3lines', 'sp-1');
    await expect(
      salesAppSvc.updateSalesOrder({
        order: multiOrder,
        salesperson: { id: 'sp-1', name: '王销售' },
        body: { updates: { quantity: 1 }, reason: '尝试单行覆盖多行' },
      })
    ).rejects.toThrow(/多商品订单/);

    // 作废 3 行单 -> 全部 3 行 cancelled_qty = ordered_qty，display_status = 'cancelled'，净额 = 0
    await transitionSvc.transitionOrderStatus({
      order: await orderRepo.findById('ord-3lines'),
      targetStatus: 'void',
      actor: { id: 'admin-1', name: 'Admin' },
    });
    const voidLines = db.sqlite
      .prepare('SELECT ordered_qty, cancelled_qty, display_status FROM order_lines WHERE order_id = ?')
      .all('ord-3lines');
    expect(voidLines).toHaveLength(3);
    for (const row of voidLines) {
      expect(row.cancelled_qty).toBe(row.ordered_qty);
      expect(row.display_status).toBe('cancelled');
    }
    expect(await paymentRepo.getOrderAmount('ord-3lines')).toBe(0);

    // 2. 销售端对已作废单行单编辑时单批原子重开为 pending 且清零 cancelled_qty
    await orderRepo.create({
      id: 'ord-reopen',
      orderNo: 'SO-REOPEN',
      salespersonId: 'sp-1',
      storeId: 'store-a',
      data: { name: '可重开手工单' },
      quantity: 2,
      status: 'pending',
      lines: [{ name: '可重开手工单', quantity: 2, unitPrice: 500 }],
    });
    await transitionSvc.transitionOrderStatus({
      order: await orderRepo.findById('ord-reopen'),
      targetStatus: 'void',
      actor: { id: 'admin-1', name: 'Admin' },
    });
    await salesAppSvc.updateSalesOrder({
      order: await orderRepo.findByIdAndSalesperson('ord-reopen', 'sp-1'),
      salesperson: { id: 'sp-1', name: '王销售' },
      body: { updates: { remark: '重新提交' }, reason: '客户决定继续采购' },
    });
    const reopenedOrder = db.sqlite.prepare('SELECT status FROM orders WHERE id = ?').get('ord-reopen');
    const reopenedLine = db.sqlite.prepare('SELECT cancelled_qty, display_status FROM order_lines WHERE order_id = ?').get('ord-reopen');
    expect(reopenedOrder.status).toBe('pending');
    expect(reopenedLine.cancelled_qty).toBe(0);

    // 3. 金额覆款断言：已收款 800 元的订单，尝试将单价调低使总额降至 400 元被原子拦截 409
    await paymentRepo.createIfWithinRemaining({
      orderId: 'ord-reopen',
      amount: 800,
      method: 'bank',
      createdBy: 'admin-1',
    });
    const orderWithPaid = await orderRepo.findById('ord-reopen');
    const reducePricePrep = await cmdSvc.prepareManagedOrderUpdateBatch({
      order: orderWithPaid,
      finalUpdates: { unitPrice: 200 },
      hasUnitPricePayload: true,
      unitPrice: 200,
      allowedFields: ['unitPrice'],
      actor: { type: 'admin', id: 'admin-1', name: 'Admin' },
      reason: '误降单价',
      salespersonId: 'sp-1',
      extraStatementSlots: 0,
    });
    await expect(
      executeAtomicBatch(db, reducePricePrep.statements).catch((err) =>
        cmdSvc.mapUpdateBatchError(err, reducePricePrep.compositeMeta)
      )
    ).rejects.toThrow(ConflictError);
    // 事务已回滚，原单价仍为 500
    expect(
      db.sqlite.prepare('SELECT unit_price FROM order_lines WHERE order_id = ?').get('ord-reopen').unit_price
    ).toBe(500);

    // 4. 存在活跃采购单行（purchase_order_items）时禁止重塑行
    const nowTs = Date.now();
    const targetLine = db.sqlite.prepare('SELECT id FROM order_lines WHERE order_id = ?').get('ord-reopen');
    db.sqlite
      .prepare(
        `INSERT INTO purchase_orders (id, po_no, status, created_at, updated_at)
         VALUES ('po-guard', 'PO-G1', 'ordered', ?, ?)`
      )
      .run(nowTs, nowTs);
    db.sqlite
      .prepare(
        `INSERT INTO purchase_order_items (id, po_id, order_line_id, pre_order_id, product_id, variant_id, quantity, unit_cost, created_at)
         VALUES ('poi-guard', 'po-guard', ?, 'ord-reopen', 'prod-1', 'var-1', 2, 200, ?)`
      )
      .run(targetLine.id, nowTs);

    await expect(
      cmdSvc
        .prepareManagedOrderUpdateBatch({
          order: await orderRepo.findById('ord-reopen'),
          finalUpdates: { lines: [{ name: '替换行', quantity: 2, unitPrice: 600 }] },
          allowedFields: ['lines'],
          actor: { type: 'admin', id: 'admin-1', name: 'Admin' },
          reason: '重塑已有采购进度的行',
          salespersonId: 'sp-1',
          extraStatementSlots: 0,
        })
        .then((prep) =>
          executeAtomicBatch(db, prep.statements).catch((err) =>
            cmdSvc.mapUpdateBatchError(err, prep.compositeMeta)
          )
        )
    ).rejects.toThrow(ConflictError);
  });

  // ── ORD-05: 财务/应收/利润单引擎 SQL 下推与 1:N 去重 + 退货扣减 + 跨门店隔离 ──
  it('[ORD-05] prevents 1:N PO join fanout, deducts returns from receivables & profit, isolates aging by storeIds, prevents cross-order overpayment offset, and returns AIReport fields', async () => {
    const orderRepo = new OrderRepository(db);
    const paymentRepo = new PaymentRepository(db);
    const profitSvc = new ProfitService(db);
    const statsRepo = new OrderStatsRepository(db);
    const nowTs = Date.now();

    // 订单 A（store-a）：10 件 @ 1000 = 10000；关联 2 条 PO item（分摊成本 450/件）；退货 4 件 -> 净 6 件（营收 6000，成本 2700，毛利 3300）
    await orderRepo.create({
      id: 'ord-fin-a',
      orderNo: 'SO-FIN-A',
      salespersonId: 'sp-1',
      storeId: 'store-a',
      data: { name: '羊绒大衣' },
      quantity: 10,
      status: 'confirmed',
      productId: 'prod-1',
      variantId: 'var-1',
      lines: [{ name: '羊绒大衣', productId: 'prod-1', variantId: 'var-1', quantity: 10 }],
    });
    const lineA = db.sqlite.prepare('SELECT id FROM order_lines WHERE order_id = ?').get('ord-fin-a');
    db.sqlite
      .prepare(
        `INSERT INTO purchase_orders (id, po_no, status, created_at, updated_at)
         VALUES ('po-1', 'PO-1', 'completed', ?, ?), ('po-2', 'PO-2', 'completed', ?, ?)`
      )
      .run(nowTs, nowTs, nowTs, nowTs);
    // 同一个 order_line_id 挂 2 条 PO 项（1:N 扇出陷阱验证，含运费/关税分摊：加权单价 = (4*400 + 6*483.3333)/10 = 450）
    db.sqlite
      .prepare(
        `INSERT INTO purchase_order_items (id, po_id, order_line_id, pre_order_id, product_id, variant_id, quantity, unit_cost, allocated_freight, allocated_tariff, created_at)
         VALUES ('poi-1', 'po-1', ?, 'ord-fin-a', 'prod-1', 'var-1', 4, 400, 0, 0, ?),
                ('poi-2', 'po-2', ?, 'ord-fin-a', 'prod-1', 'var-1', 6, 450, 20, 13.3333, ?)`
      )
      .run(lineA.id, nowTs, lineA.id, nowTs);
    // 加权单位成本 = (4*400 + 6*483.3333) / 10 = 450；净 6 件成本 = 2700
    // 记录 4 件退货
    db.sqlite
      .prepare(
        `INSERT INTO order_returns (id, order_id, order_line_id, variant_id, quantity, status, reason, created_by, created_at, updated_at)
         VALUES ('ret-1', 'ord-fin-a', ?, 'var-1', 4, 'restocked', 'customer_refused', 'Admin', ?, ?)`
      )
      .run(lineA.id, nowTs, nowTs);
    // 收款 6200（退货后超付 200）
    db.sqlite
      .prepare(
        `INSERT INTO payments (id, order_id, amount, method, created_by, received_at)
         VALUES ('pay-a', 'ord-fin-a', 6200, 'bank', 'admin-1', ?)`
      )
      .run(nowTs);

    // 订单 B（store-b）：手工单 1 件 @ 500 = 500，未付款（欠款 500）
    await orderRepo.create({
      id: 'ord-fin-b',
      orderNo: 'SO-FIN-B',
      salespersonId: 'sp-1',
      storeId: 'store-b',
      data: { name: '手工款B', unitPrice: 500 },
      quantity: 1,
      status: 'confirmed',
      lines: [{ name: '手工款B', quantity: 1, unitPrice: 500 }],
    });

    // 1. 利润引擎防 1:N 扇出 + 退货扣减 + 双引擎一致
    const orderAProfit = await profitSvc.calculateOrderProfit('ord-fin-a');
    expect(orderAProfit.revenue).toBe(6000);
    expect(orderAProfit.cost).toBe(2700);
    expect(orderAProfit.profit).toBe(3300);

    const summaryStoreA = await profitSvc.calculateProfitSummary({ storeIds: ['store-a'] });
    const statsSummaryStoreA = await statsRepo.getProfitSummary(null, { storeIds: ['store-a'] });
    expect(summaryStoreA.totalRevenue).toBe(6000);
    expect(summaryStoreA.totalCost).toBe(2700);
    expect(summaryStoreA.totalProfit).toBe(3300);
    expect(statsSummaryStoreA.totalRevenue).toBe(summaryStoreA.totalRevenue);
    expect(statsSummaryStoreA.totalProfit).toBe(summaryStoreA.totalProfit);

    // 2. 应收汇总：订单 A 超付 200 绝不抵消订单 B 欠款 500
    const recAll = await paymentRepo.getReceivablesSummary();
    expect(recAll.totalAmount).toBe(6500);
    expect(recAll.totalPaid).toBe(6200);
    expect(recAll.totalOutstanding).toBe(500);
    expect(recAll.overpaidAmount).toBe(200);

    // 3. 账龄分析严格按 storeIds 隔离
    const agingStoreA = await paymentRepo.getAgingAnalysis({ storeIds: ['store-a'] });
    const agingStoreB = await paymentRepo.getAgingAnalysis({ storeIds: ['store-b'] });
    expect(agingStoreA.reduce((s, b) => s + b.outstanding, 0)).toBe(0);
    expect(agingStoreB.reduce((s, b) => s + b.outstanding, 0)).toBe(500);

    // 4. 跨域协同契约：getRecentPending 返回 summaryName 与 salespersonName（供 w2-ai-engine）
    await orderRepo.create({
      id: 'ord-pending-ai',
      orderNo: 'SO-AI-1',
      salespersonId: 'sp-1',
      storeId: 'store-a',
      data: { name: '待审新款' },
      quantity: 1,
      status: 'pending',
    });
    const recentPending = await statsRepo.getRecentPending(5);
    expect(recentPending[0]).toEqual(
      expect.objectContaining({
        id: 'ord-pending-ai',
        orderNo: 'SO-AI-1',
        summaryName: '待审新款',
        salespersonName: '王销售',
      })
    );
  });

  // ── ORD-06: cancelReturn 不伪造 delivered + unship 拒 fulfilled + confirmDelivery 409 ──
  it('[ORD-06] keeps delivery_status=in_transit after cancelReturn when delivered_at is NULL, blocks unship on fulfilled, and returns 409 on confirmDelivery conflict', async () => {
    const orderRepo = new OrderRepository(db);
    const transitionSvc = new OrderStateTransitionService(db);
    const fulfillmentSvc = new OrderLineFulfillmentService(db);
    const deliverySvc = new OrderDeliveryService(db);

    await orderRepo.create({
      id: 'ord-deliv',
      orderNo: 'SO-DELIV',
      salespersonId: 'sp-1',
      storeId: 'store-a',
      data: { name: '羊绒大衣' },
      quantity: 2,
      status: 'pending',
      productId: 'prod-1',
      variantId: 'var-1',
      lines: [{ name: '羊绒大衣', productId: 'prod-1', variantId: 'var-1', quantity: 2 }],
    });
    const line = db.sqlite.prepare('SELECT id FROM order_lines WHERE order_id = ?').get('ord-deliv');
    await transitionSvc.transitionOrderStatus({
      order: await orderRepo.findById('ord-deliv'),
      targetStatus: 'confirmed',
      actor: { id: 'admin-1', name: 'Admin' },
    });
    await fulfillmentSvc.shipLine('ord-deliv', line.id, {
      quantity: 2,
      actor: { id: 'admin-1', name: 'Admin' },
    });
    await transitionSvc.transitionOrderStatus({
      order: await orderRepo.findById('ord-deliv'),
      targetStatus: 'fulfilled',
      actor: { id: 'admin-1', name: 'Admin' },
    });

    // 订单处于 fulfilled 但未签收（delivered_at IS NULL）
    expect(db.sqlite.prepare('SELECT status, delivered_at FROM orders WHERE id = ?').get('ord-deliv')).toEqual({
      status: 'fulfilled',
      delivered_at: null,
    });

    // fulfilled 订单禁止 unshipLine
    await expect(
      fulfillmentSvc.unshipLine('ord-deliv', line.id, {
        quantity: 1,
        actor: { id: 'admin-1', name: 'Admin' },
      })
    ).rejects.toThrow(/fulfilled|已完成|不允许/i);

    // 部分退货 1 件 -> 取消退货 -> 必须恢复为 in_transit，绝不伪造 delivered！
    await fulfillmentSvc.returnLine('ord-deliv', line.id, {
      quantity: 1,
      reason: 'customer_refused',
      actor: { id: 'admin-1', name: 'Admin' },
    });
    expect(db.sqlite.prepare('SELECT delivery_status FROM orders WHERE id = ?').get('ord-deliv').delivery_status).toBe(
      'partially_returned'
    );

    const retRow = db.sqlite.prepare('SELECT id FROM order_returns WHERE order_id = ?').get('ord-deliv');
    await fulfillmentSvc.cancelReturn('ord-deliv', line.id, retRow.id, {
      actor: { id: 'admin-1', name: 'Admin' },
    });
    expect(db.sqlite.prepare('SELECT delivery_status, delivered_at FROM orders WHERE id = ?').get('ord-deliv')).toEqual({
      delivery_status: 'in_transit',
      delivered_at: null,
    });

    // confirmDelivery 并发冲突：模拟先被其他请求确认签收，再用已读状态直接触发 markDelivered -> 409
    await deliverySvc.confirmDelivery('ord-deliv', { note: '首次签收' }, { actorId: 'admin-1', actorName: 'Admin' });
    // 绕过前检验证 markDelivered 返回 0 时抛 409（模拟两请求并发通过前置查询）
    const racedOrderRepo = new OrderRepository(db);
    vi.spyOn(racedOrderRepo, 'findWithDeliveryInfo').mockResolvedValueOnce({
      id: 'ord-deliv',
      order_no: 'SO-DELIV',
      status: 'fulfilled',
      delivery_status: 'in_transit',
      ordered_qty: 2,
      shipped_qty: 2,
      cancelled_qty: 0,
    });
    const racedDeliverySvc = new OrderDeliveryService(db, { orderRepo: racedOrderRepo });
    await expect(
      racedDeliverySvc.confirmDelivery('ord-deliv', { note: '并发重复签收' }, { actorId: 'admin-2', actorName: 'Admin2' })
    ).rejects.toThrow(ConflictError);
  });

  // ── ORD-07: 事务内原子幂等（finalize 失败整批回滚，0 孤儿收款 / 0 孤儿发货） ──
  it('[ORD-07] atomically rolls back payment AND shipment/stock deduction when command_idempotency finalize fails inside the batch', async () => {
    const orderRepo = new OrderRepository(db);
    const transitionSvc = new OrderStateTransitionService(db);

    await orderRepo.create({
      id: 'ord-idem',
      orderNo: 'SO-IDEM',
      salespersonId: 'sp-1',
      storeId: 'store-a',
      data: { name: '羊绒大衣' },
      quantity: 3,
      status: 'pending',
      productId: 'prod-1',
      variantId: 'var-1',
      lines: [{ name: '羊绒大衣', productId: 'prod-1', variantId: 'var-1', quantity: 3 }],
    });
    await transitionSvc.transitionOrderStatus({
      order: await orderRepo.findById('ord-idem'),
      targetStatus: 'confirmed',
      actor: { id: 'admin-1', name: 'Admin' },
    });
    const line = db.sqlite.prepare('SELECT id FROM order_lines WHERE order_id = ?').get('ord-idem');

    // 拦截 db.batch：在执行批处理前先删掉刚创建的 in_flight command_idempotency 行，模拟租约被并发接管导致 finalize changes() = 0
    const tamperedDb = {
      ...db,
      prepare: (...args) => db.prepare(...args),
      async batch(statements) {
        const hasIdemFinalize = statements.some((s) =>
          String(s?.sql || '').includes('UPDATE command_idempotency')
        );
        if (hasIdemFinalize) {
          db.sqlite.prepare('DELETE FROM command_idempotency').run();
        }
        return db.batch(statements);
      },
    };

    const app = new Hono();
    app.onError(errorHandler);
    app.use('/api/manage/orders/*', async (c, next) => {
      c.set('user', { id: 'admin-1', name: 'Admin', role: 'admin', type: 'admin', permissions: ['admin:full'] });
      await next();
    });
    app.route('/api/manage/orders', paymentsApp);
    app.route('/api/manage/orders', linesApp);

    // 1. 付款接口：finalize changes()=0 触发原子回滚 -> 0 条付款记录
    const payRes = await app.request(
      'http://localhost/api/manage/orders/ord-idem/payments',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'pay-rollback-key',
        },
        body: JSON.stringify({ amount: 500, method: 'bank' }),
      },
      { DB: tamperedDb },
      { waitUntil: vi.fn() }
    );
    expect(payRes.status).toBe(409);
    expect(db.sqlite.prepare('SELECT COUNT(*) AS cnt FROM payments WHERE order_id = ?').get('ord-idem').cnt).toBe(0);

    // 2. 发货接口：finalize changes()=0 触发原子回滚 -> 0 条发货记录，on_hand 仍为 10，stock_quantity 仍为 10
    const shipRes = await app.request(
      `http://localhost/api/manage/orders/ord-idem/lines/${line.id}/ship`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'ship-rollback-key',
        },
        body: JSON.stringify({ quantity: 2 }),
      },
      { DB: tamperedDb },
      { waitUntil: vi.fn() }
    );
    expect(shipRes.status).toBe(409);
    expect(db.sqlite.prepare('SELECT COUNT(*) AS cnt FROM order_shipments WHERE order_id = ?').get('ord-idem').cnt).toBe(0);
    expect(db.sqlite.prepare('SELECT on_hand, reserved FROM inventory_balances WHERE variant_id = ?').get('var-1')).toEqual({
      on_hand: 10,
      reserved: 3,
    });
    expect(db.sqlite.prepare('SELECT stock_quantity FROM product_variants WHERE id = ?').get('var-1').stock_quantity).toBe(10);
  });

  // ── ORD-08: 非卖品递归子分类阻断 + 空间文件白名单剥离 ───────────────
  it('[ORD-08] blocks sales orders & detail queries on nested non-sellable VM child categories and strips sensitive file fields in spaces DTO', async () => {
    const nowTs = Date.now();
    // 建立非卖品父分类 -> 自定义后代子分类树（验证递归 vm_tree 而非扁平静态列表）
    db.sqlite
      .prepare(
        `INSERT OR IGNORE INTO categories (id, name, parent_id, sort_order, created_at)
         VALUES ('cat_boutique_vm', '专柜物料与试用装', NULL, 99, ?),
                ('cat_vm_custom_child', '橱窗陈列底座', 'cat_boutique_vm', 1, ?)`
      )
      .run(nowTs, nowTs);
    db.sqlite
      .prepare(
        `INSERT INTO products (id, name, brand, category, spu, product_code, currency, images, specifications, created_at, updated_at)
         VALUES ('prod-vm', '专柜大理石托盘', 'Loro', '橱窗陈列底座', 'SPU-VM', 'P-PRODVM', 'CNY', '[]', '{}', ?, ?)`
      )
      .run(nowTs, nowTs);
    db.sqlite
      .prepare(
        `INSERT INTO product_variants (id, product_id, sku, price, cost_price, stock_quantity, status, created_at, updated_at)
         VALUES ('var-vm', 'prod-vm', 'SKU-VM', 0, 0, 5, 'active', ?, ?)`
      )
      .run(nowTs, nowTs);
    db.sqlite
      .prepare(
        `INSERT INTO product_projection (product_id, active_variant_count, min_price, min_cost_price, total_stock, total_available, updated_at)
         VALUES ('prod-vm', 1, 0, 0, 5, 5, ?)`
      )
      .run(nowTs);
    db.sqlite
      .prepare(`INSERT INTO product_categories (product_id, category_id) VALUES ('prod-vm', 'cat_vm_custom_child')`)
      .run();

    // 1. 递归策略识别 VM 子分类商品为不可售
    expect(await isProductInNonSellableCategory(db, 'prod-vm', '橱窗陈列底座')).toBe(true);

    // 2. 销售端尝试对 VM 子分类商品下单被拦截 400
    const creationSvc = new OrderCreationService(db);
    await expect(
      creationSvc.prepareCreateOrder(
        { id: 'sp-1', name: '王销售' },
        { name: '专柜大理石托盘', productId: 'prod-vm', variantId: 'var-vm', quantity: 1, fileIds: [] }
      )
    ).rejects.toThrow(/非卖品/);

    // 3. 空间文件白名单投影严格剥离 storage_key / content_hash / created_by / folder_id / is_deleted / metadata
    const dto = toSalesFileDto({
      id: 'f-1',
      name: 'lookbook.jpg',
      original_name: 'lookbook-orig.jpg',
      size: 2048,
      mime_type: 'image/jpeg',
      storage_key: 'internal/secret/path.jpg',
      content_hash: 'sha256-secret',
      created_by: 'admin-root',
      folder_id: 'folder-internal',
      is_deleted: 0,
      metadata: '{"exif":"secret"}',
      section: 'gallery',
      blurhash: 'L6Pj0^jE',
      created_at: nowTs,
    });
    expect(dto).toEqual({
      id: 'f-1',
      name: 'lookbook.jpg',
      original_name: 'lookbook-orig.jpg',
      size: 2048,
      mime_type: 'image/jpeg',
      url: '/file/internal/secret/path.jpg',
      blurhash: 'L6Pj0^jE',
      section: 'gallery',
      created_at: nowTs,
    });
    expect(dto).not.toHaveProperty('storage_key');
    expect(dto).not.toHaveProperty('content_hash');
    expect(dto).not.toHaveProperty('created_by');
    expect(dto).not.toHaveProperty('folder_id');
    expect(dto).not.toHaveProperty('is_deleted');
    expect(dto).not.toHaveProperty('metadata');
  });

  // ── ORD-09 & ORD-10: Outbox variant_ids 精准携带 + 物流 Mock 显式标记 ──
  it('[ORD-09/ORD-10] emits variant_ids on order_updated_by_admin outbox event and marks LogisticsService as explicit mock', async () => {
    const orderRepo = new OrderRepository(db);
    const cmdSvc = new OrderCommandService(db);

    await orderRepo.create({
      id: 'ord-outbox',
      orderNo: 'SO-OB',
      salespersonId: 'sp-1',
      storeId: 'store-a',
      data: { name: '羊绒大衣' },
      quantity: 2,
      status: 'pending',
      productId: 'prod-1',
      variantId: 'var-1',
      lines: [{ name: '羊绒大衣', productId: 'prod-1', variantId: 'var-1', quantity: 2 }],
    });

    const prepared = await cmdSvc.prepareManagedOrderUpdateBatch({
      order: await orderRepo.findById('ord-outbox'),
      finalUpdates: { remark: '增量变体刷新验证' },
      allowedFields: ['remark'],
      actor: { type: 'admin', id: 'admin-1', name: 'Admin' },
      reason: 'test outbox variant_ids',
      salespersonId: 'sp-1',
      extraStatementSlots: 0,
    });
    await executeAtomicBatch(db, prepared.statements);

    const outboxRow = db.sqlite
      .prepare("SELECT event_type, payload_json FROM domain_outbox WHERE aggregate_id = 'ord-outbox' AND event_type = 'order_updated_by_admin'")
      .get();
    expect(outboxRow).toBeTruthy();
    const payload = JSON.parse(outboxRow.payload_json);
    expect(payload.variant_ids).toEqual(['var-1']);

    // ORD-10: 物流查询显式返回 isMock 与 provider
    const logisticsSvc = new LogisticsService(db);
    const tracking = await logisticsSvc.queryTracking('SF1234567890', 'sf');
    expect(tracking.isMock).toBe(true);
    expect(tracking.provider).toBe('mock');
  });

  // ── 复验缺陷 #1 (P0 · ORD-02/ORD-01): void/rejected 重开至活跃预留态必须全额恢复预留 ──
  it('[Defect #1 · ORD-02/ORD-01] restores full inventory reservation when reopening void/rejected orders to confirmed via single, batch, and update paths', async () => {
    const orderRepo = new OrderRepository(db);
    const transitionSvc = new OrderStateTransitionService(db);
    const cmdSvc = new OrderCommandService(db);

    // 1. 单单路径：o1(qty=6) pending -> void -> confirmed(force:true)
    await orderRepo.create({
      id: 'ord-reopen-1',
      orderNo: 'SO-RO-1',
      salespersonId: 'sp-1',
      storeId: 'store-a',
      data: { name: '羊绒大衣' },
      quantity: 6,
      status: 'pending',
      productId: 'prod-1',
      variantId: 'var-1',
      lines: [{ name: '羊绒大衣', productId: 'prod-1', variantId: 'var-1', quantity: 6 }],
    });
    await transitionSvc.transitionOrderStatus({
      order: await orderRepo.findById('ord-reopen-1'),
      targetStatus: 'void',
      actor: { id: 'admin-1', name: 'Admin' },
    });
    expect(
      db.sqlite.prepare('SELECT ordered_qty, cancelled_qty FROM order_lines WHERE order_id = ?').get('ord-reopen-1')
    ).toEqual({ ordered_qty: 6, cancelled_qty: 6 });

    await transitionSvc.transitionOrderStatus({
      order: await orderRepo.findById('ord-reopen-1'),
      targetStatus: 'confirmed',
      actor: { id: 'admin-1', name: 'Admin' },
      forceStatusTransition: true,
      note: '重开单单确认',
    });
    expect(
      db.sqlite.prepare('SELECT ordered_qty, cancelled_qty FROM order_lines WHERE order_id = ?').get('ord-reopen-1')
    ).toEqual({ ordered_qty: 6, cancelled_qty: 0 });
    expect(
      db.sqlite.prepare('SELECT on_hand, reserved, available FROM inventory_balances WHERE variant_id = ?').get('var-1')
    ).toEqual({ on_hand: 10, reserved: 6, available: 4 });

    // 2. 批量路径：o2(qty=2) pending -> rejected -> confirmed(force:true) via batch
    await orderRepo.create({
      id: 'ord-reopen-2',
      orderNo: 'SO-RO-2',
      salespersonId: 'sp-1',
      storeId: 'store-a',
      data: { name: '羊绒大衣' },
      quantity: 2,
      status: 'pending',
      productId: 'prod-1',
      variantId: 'var-1',
      lines: [{ name: '羊绒大衣', productId: 'prod-1', variantId: 'var-1', quantity: 2 }],
    });
    await transitionSvc.transitionOrderStatus({
      order: await orderRepo.findById('ord-reopen-2'),
      targetStatus: 'rejected',
      actor: { id: 'admin-1', name: 'Admin' },
    });
    const batchTarget = db.sqlite
      .prepare('SELECT id, order_no, salesperson_id, status FROM orders WHERE id = ?')
      .get('ord-reopen-2');
    await transitionSvc.batchTransitionOrderStatus({
      orders: [batchTarget],
      ids: ['ord-reopen-2'],
      targetStatus: 'confirmed',
      actor: { id: 'admin-1', name: 'Admin' },
      reason: '批量重开确认',
      forceStatusTransition: true,
    });
    expect(
      db.sqlite.prepare('SELECT on_hand, reserved, available FROM inventory_balances WHERE variant_id = ?').get('var-1')
    ).toEqual({ on_hand: 10, reserved: 8, available: 2 });

    // 3. 组合编辑路径：o3(qty=2) pending -> void -> PATCH /:id confirmed(force:true)
    await orderRepo.create({
      id: 'ord-reopen-3',
      orderNo: 'SO-RO-3',
      salespersonId: 'sp-1',
      storeId: 'store-a',
      data: { name: '羊绒大衣' },
      quantity: 2,
      status: 'pending',
      productId: 'prod-1',
      variantId: 'var-1',
      lines: [{ name: '羊绒大衣', productId: 'prod-1', variantId: 'var-1', quantity: 2 }],
    });
    await transitionSvc.transitionOrderStatus({
      order: await orderRepo.findById('ord-reopen-3'),
      targetStatus: 'void',
      actor: { id: 'admin-1', name: 'Admin' },
    });
    const preparedUpdate = await cmdSvc.prepareManagedOrderUpdateBatch({
      order: await orderRepo.findById('ord-reopen-3'),
      finalUpdates: { status: 'confirmed' },
      allowedFields: ['status'],
      actor: { type: 'admin', id: 'admin-1', name: 'Admin' },
      reason: '编辑重开确认',
      salespersonId: 'sp-1',
      forceStatusTransition: true,
      extraStatementSlots: 0,
    });
    await executeAtomicBatch(db, preparedUpdate.statements);
    expect(
      db.sqlite.prepare('SELECT on_hand, reserved, available FROM inventory_balances WHERE variant_id = ?').get('var-1')
    ).toEqual({ on_hand: 10, reserved: 10, available: 0 });
  });

  // ── 复验缺陷 #2 (P0 · ORD-04/ORD-07): PATCH /:id 正常编辑 lines 端到端写入 SQLite 零崩溃 ──
  it('[Defect #2 · ORD-04/ORD-07] persists PATCH /:id lines edits into real SQLite without timeline parameter bind errors', async () => {
    const orderRepo = new OrderRepository(db);
    await orderRepo.create({
      id: 'ord-edit-lines',
      orderNo: 'SO-LINES',
      salespersonId: 'sp-1',
      storeId: 'store-a',
      data: { name: '初始手工款', unitPrice: 100 },
      quantity: 1,
      status: 'pending',
      lines: [{ name: '初始手工款', quantity: 1, unitPrice: 100 }],
    });

    const app = new Hono();
    app.onError(errorHandler);
    app.use('/api/manage/orders/*', async (c, next) => {
      c.set('user', { id: 'admin-1', name: 'Admin', role: 'admin', type: 'admin', permissions: ['admin:full'] });
      await next();
    });
    app.route('/api/manage/orders', detailMutationsApp);

    const res = await app.request(
      'http://localhost/api/manage/orders/ord-edit-lines',
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'edit-lines-success-1',
        },
        body: JSON.stringify({
          updates: {
            lines: [
              { name: '羊绒大衣', productId: 'prod-1', variantId: 'var-1', quantity: 2 },
              { name: '定制配饰', quantity: 3, unitPrice: 250 },
            ],
          },
          reason: '客户追加定制行',
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(200);
    const lines = db.sqlite
      .prepare('SELECT snapshot_name, variant_id, ordered_qty, unit_price FROM order_lines WHERE order_id = ? ORDER BY ordered_qty ASC')
      .all('ord-edit-lines');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ variant_id: 'var-1', ordered_qty: 2, unit_price: 1000 });
    expect(lines[1]).toMatchObject({ snapshot_name: '定制配饰', variant_id: null, ordered_qty: 3, unit_price: 250 });

    const timelineRow = db.sqlite
      .prepare("SELECT field_name, new_value FROM order_timeline WHERE order_id = 'ord-edit-lines' AND field_name = 'lines'")
      .get();
    expect(timelineRow).toBeTruthy();
    expect(typeof timelineRow.new_value).toBe('string');
    expect(JSON.parse(timelineRow.new_value)).toHaveLength(2);

    const outboxRow = db.sqlite
      .prepare("SELECT payload_json FROM domain_outbox WHERE aggregate_id = 'ord-edit-lines' AND event_type = 'order_updated_by_admin'")
      .get();
    expect(JSON.parse(outboxRow.payload_json).variant_ids).toEqual(['var-1']);
  });

  // ── 复验缺陷 #3 (P0/P1 · ORD-08): 统一认证无门店/撤权门店销售防孤儿单与防旧 storeId 绕过 ──
  it('[Defect #3 · ORD-08] blocks unified sales users (isUnifiedUser: true) with empty salesStoreIds even when legacy storeId remains', async () => {
    const salesAppSvc = new SalesOrderApplicationService(db);
    const payload = { name: '羊绒大衣', productId: 'prod-1', variantId: 'var-1', quantity: 1, fileIds: [] };

    // 1. 真实 sales-auth.js 字段形态：isUnifiedUser: true 且无门店 -> 403
    await expect(
      salesAppSvc.validateAndPrepareCreate(
        { id: 'sp-1', name: '王销售', isUnifiedUser: true, isGlobalSales: false, salesStoreIds: [], storeId: null },
        payload
      )
    ).rejects.toThrow(ForbiddenError);

    // 2. 所有门店授权被撤销（salesStoreIds: []），即使旧表仍残存 storeId='store-a' 也绝不回退 -> 403
    await expect(
      salesAppSvc.validateAndPrepareCreate(
        { id: 'sp-1', name: '王销售', isUnifiedUser: true, isGlobalSales: false, salesStoreIds: [], storeId: 'store-a' },
        payload
      )
    ).rejects.toThrow(ForbiddenError);

    // 3. 调岗销售（salesStoreIds: ['store-b']，旧 storeId='store-a'）：省略 storeId 落到授权门店 store-b，强传旧店 store-a 拒 403
    const reassigned = await salesAppSvc.validateAndPrepareCreate(
      { id: 'sp-1', name: '王销售', isUnifiedUser: true, isGlobalSales: false, salesStoreIds: ['store-b'], storeId: 'store-a' },
      payload
    );
    expect(reassigned.resolvedOrderStoreId).toBe('store-b');

    await expect(
      salesAppSvc.validateAndPrepareCreate(
        { id: 'sp-1', name: '王销售', isUnifiedUser: true, isGlobalSales: false, salesStoreIds: ['store-b'], storeId: 'store-a' },
        { ...payload, storeId: 'store-a' }
      )
    ).rejects.toThrow(ForbiddenError);
  });

  // ── 复验缺陷 #4 (P1 · ORD-01): prepareUnshipLine SQL 状态类守卫防并发 confirmed->pending 幽灵预留 ──
  it('[Defect #4 · ORD-01] rejects stale unshipLine batch with 409 when order concurrently transitions between active and pending', async () => {
    const orderRepo = new OrderRepository(db);
    const transitionSvc = new OrderStateTransitionService(db);
    const fulfillmentSvc = new OrderLineFulfillmentService(db);

    await orderRepo.create({
      id: 'ord-unship-race',
      orderNo: 'SO-UR',
      salespersonId: 'sp-1',
      storeId: 'store-a',
      data: { name: '羊绒大衣' },
      quantity: 6,
      status: 'pending',
      productId: 'prod-1',
      variantId: 'var-1',
      lines: [{ name: '羊绒大衣', productId: 'prod-1', variantId: 'var-1', quantity: 6 }],
    });
    await transitionSvc.transitionOrderStatus({
      order: await orderRepo.findById('ord-unship-race'),
      targetStatus: 'confirmed',
      actor: { id: 'admin-1', name: 'Admin' },
    });
    const line = db.sqlite.prepare('SELECT id FROM order_lines WHERE order_id = ?').get('ord-unship-race');
    await fulfillmentSvc.shipLine('ord-unship-race', line.id, { quantity: 4 }, { actorName: 'Admin' });
    expect(
      db.sqlite.prepare('SELECT on_hand, reserved, available FROM inventory_balances WHERE variant_id = ?').get('var-1')
    ).toEqual({ on_hand: 6, reserved: 2, available: 4 });

    // 先在 confirmed 态预备 unshipLine(4)（准备恢复 reserved +4）
    const stalePrepared = await fulfillmentSvc.prepareUnshipLine(
      'ord-unship-race',
      line.id,
      { quantity: 4 },
      { actorName: 'Admin' }
    );

    // 并发将订单回退为 pending（DemandService 释放剩余 2 件预留，reserved 归 0）
    await transitionSvc.transitionOrderStatus({
      order: await orderRepo.findById('ord-unship-race'),
      targetStatus: 'pending',
      actor: { id: 'admin-1', name: 'Admin' },
      forceStatusTransition: true,
      note: '并发切回待确认',
    });
    expect(
      db.sqlite.prepare('SELECT on_hand, reserved, available FROM inventory_balances WHERE variant_id = ?').get('var-1')
    ).toEqual({ on_hand: 6, reserved: 0, available: 6 });

    // 执行过期的 unshipLine 批处理必须失败回滚，绝不向 pending 单写入幽灵 reserved=4！
    await expect(executeAtomicBatch(db, stalePrepared.statements)).rejects.toThrow(/malformed JSON/i);
    expect(
      db.sqlite.prepare('SELECT on_hand, reserved, available FROM inventory_balances WHERE variant_id = ?').get('var-1')
    ).toEqual({ on_hand: 6, reserved: 0, available: 6 });
    expect(
      db.sqlite.prepare('SELECT shipped_qty FROM order_lines WHERE id = ?').get(line.id).shipped_qty
    ).toBe(4);

    // 反向竞态：在 pending 态预备 unshipLine(2)（restoreReservedQty=0）后并发切回 confirmed（reserved=2），
    // 执行过期 batch 同样必须 409 回滚，防止漏补本单 reserved
    const pendingPrepared = await fulfillmentSvc.prepareUnshipLine(
      'ord-unship-race',
      line.id,
      { quantity: 2 },
      { actorName: 'Admin' }
    );
    await transitionSvc.transitionOrderStatus({
      order: await orderRepo.findById('ord-unship-race'),
      targetStatus: 'confirmed',
      actor: { id: 'admin-1', name: 'Admin' },
    });
    expect(
      db.sqlite.prepare('SELECT on_hand, reserved, available FROM inventory_balances WHERE variant_id = ?').get('var-1')
    ).toEqual({ on_hand: 6, reserved: 2, available: 4 });
    await expect(executeAtomicBatch(db, pendingPrepared.statements)).rejects.toThrow(/malformed JSON/i);
    expect(
      db.sqlite.prepare('SELECT on_hand, reserved, available FROM inventory_balances WHERE variant_id = ?').get('var-1')
    ).toEqual({ on_hand: 6, reserved: 2, available: 4 });
  });

  // ── 复验缺陷 #5 (P1 · ORD-09): 管理端创建默认 pending 绑定单 Outbox 携带 variant_ids ──
  it('[Defect #5 · ORD-09] populates variant_ids in order_created_by_admin outbox payload for default pending bound orders', async () => {
    const cmdSvc = new OrderCommandService(db);
    const prepared = await cmdSvc.prepareManagedOrderCreateBatch(
      {
        salespersonId: 'sp-1',
        productName: '羊绒大衣',
        productId: 'prod-1',
        variantId: 'var-1',
        quantity: 2,
      },
      { id: 'admin-1', name: 'Admin' },
      { storeId: 'store-a', extraStatementSlots: 0 }
    );
    await executeAtomicBatch(db, prepared.statements);

    const outboxRow = db.sqlite
      .prepare("SELECT payload_json FROM domain_outbox WHERE aggregate_id = ? AND event_type = 'order_created_by_admin'")
      .get(prepared.orderId);
    expect(outboxRow).toBeTruthy();
    expect(JSON.parse(outboxRow.payload_json).variant_ids).toEqual(['var-1']);
    expect(prepared.affectedVariantIds).toEqual(['var-1']);
  });

  // ── 复验缺陷 #6 (P1/P2 · ORD-01/ORD-04): arrived 重写行不伪造 received_qty + 顶层 salespersonId 生效 + 多行单禁单行字段 ──
  it('[Defect #6 · ORD-01/ORD-04] never fabricates received_qty on arrived line rewrite, applies top-level salespersonId, and rejects single-line fields on multi-line orders', async () => {
    const nowTs = Date.now();
    db.sqlite
      .prepare(
        `INSERT INTO salespersons (id, name, store, store_id, access_token, password_hash, is_active, created_at, updated_at)
         VALUES ('sp-2', '李销售', '上海静安店', 'store-a', 'tok-sp-2', 'dummy-hash', 1, ?, ?)`
      )
      .run(nowTs, nowTs);

    const orderRepo = new OrderRepository(db);
    const app = new Hono();
    app.onError(errorHandler);
    app.use('/api/manage/orders/*', async (c, next) => {
      c.set('user', { id: 'admin-1', name: 'Admin', role: 'admin', type: 'admin', permissions: ['admin:full'] });
      await next();
    });
    app.route('/api/manage/orders', detailMutationsApp);

    // 6-1: pending 单重写 lines 并 force 切 arrived，严禁伪造 procured_qty/received_qty/ready
    await orderRepo.create({
      id: 'ord-arrived-rewrite',
      orderNo: 'SO-ARW',
      salespersonId: 'sp-1',
      storeId: 'store-a',
      data: { name: '羊绒大衣' },
      quantity: 2,
      status: 'pending',
      productId: 'prod-1',
      variantId: 'var-1',
      lines: [{ name: '羊绒大衣', productId: 'prod-1', variantId: 'var-1', quantity: 2 }],
    });

    const arrivedRes = await app.request(
      'http://localhost/api/manage/orders/ord-arrived-rewrite',
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'arrived-rewrite-1',
        },
        body: JSON.stringify({
          updates: {
            status: 'arrived',
            lines: [{ name: '羊绒大衣', productId: 'prod-1', variantId: 'var-1', quantity: 5 }],
          },
          force: true,
          reason: '核验到货不伪造收货数',
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );
    expect(arrivedRes.status).toBe(200);
    expect(
      db.sqlite
        .prepare('SELECT ordered_qty, procured_qty, received_qty, display_status FROM order_lines WHERE order_id = ?')
        .get('ord-arrived-rewrite')
    ).toEqual({
      ordered_qty: 5,
      procured_qty: 0,
      received_qty: 0,
      display_status: 'unprocured',
    });
    expect(
      db.sqlite.prepare('SELECT reserved FROM inventory_balances WHERE variant_id = ?').get('var-1').reserved
    ).toBe(5);

    // 6-2(a): 顶层传入 salespersonId 与 updates 外壳并存时必须真实落库
    await orderRepo.create({
      id: 'ord-multi-guard',
      orderNo: 'SO-MG',
      salespersonId: 'sp-1',
      storeId: 'store-a',
      data: { name: '多行单' },
      quantity: 6,
      status: 'pending',
      lines: [
        { name: '行A', quantity: 2, unitPrice: 100 },
        { name: '行B', quantity: 4, unitPrice: 200 },
      ],
    });

    const reassignRes = await app.request(
      'http://localhost/api/manage/orders/ord-multi-guard',
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'reassign-sp-1',
        },
        body: JSON.stringify({
          updates: { remark: '转交李销售跟进' },
          salespersonId: 'sp-2',
          reason: '销售调岗转单',
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );
    expect(reassignRes.status).toBe(200);
    const reassignJson = await reassignRes.json();
    expect(reassignJson.data.salespersonId).toBe('sp-2');
    expect(
      db.sqlite.prepare('SELECT salesperson_id FROM orders WHERE id = ?').get('ord-multi-guard').salesperson_id
    ).toBe('sp-2');

    // 6-2(b): 多行订单省略 lines 直接改 quantity/unitPrice/productId 必须拦截 400，头表 quantity 与行合计保持一致
    const badQtyRes = await app.request(
      'http://localhost/api/manage/orders/ord-multi-guard',
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'multi-bad-qty-1',
        },
        body: JSON.stringify({
          updates: { quantity: 99 },
          reason: '试图破坏多行数量一致性',
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );
    expect(badQtyRes.status).toBe(400);
    expect(
      db.sqlite.prepare('SELECT quantity FROM orders WHERE id = ?').get('ord-multi-guard').quantity
    ).toBe(6);

    const badPriceRes = await app.request(
      'http://localhost/api/manage/orders/ord-multi-guard',
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'multi-bad-price-1',
        },
        body: JSON.stringify({
          unitPrice: 1,
          reason: '试图改多行单顶层单价',
        }),
      },
      { DB: db },
      { waitUntil: vi.fn() }
    );
    expect(badPriceRes.status).toBe(400);
  });
});
