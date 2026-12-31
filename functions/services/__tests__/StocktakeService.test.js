import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { createRealSqliteD1 } from '../../../test/helpers/real-sqlite-d1.js';
import { StocktakeService } from '../StocktakeService.js';
import { InventoryService } from '../InventoryService.js';
import stocktakesApp from '../../lib/hono/routes/manage/stocktakes.js';
import { errorHandler } from '../../lib/hono/middleware/errorHandler.js';
import { ConflictError } from '../../lib/hono/errors.js';
import { CACHE_SCOPES, resetCacheGenerationMemo } from '../../lib/hono/_shared/cache-generation.js';

const openDbs = [];

function createTestDb() {
  const db = createRealSqliteD1();
  openDbs.push(db);
  return db;
}

afterEach(() => {
  resetCacheGenerationMemo();
  while (openDbs.length > 0) {
    const db = openDbs.pop();
    try {
      db.close();
    } catch {
      // ignore already closed
    }
  }
});

async function seedProductAndVariants(db, variants = []) {
  const ts = 1710000000000;
  await db
    .prepare(
      `INSERT INTO products (id, name, brand, category, series, created_at, updated_at)
       VALUES ('prod-st', 'Test Product', 'Brand', 'Outerwear', 'AW26', ?, ?)`
    )
    .bind(ts, ts)
    .run();

  for (const v of variants) {
    await db
      .prepare(
        `INSERT INTO product_variants (id, product_id, sku, price, cost_price, stock_quantity, status, created_at, updated_at)
         VALUES (?, 'prod-st', ?, 100, 50, ?, 'active', ?, ?)`
      )
      .bind(v.id, v.sku || `SKU-${v.id}`, v.stock, ts, ts)
      .run();

    if (v.createBalance !== false) {
      await db
        .prepare(
          `INSERT INTO inventory_balances (variant_id, on_hand, reserved, updated_at)
           VALUES (?, ?, 0, ?)`
        )
        .bind(v.id, v.stock, ts)
        .run();
    }
  }
}

describe('盘点过账并发守卫（真实 SQLite）', () => {
  afterEach(() => vi.restoreAllMocks());

  async function setup(variants = [{ id: 'v', stock: 10 }]) {
    const db = createTestDb();
    await seedProductAndVariants(db, variants);
    let clock = 1710000300000;
    vi.spyOn(Date, 'now').mockImplementation(() => ++clock);
    const service = new StocktakeService(db);
    const inventory = new InventoryService(db);

    async function count(actualQty) {
      const { id } = await service.create();
      const { items } = await service.findById(id);
      await service.updateItems(
        id,
        items.map((item) => ({ itemId: item.id, actualQty }))
      );
      return { id, itemId: items[0].id };
    }

    async function move(type, quantityDelta) {
      const { statements } = await inventory.buildMutationStatements({
        variantId: 'v',
        type,
        quantityDelta,
      });
      await db.batch(statements);
    }

    async function expectPending(id, stock) {
      const row = await db
        .prepare(
          `
        SELECT s.status, s.adjusting_at, si.adjusted_at, si.resolution_status,
               pv.stock_quantity, ib.on_hand,
               (SELECT COUNT(*) FROM domain_outbox WHERE aggregate_id = s.id) AS events,
               (SELECT COUNT(*) FROM inventory_ledger WHERE reference_id = s.id) AS corrections
        FROM stocktakes s JOIN stocktake_items si ON si.stocktake_id = s.id
        JOIN product_variants pv ON pv.id = si.variant_id
        JOIN inventory_balances ib ON ib.variant_id = pv.id
        WHERE s.id = ?`
        )
        .bind(id)
        .first();
      expect(row).toEqual({
        status: 'counting',
        adjusting_at: null,
        adjusted_at: null,
        resolution_status: 'pending',
        stock_quantity: stock,
        on_hand: stock,
        events: 0,
        corrections: 0,
      });
    }

    return { db, service, count, move, expectPending };
  }

  it.each([8, 12])('账面 10、两单均实盘 %i 件：无出入库时仅第一单可过账', async (qty) => {
    const { db, service, count, expectPending } = await setup();
    const first = await count(qty);
    const stale = await count(qty);
    await service.adjustInventory(first.id);
    const batches = vi.spyOn(db, 'batch');
    await expect(service.adjustInventory(stale.id)).rejects.toThrow(/其他盘点.*重新盘点/);
    expect(batches).not.toHaveBeenCalled();
    await expectPending(stale.id, qty);
  });

  it.each([8, 12])('重叠实盘 %i 件：拒绝重复纠偏，重盘后仍保留真实手工出入库', async (qty) => {
    const { db, service, count, move, expectPending } = await setup();
    const first = await count(qty);
    const stale = await count(qty);
    await move('purchase_received', 3);
    await service.adjustInventory(first.id);
    await move('order_shipment', -1);
    await expect(service.adjustInventory(stale.id)).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringMatching(/其他盘点.*重新盘点/),
    });
    await expectPending(stale.id, qty + 2);

    await service.updateItems(stale.id, [{ itemId: stale.itemId, actualQty: qty + 2 }]);
    await move('manual_adjustment', 4);
    await move('manual_adjustment', -1);
    await expect(service.adjustInventory(stale.id)).resolves.toMatchObject({ totalDelta: 0 });
    expect(await db.prepare('SELECT on_hand FROM inventory_balances').first('on_hand')).toBe(
      qty + 5
    );
  });

  it.each([
    ['purchase_received', 2],
    ['inventory_adjusted_reversal', -2],
  ])('%s 与读取交错，不能按旧余额误判零差额，重试按最新基线过账', async (type, delta) => {
    const { db, service, count, move, expectPending } = await setup();
    const { id } = await count(10 - delta);
    const read = service.repo.findVariantBaselines.bind(service.repo);
    vi.spyOn(service.repo, 'findVariantBaselines').mockImplementationOnce(async (...args) => {
      const snapshot = await read(...args);
      await move(type, delta);
      return snapshot;
    });
    await expect(service.adjustInventory(id)).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining('库存已变动，请重试'),
    });
    await expectPending(id, 10 + delta);
    await expect(service.adjustInventory(id)).resolves.toMatchObject({ totalDelta: 2 });
    expect(await db.prepare('SELECT on_hand FROM inventory_balances').first('on_hand')).toBe(10);
    expect(await db.prepare('SELECT system_qty, difference FROM stocktake_items').first()).toEqual({
      system_qty: 10 + delta,
      difference: -delta,
    });
  });

  it('真实零差额在提交前收货，回滚完成标记并允许重试，不产生盘点流水', async () => {
    const { db, service, count, move, expectPending } = await setup();
    const { id } = await count(10);
    const batch = db.batch.bind(db);
    vi.spyOn(db, 'batch').mockImplementationOnce(async (stmts) => {
      await move('purchase_received', 2);
      return batch(stmts);
    });
    await expect(service.adjustInventory(id)).rejects.toThrow(/库存已变动，请重试/);
    await expectPending(id, 12);
    await expect(service.adjustInventory(id)).resolves.toMatchObject({ totalDelta: 0 });
    expect(await db.prepare('SELECT system_qty, difference FROM stocktake_items').first()).toEqual({
      system_qty: 12,
      difference: 0,
    });
    expect(await db.prepare('SELECT COUNT(*) AS n FROM inventory_ledger').first('n')).toBe(1);
  });

  it('零差额从变体库存取基线时，提交前新增余额行也须重试', async () => {
    const { db, service, count } = await setup([{ id: 'v', stock: 10, createBalance: false }]);
    const { id } = await count(10);
    const batch = db.batch.bind(db);
    vi.spyOn(db, 'batch').mockImplementationOnce(async (stmts) => {
      await db
        .prepare(
          `INSERT INTO inventory_balances (variant_id, on_hand, updated_at)
           VALUES ('v', 10, ?)`
        )
        .bind(Date.now())
        .run();
      return batch(stmts);
    });
    await expect(service.adjustInventory(id)).rejects.toThrow(/库存已变动，请重试/);
    expect(
      await db.prepare('SELECT adjusted_at FROM stocktake_items').first('adjusted_at')
    ).toBeNull();
    await expect(service.adjustInventory(id)).resolves.toMatchObject({
      adjustedCount: 1,
      totalDelta: 0,
    });
  });

  it('读完基线后其他盘点纠偏，即使被收货抵消回原余额也须重盘', async () => {
    const { db, service, count, move, expectPending } = await setup();
    const first = await count(8);
    const stale = await count(8);
    const batch = db.batch.bind(db);
    vi.spyOn(db, 'batch').mockImplementationOnce(async (stmts) => {
      await service.adjustInventory(first.id);
      await move('purchase_received', 2);
      return batch(stmts);
    });
    await expect(service.adjustInventory(stale.id)).rejects.toThrow(/其他盘点.*重新盘点/);
    await expectPending(stale.id, 10);
  });

  it.each([
    [24, [100]],
    [25, [96, 4, 4]],
    [101, [96, 96, 96, 96, 20, 4]],
  ])('零差额 %i 项按完整守卫组装箱，终态和 Outbox 不超过 D1 预算', async (n, sizes) => {
    const { db, service, count } = await setup(
      Array.from({ length: n }, (_, i) => ({ id: `v-${i}`, stock: 10 }))
    );
    const { id } = await count(10);
    const batches = vi.spyOn(db, 'batch');
    await expect(service.adjustInventory(id)).resolves.toMatchObject({
      adjustedCount: n,
      totalDelta: 0,
    });
    expect(batches.mock.calls.map(([stmts]) => stmts.length)).toEqual(sizes);
    expect(
      await db
        .prepare('SELECT COUNT(*) AS n FROM stocktake_items WHERE adjusted_at IS NOT NULL')
        .first('n')
    ).toBe(n);
    expect(await db.prepare('SELECT COUNT(*) AS n FROM domain_outbox').first('n')).toBe(1);
  });
});

describe('StocktakeService SOTA real-SQLite regressions (INV-06)', () => {
  it('preserves post-count receipt (+5) and post-count sale (-2) via counted_at watermark', async () => {
    const db = createTestDb();
    await seedProductAndVariants(db, [
      { id: 'var-recv', stock: 10 },
      { id: 'var-sale', stock: 10 },
    ]);

    let clock = 1710000001000;
    const service = new StocktakeService(db, { now: () => clock });
    const st = await service.create({ createdBy: 'admin-1', notes: 'watermark test' });
    const detail = await service.findById(st.id);
    const recvItem = detail.items.find((i) => i.variantId === 'var-recv');
    const saleItem = detail.items.find((i) => i.variantId === 'var-sale');

    // T=2000: 实盘两项均发现盘亏 2 件（实盘 = 8）
    clock = 1710000002000;
    await service.updateItems(st.id, [
      { itemId: recvItem.id, actualQty: 8 },
      { itemId: saleItem.id, actualQty: 8 },
    ]);

    // 确认 counted_at 已持久化
    const updatedDetail = await service.findById(st.id);
    expect(updatedDetail.items.find((i) => i.id === recvItem.id).countedAt).toBe(1710000002000);

    // T=3000 (盘点后): var-recv 合法采购入库 +5（账面 10->15，实物应 8+5=13）；
    //                 var-sale 合法销售出库 -2（账面 10->8，实物应 8-2=6）
    const postCountTs = 1710000003000;
    await db.batch([
      db.prepare('UPDATE product_variants SET stock_quantity = 15 WHERE id = ?').bind('var-recv'),
      db.prepare('UPDATE inventory_balances SET on_hand = 15, available = 15 WHERE variant_id = ?').bind('var-recv'),
      db
        .prepare(
          `INSERT INTO inventory_ledger (id, variant_id, event_type, quantity_delta, reference_type, reference_id, occurred_at, metadata, created_at)
           VALUES ('led-recv', 'var-recv', 'purchase_received', 5, 'purchase_order', 'po-1', ?, '{}', ?)`
        )
        .bind(postCountTs, postCountTs),
      db.prepare('UPDATE product_variants SET stock_quantity = 8 WHERE id = ?').bind('var-sale'),
      db.prepare('UPDATE inventory_balances SET on_hand = 8, available = 8 WHERE variant_id = ?').bind('var-sale'),
      db
        .prepare(
          `INSERT INTO inventory_ledger (id, variant_id, event_type, quantity_delta, reference_type, reference_id, occurred_at, metadata, created_at)
           VALUES ('led-sale', 'var-sale', 'order_shipment', -2, 'order', 'ord-1', ?, '{}', ?)`
        )
        .bind(postCountTs, postCountTs),
    ]);

    // T=4000: 执行过账
    clock = 1710000004000;
    const result = await service.adjustInventory(st.id, { adjustedBy: 'admin-1' });
    expect(result.adjustedCount).toBe(2);
    expect(result.totalDelta).toBe(4); // |-2| + |-2|

    // 校验最终库存：var-recv = 13（保留了盘后 +5 入库），var-sale = 6（保留了盘后 -2 出库）
    const balRecv = await db
      .prepare("SELECT on_hand FROM inventory_balances WHERE variant_id = 'var-recv'")
      .first();
    const balSale = await db
      .prepare("SELECT on_hand FROM inventory_balances WHERE variant_id = 'var-sale'")
      .first();
    expect(balRecv.on_hand).toBe(13);
    expect(balSale.on_hand).toBe(6);

    // 校验终态与 stocktake_adjusted Outbox 同批落库
    const outboxEvent = await db
      .prepare("SELECT event_type, aggregate_id, payload_json FROM domain_outbox WHERE aggregate_id = ?")
      .bind(st.id)
      .first();
    expect(outboxEvent?.event_type).toBe('stocktake_adjusted');
    const payload = JSON.parse(outboxEvent.payload_json);
    expect(payload.product_ids).toEqual(['prod-st']);
    expect(payload.variant_ids.sort()).toEqual(['var-recv', 'var-sale']);

    const consumerJob = await db
      .prepare('SELECT consumer_name, status FROM outbox_consumer_jobs WHERE event_id = (SELECT id FROM domain_outbox WHERE aggregate_id = ?)')
      .bind(st.id)
      .first();
    expect(consumerJob).toEqual({ consumer_name: 'cache', status: 'pending' });
  });

  it('does not skip difference === 0 items when pre-count stock drifted below snapshot', async () => {
    const db = createTestDb();
    await seedProductAndVariants(db, [{ id: 'var-zero-diff', stock: 10 }]);

    let clock = 1710000010000;
    const service = new StocktakeService(db, { now: () => clock });
    const st = await service.create({ createdBy: 'admin-1' });
    const detail = await service.findById(st.id);
    const item = detail.items[0];

    // 建单后、实盘前系统扣减了 3 件（账面 7），但货架实物仍有 10 件
    const preCountTs = 1710000015000;
    await db.batch([
      db.prepare("UPDATE product_variants SET stock_quantity = 7 WHERE id = 'var-zero-diff'"),
      db.prepare("UPDATE inventory_balances SET on_hand = 7, available = 7 WHERE variant_id = 'var-zero-diff'"),
      db
        .prepare(
          `INSERT INTO inventory_ledger (id, variant_id, event_type, quantity_delta, reference_type, reference_id, occurred_at, metadata, created_at)
           VALUES ('led-pre', 'var-zero-diff', 'order_shipment', -3, 'order', 'ord-pre', ?, '{}', ?)`
        )
        .bind(preCountTs, preCountTs),
    ]);

    // T=20000: 实盘录入 10（相对建单快照 10，difference === 0！）
    clock = 1710000020000;
    await service.updateItems(st.id, [{ itemId: item.id, actualQty: 10 }]);

    // T=30000: 过账不应因 difference === 0 漏算，应补回 +3 使账面回到 10
    clock = 1710000030000;
    const result = await service.adjustInventory(st.id, { adjustedBy: 'admin-1' });
    expect(result.adjustedCount).toBe(1);
    expect(result.totalDelta).toBe(3);

    const bal = await db
      .prepare("SELECT on_hand FROM inventory_balances WHERE variant_id = 'var-zero-diff'")
      .first();
    expect(bal.on_hand).toBe(10);
  });

  it('guards product_variants.stock_quantity and rolls back 409 when balance row is absent and stock drifts mid-adjust', async () => {
    const db = createTestDb();
    await seedProductAndVariants(db, [{ id: 'var-nobal', stock: 7, createBalance: false }]);

    let clock = 1710000040000;
    const realInventory = new InventoryService(db);
    let injectedDrift = false;
    const racingInventory = {
      async buildMutationStatements(payload) {
        // 在读取基线之后、批处理提交之前模拟并发修改 product_variants.stock_quantity
        if (!injectedDrift) {
          injectedDrift = true;
          await db
            .prepare("UPDATE product_variants SET stock_quantity = 5 WHERE id = 'var-nobal'")
            .run();
        }
        return realInventory.buildMutationStatements(payload);
      },
      refreshProjections: (ids) => realInventory.refreshProjections(ids),
    };

    const service = new StocktakeService(db, {
      inventoryService: racingInventory,
      now: () => clock,
    });
    const st = await service.create({ createdBy: 'admin-1' });
    const detail = await service.findById(st.id);
    const item = detail.items[0];

    clock = 1710000045000;
    await service.updateItems(st.id, [{ itemId: item.id, actualQty: 9 }]);

    clock = 1710000050000;
    await expect(service.adjustInventory(st.id, { adjustedBy: 'admin-1' })).rejects.toThrow(
      ConflictError
    );

    // 确认基线守卫回滚了整个 batch：stock_quantity 仍是并发值 5，且明细 adjusted_at 仍为 NULL
    const pv = await db
      .prepare("SELECT stock_quantity FROM product_variants WHERE id = 'var-nobal'")
      .first();
    const row = await db
      .prepare('SELECT adjusted_at FROM stocktake_items WHERE id = ?')
      .bind(item.id)
      .first();
    expect(pv.stock_quantity).toBe(5);
    expect(row.adjusted_at).toBeNull();
  });

  it('holds adjusting_at isolation lock during multi-chunk create (>= 100 items) and clears it upon completion', async () => {
    const db = createTestDb();
    const manyVariants = Array.from({ length: 120 }, (_, i) => ({
      id: `var-bulk-${String(i).padStart(3, '0')}`,
      stock: 5,
    }));
    await seedProductAndVariants(db, manyVariants);

    const clock = 1710000060000;
    const service = new StocktakeService(db, { now: () => clock });
    let sawLockedDuringBatch = false;
    const origBatch = db.batch.bind(db);
    const batchSpy = vi.spyOn(db, 'batch').mockImplementation(async (stmts) => {
      if (!sawLockedDuringBatch) {
        const header = await db
          .prepare('SELECT id, status, adjusting_at FROM stocktakes ORDER BY created_at DESC LIMIT 1')
          .first();
        if (header?.adjusting_at === clock) {
          sawLockedDuringBatch = true;
          // 初始化锁持有期间并发取消必须被拒绝
          await expect(service.cancel(header.id)).rejects.toThrow(ConflictError);
        }
      }
      return origBatch(stmts);
    });

    const created = await service.create({ createdBy: 'admin-1', notes: 'bulk' });
    batchSpy.mockRestore();

    expect(sawLockedDuringBatch).toBe(true);
    expect(created.itemCount).toBe(120);

    const finalHeader = await db
      .prepare('SELECT status, adjusting_at FROM stocktakes WHERE id = ?')
      .bind(created.id)
      .first();
    expect(finalHeader).toEqual({ status: 'draft', adjusting_at: null });
  });

  it('route enforces non-negative actualQty (400), Idempotency-Key on adjust, replay, and full cache scope invalidation', async () => {
    const db = createTestDb();
    await seedProductAndVariants(db, [{ id: 'var-route', stock: 10 }]);

    const kvPuts = [];
    const env = {
      DB: db,
      ALLOW_MISSING_IDEMPOTENCY_KEY: 'false',
      KV: {
        get: vi.fn(async () => null),
        put: vi.fn(async (key, value) => {
          kvPuts.push({ key, value });
        }),
      },
    };

    const waitUntilPromises = [];
    const executionCtx = {
      waitUntil: vi.fn((promise) => {
        waitUntilPromises.push(promise);
      }),
    };

    const app = new Hono();
    app.onError(errorHandler);
    app.use('*', async (c, next) => {
      c.set('user', { id: 'admin-route', role: 'admin', permissions: ['admin:full'] });
      await next();
    });
    app.route('/api/manage/stocktakes', stocktakesApp);

    // 1. 创建盘点单
    const createRes = await app.request(
      'http://localhost/api/manage/stocktakes',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ notes: 'route test' }),
      },
      env
    );
    expect(createRes.status).toBe(201);
    const created = await createRes.json();
    const stocktakeId = created.data.id;

    const detailRes = await app.request(
      `http://localhost/api/manage/stocktakes/${stocktakeId}`,
      { method: 'GET' },
      env
    );
    const detailJson = await detailRes.json();
    const itemId = detailJson.data.items[0].id;

    // 2. 负实盘数必须在 Zod 层拦截返回 400（不撞 D1 CHECK 500）
    const negRes = await app.request(
      `http://localhost/api/manage/stocktakes/${stocktakeId}/items`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: [{ itemId, actualQty: -1 }] }),
      },
      env
    );
    expect(negRes.status).toBe(400);

    // 3. 录入合法实盘数量 12（+2）
    const updRes = await app.request(
      `http://localhost/api/manage/stocktakes/${stocktakeId}/items`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: [{ itemId, actualQty: 12 }] }),
      },
      env
    );
    expect(updRes.status).toBe(200);

    // 4. 缺少 Idempotency-Key 必须被拒绝（400）
    const noKeyRes = await app.request(
      `http://localhost/api/manage/stocktakes/${stocktakeId}/adjust`,
      { method: 'POST' },
      env
    );
    expect(noKeyRes.status).toBe(400);

    // 5. 携带 Idempotency-Key 执行调整并验证全表面缓存代际递增
    kvPuts.length = 0;
    const adjRes1 = await app.request(
      `http://localhost/api/manage/stocktakes/${stocktakeId}/adjust`,
      {
        method: 'POST',
        headers: { 'Idempotency-Key': 'st-adj-key-1' },
      },
      env,
      executionCtx
    );
    expect(adjRes1.status).toBe(200);
    await Promise.allSettled(waitUntilPromises);
    const adjJson1 = await adjRes1.json();
    expect(adjJson1.data.adjustedCount).toBe(1);
    expect(adjJson1.data.totalDelta).toBe(2);

    const bumpedKeys = kvPuts.map((p) => p.key);
    for (const scope of [
      CACHE_SCOPES.MANAGE_STOCKTAKES,
      CACHE_SCOPES.MANAGE_INVENTORY_DASHBOARD,
      CACHE_SCOPES.MANAGE_GOODS_OVERVIEW,
      CACHE_SCOPES.MANAGE_PURCHASE_ORDERS,
      CACHE_SCOPES.MANAGE_PRODUCTS,
      CACHE_SCOPES.SALES_PRODUCTS,
    ]) {
      expect(bumpedKeys).toContain(`cache:gen:${scope}`);
    }

    // 6. 相同 Idempotency-Key 重试直接精准回放，不重复调整库存
    const adjRes2 = await app.request(
      `http://localhost/api/manage/stocktakes/${stocktakeId}/adjust`,
      {
        method: 'POST',
        headers: { 'Idempotency-Key': 'st-adj-key-1' },
      },
      env
    );
    expect(adjRes2.status).toBe(200);
    expect(await adjRes2.json()).toEqual(adjJson1);

    const bal = await db
      .prepare("SELECT on_hand FROM inventory_balances WHERE variant_id = 'var-route'")
      .first();
    expect(bal.on_hand).toBe(12);
  });

  it('ignores post-count reservation_hold and reservation_release ledger entries when computing watermark (P0 INV-06)', async () => {
    const db = createTestDb();
    await seedProductAndVariants(db, [
      { id: 'var-res-hold', stock: 10 },
      { id: 'var-res-rel', stock: 10 },
    ]);

    let clock = 1710000100000;
    const service = new StocktakeService(db, { now: () => clock });
    const st = await service.create({ createdBy: 'admin-1', notes: 'reservation filter' });
    const detail = await service.findById(st.id);
    const holdItem = detail.items.find((i) => i.variantId === 'var-res-hold');
    const relItem = detail.items.find((i) => i.variantId === 'var-res-rel');

    // T=101000: 实盘两项均账实相符（10 件）
    clock = 1710000101000;
    await service.updateItems(st.id, [
      { itemId: holdItem.id, actualQty: 10 },
      { itemId: relItem.id, actualQty: 10 },
    ]);

    // T=102000: 盘点后分别发生订单确认预留（reservation_hold +5）与取消释放（reservation_release -5）
    // 这些流水只改变 reserved，绝不改变实物 on_hand
    const postTs = 1710000102000;
    await db.batch([
      db
        .prepare(
          `INSERT INTO inventory_ledger (id, variant_id, event_type, quantity_delta, reference_type, reference_id, occurred_at, metadata, created_at)
           VALUES ('led-hold', 'var-res-hold', 'reservation_hold', 5, 'order', 'ord-hold', ?, '{}', ?)`
        )
        .bind(postTs, postTs),
      db
        .prepare(
          `INSERT INTO inventory_ledger (id, variant_id, event_type, quantity_delta, reference_type, reference_id, occurred_at, metadata, created_at)
           VALUES ('led-rel', 'var-res-rel', 'reservation_release', -5, 'order', 'ord-rel', ?, '{}', ?)`
        )
        .bind(postTs, postTs),
    ]);

    clock = 1710000103000;
    const result = await service.adjustInventory(st.id, { adjustedBy: 'admin-1' });
    expect(result.adjustedCount).toBe(2);
    expect(result.totalDelta).toBe(0);

    const balHold = await db
      .prepare("SELECT on_hand FROM inventory_balances WHERE variant_id = 'var-res-hold'")
      .first();
    const balRel = await db
      .prepare("SELECT on_hand FROM inventory_balances WHERE variant_id = 'var-res-rel'")
      .first();
    expect(balHold.on_hand).toBe(10);
    expect(balRel.on_hand).toBe(10);
  });

  it('partial stocktake_adjusted outbox reports total_delta of committed chunks only and commits inside each chunk batch (P2-1 / MEDIUM INV-06)', async () => {
    const db = createTestDb();
    // 15 个变体，每项调账语句组为 9 条 SQL（marker 2 + guard 2 + inventory 5），
    // P2-1 多块提交每块预留 2 条 chunk-level Outbox 语句（上限 98）：
    // 第 1 块装 10 项（90 + 2 = 92 条语句，同 batch 原子写 Outbox），第 2 块装剩余 5 项（45 + 2 = 47 条语句）。
    const variants = Array.from({ length: 15 }, (_, idx) => ({
      id: `var-part-${String(idx + 1).padStart(2, '0')}`,
      stock: 10,
    }));
    await seedProductAndVariants(db, variants);

    let clock = 1710000200000;
    const service = new StocktakeService(db, { now: () => clock });
    const st = await service.create({ createdBy: 'admin-1', notes: 'partial delta test' });
    const detail = await service.findById(st.id);

    // 每项实盘 11（差额 +1），第 1 块 10 项差额和 = 10，第 2 块 5 项差额和 = 5
    clock = 1710000201000;
    await service.updateItems(
      st.id,
      detail.items.map((item) => ({ itemId: item.id, actualQty: 11 }))
    );

    // 拦截第 2 个调账块抛错（第 1 块 10 项已随同块原子写入 Outbox，第 2 块模拟基线漂移失败）
    const origBatch = db.batch.bind(db);
    let adjustBatchCalls = 0;
    const batchSpy = vi.spyOn(db, 'batch').mockImplementation(async (stmts) => {
      adjustBatchCalls += 1;
      if (adjustBatchCalls === 2) {
        throw new Error('D1_ERROR: malformed json');
      }
      return origBatch(stmts);
    });

    clock = 1710000202000;
    await expect(service.adjustInventory(st.id, { adjustedBy: 'admin-1' })).rejects.toThrow(
      ConflictError
    );
    batchSpy.mockRestore();

    // 验证仅第 1 块自身产生了 1 条事务性 partial Outbox（无 catch 重复补发）
    const outboxRows = await db
      .prepare(
        "SELECT payload_json FROM domain_outbox WHERE event_type = 'stocktake_adjusted' AND aggregate_id = ? ORDER BY created_at DESC"
      )
      .bind(st.id)
      .all();
    expect(outboxRows.results).toHaveLength(1);
    const partialEvent = outboxRows.results[0];
    expect(partialEvent).toBeTruthy();
    const payload = JSON.parse(partialEvent.payload_json);
    expect(payload.partial).toBe(true);
    expect(payload.adjusted_count).toBe(10);
    expect(payload.variant_ids).toHaveLength(10);
    // 关键断言：total_delta 仅统计已提交的第 1 块（10），绝不混入未提交的第 2 块（+5 = 15）
    expect(payload.total_delta).toBe(10);
  });
});
