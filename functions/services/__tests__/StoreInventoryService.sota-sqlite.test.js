import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { createRealSqliteD1 } from '../../../test/helpers/real-sqlite-d1.js';
import { StoreRepository } from '../../repositories/StoreRepository.js';
import { StoreInventoryService } from '../StoreInventoryService.js';
import storesApp from '../../lib/hono/routes/manage/stores.js';
import storeTransfersApp from '../../lib/hono/routes/manage/store-transfers.js';
import { errorHandler } from '../../lib/hono/middleware/errorHandler.js';
import { BadRequestError } from '../../lib/hono/errors.js';
import { resetCacheGenerationMemo } from '../../lib/hono/_shared/cache-generation.js';

const openDbs = [];

function createTestDb() {
  const db = createRealSqliteD1();
  openDbs.push(db);
  return db;
}

afterEach(() => {
  resetCacheGenerationMemo();
  while (openDbs.length > 0) {
    try {
      openDbs.pop().close();
    } catch {
      // ignore
    }
  }
});

async function seedVariant(db, variantId = 'var_sota_1') {
  const ts = 1710000000000;
  await db
    .prepare(
      `INSERT INTO products (id, name, spu, created_at, updated_at)
       VALUES ('prod_sota', 'SOTA 商品', 'SPU-SOTA', ?, ?)`
    )
    .bind(ts, ts)
    .run();
  await db
    .prepare(
      `INSERT INTO product_variants (id, product_id, sku, price, stock_quantity, status, created_at, updated_at)
       VALUES (?, 'prod_sota', 'SKU-SOTA-1', 500, 100, 'active', ?, ?)`
    )
    .bind(variantId, ts, ts)
    .run();
}

describe('StoreInventoryService SOTA real-SQLite regressions (INV-08)', () => {
  it('fails closed (visibilityMode=off, empty peerStores) when anchor store is inactive even if globalMode=exact_quantity', async () => {
    const db = createTestDb();
    await seedVariant(db);
    const storeRepo = new StoreRepository(db);
    const service = new StoreInventoryService(db);

    const storeA = await storeRepo.create({
      code: 'ST-A',
      name: '停用门店A',
      isActive: true,
      hasLocalInventory: true,
      allowCrossStoreInventoryView: false,
      shareInventoryToPeers: true,
    });
    const storeB = await storeRepo.create({
      code: 'ST-B',
      name: '兄弟门店B',
      isActive: true,
      hasLocalInventory: true,
      shareInventoryToPeers: true,
    });

    await service.setGlobalVisibilityMode('exact_quantity');
    await service.adjustStoreInventory(
      storeB.id,
      'var_sota_1',
      { mode: 'set', quantity: 9 },
      { scope: { mode: 'global', storeIds: [] }, actor: { id: 'admin-1' } }
    );

    // 停用门店 A（保留 allow_cross_store_inventory_view = 0）
    await storeRepo.update(storeA.id, { isActive: false });

    const visRestricted = await service.resolveVisibleStoreInventory(['var_sota_1'], {
      scope: { mode: 'stores', storeIds: [storeA.id] },
      activeStoreId: storeA.id,
    });
    expect(visRestricted.var_sota_1.visibilityMode).toBe('off');
    expect(visRestricted.var_sota_1.peerStores).toEqual([]);

    // 即使门店 A 原本继承全局（null）或开启跨店（true），停用后仍严格 Fail-Closed
    await storeRepo.update(storeA.id, { allowCrossStoreInventoryView: true });
    const visInherited = await service.resolveVisibleStoreInventory(['var_sota_1'], {
      scope: { mode: 'stores', storeIds: [storeA.id] },
      activeStoreId: storeA.id,
    });
    expect(visInherited.var_sota_1.visibilityMode).toBe('off');
    expect(visInherited.var_sota_1.peerStores).toEqual([]);

    // 停用门店禁止调整库存
    await expect(
      service.adjustStoreInventory(
        storeA.id,
        'var_sota_1',
        { mode: 'set', quantity: 3 },
        { scope: { mode: 'global', storeIds: [] }, actor: { id: 'admin-1' } }
      )
    ).rejects.toThrow(BadRequestError);
  });

  it('maintains strict ledger conservation SUM(quantity_delta) === on_hand across set, delta, dispatch, receive, and cancel restock', async () => {
    const db = createTestDb();
    await seedVariant(db);
    const storeRepo = new StoreRepository(db);
    const service = new StoreInventoryService(db);
    const globalCtx = { scope: { mode: 'global', storeIds: [] }, actor: { id: 'admin-1' } };

    const storeA = await storeRepo.create({
      code: 'LED-A',
      name: '台账门店A',
      isActive: true,
      hasLocalInventory: true,
    });
    const storeB = await storeRepo.create({
      code: 'LED-B',
      name: '台账门店B',
      isActive: true,
      hasLocalInventory: true,
    });

    // 1. manual_set (0 -> 10, delta +10), manual_set (10 -> 12, delta +2), manual_delta (+3 -> 15), manual_delta (-5 -> 10)
    await service.adjustStoreInventory(storeA.id, 'var_sota_1', { mode: 'set', quantity: 10 }, globalCtx);
    await service.adjustStoreInventory(storeA.id, 'var_sota_1', { mode: 'set', quantity: 12 }, globalCtx);
    await service.adjustStoreInventory(storeA.id, 'var_sota_1', { mode: 'delta', quantity: 3 }, globalCtx);
    await service.adjustStoreInventory(storeA.id, 'var_sota_1', { mode: 'delta', quantity: -5 }, globalCtx);

    // 2. 调拨 A -> B 数量 4：dispatch (A: 10->6) -> receive (B: 0->4)
    const trf1 = await service.createTransfer(
      { fromStoreId: storeA.id, toStoreId: storeB.id, variantId: 'var_sota_1', quantity: 4 },
      globalCtx
    );
    await service.transitionTransfer(trf1.id, 'dispatch', globalCtx);
    await service.transitionTransfer(trf1.id, 'receive', globalCtx);

    // 3. 调拨 A -> B 数量 2：dispatch (A: 6->4) -> cancel (A: 4->6)
    const trf2 = await service.createTransfer(
      { fromStoreId: storeA.id, toStoreId: storeB.id, variantId: 'var_sota_1', quantity: 2 },
      globalCtx
    );
    await service.transitionTransfer(trf2.id, 'dispatch', globalCtx);
    await service.transitionTransfer(trf2.id, 'cancel', { ...globalCtx, cancelReason: '测试退回' });

    // 4. 校验两家门店的 SUM(store_inventory_ledger.quantity_delta) === store_inventory_balances.on_hand
    for (const [storeId, expectedOnHand] of [
      [storeA.id, 6],
      [storeB.id, 4],
    ]) {
      const bal = await db
        .prepare('SELECT on_hand FROM store_inventory_balances WHERE store_id = ? AND variant_id = ?')
        .bind(storeId, 'var_sota_1')
        .first();
      const ledgerAgg = await db
        .prepare(
          'SELECT COALESCE(SUM(quantity_delta), 0) AS total_delta, COUNT(*) AS cnt FROM store_inventory_ledger WHERE store_id = ? AND variant_id = ?'
        )
        .bind(storeId, 'var_sota_1')
        .first();
      expect(bal.on_hand).toBe(expectedOnHand);
      expect(ledgerAgg.total_delta).toBe(expectedOnHand);
      expect(ledgerAgg.cnt).toBeGreaterThan(0);
    }

    // 5. 校验 5 种 event_type 全覆盖
    const { results: eventTypes = [] } = await db
      .prepare('SELECT DISTINCT event_type FROM store_inventory_ledger')
      .all();
    expect(eventTypes.map((r) => r.event_type).sort()).toEqual([
      'manual_delta',
      'manual_set',
      'transfer_cancel_restock',
      'transfer_dispatch',
      'transfer_receive',
    ]);

    // 6. 停用调入门店后 dispatch/receive 必须被拒绝
    const trf3 = await service.createTransfer(
      { fromStoreId: storeA.id, toStoreId: storeB.id, variantId: 'var_sota_1', quantity: 1 },
      globalCtx
    );
    await storeRepo.update(storeB.id, { isActive: false });
    await expect(service.transitionTransfer(trf3.id, 'dispatch', globalCtx)).rejects.toThrow(
      BadRequestError
    );
  });

  it('does not truncate listTransfers when regional manager scope covers 45 stores (>40)', async () => {
    const db = createTestDb();
    await seedVariant(db);
    const storeRepo = new StoreRepository(db);
    const service = new StoreInventoryService(db);

    const storeIds = [];
    for (let i = 1; i <= 45; i += 1) {
      const st = await storeRepo.create({
        code: `REG-${String(i).padStart(2, '0')}`,
        name: `区域门店 ${i}`,
        isActive: true,
        hasLocalInventory: true,
      });
      storeIds.push(st.id);
    }

    // 在第 44 -> 第 45 家门店间建调拨单（若按旧 .slice(0, 40) 会被静默丢失）
    const trf45 = await service.createTransfer(
      {
        fromStoreId: storeIds[43],
        toStoreId: storeIds[44],
        variantId: 'var_sota_1',
        quantity: 2,
        note: '第45店调拨',
      },
      { scope: { mode: 'global', storeIds: [] }, actor: { id: 'admin-1' } }
    );

    const listed = await service.listTransfers({
      scope: { mode: 'stores', storeIds },
      page: 1,
      limit: 50,
    });

    expect(listed.total).toBe(1);
    expect(listed.results).toHaveLength(1);
    expect(listed.results[0].id).toBe(trf45.id);
  });

  it('enforces Idempotency-Key on store inventory delta and transfer mutations without double deduction', async () => {
    const db = createTestDb();
    await seedVariant(db);
    const storeRepo = new StoreRepository(db);

    const storeA = await storeRepo.create({
      code: 'IDEM-A',
      name: '幂等门店A',
      isActive: true,
      hasLocalInventory: true,
    });
    const storeB = await storeRepo.create({
      code: 'IDEM-B',
      name: '幂等门店B',
      isActive: true,
      hasLocalInventory: true,
    });

    const env = {
      DB: db,
      ALLOW_MISSING_IDEMPOTENCY_KEY: 'false',
      KV: {
        get: vi.fn(async () => null),
        put: vi.fn(async () => {}),
      },
    };

    const app = new Hono();
    app.onError(errorHandler);
    app.use('*', async (c, next) => {
      c.set('user', { id: 'admin-idem', role: 'admin', permissions: ['admin:full'] });
      c.set('dataScope', { mode: 'global', storeIds: [] });
      await next();
    });
    app.route('/api/manage/stores', storesApp);
    app.route('/api/manage/store-transfers', storeTransfersApp);

    // 1. 缺 Idempotency-Key -> 400
    const missingKeyRes = await app.request(
      `http://localhost/api/manage/stores/${storeA.id}/inventory`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ variantId: 'var_sota_1', mode: 'set', quantity: 10 }),
      },
      env
    );
    expect(missingKeyRes.status).toBe(400);

    // 2. 初始化 10 件
    const setRes = await app.request(
      `http://localhost/api/manage/stores/${storeA.id}/inventory`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'idem-set-10',
        },
        body: JSON.stringify({ variantId: 'var_sota_1', mode: 'set', quantity: 10 }),
      },
      env
    );
    expect(setRes.status).toBe(200);

    // 3. 相同 Idempotency-Key 重试 delta: -3 两次，仅扣减一次（10 -> 7）
    const deltaReq = () =>
      app.request(
        `http://localhost/api/manage/stores/${storeA.id}/inventory`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': 'idem-delta-minus-3',
          },
          body: JSON.stringify({ variantId: 'var_sota_1', mode: 'delta', quantity: -3 }),
        },
        env
      );
    const d1 = await deltaReq();
    const d2 = await deltaReq();
    expect(d1.status).toBe(200);
    expect(d2.status).toBe(200);
    expect(await d1.json()).toEqual(await d2.json());

    const balA = await db
      .prepare('SELECT on_hand FROM store_inventory_balances WHERE store_id = ? AND variant_id = ?')
      .bind(storeA.id, 'var_sota_1')
      .first();
    expect(balA.on_hand).toBe(7);

    // 4. 同 Idempotency-Key 重试建调拨单仅创建 1 单，重试 dispatch 仅扣 1 次
    const createTrfReq = () =>
      app.request(
        'http://localhost/api/manage/store-transfers',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': 'idem-trf-create-1',
          },
          body: JSON.stringify({
            fromStoreId: storeA.id,
            toStoreId: storeB.id,
            variantId: 'var_sota_1',
            quantity: 2,
          }),
        },
        env
      );
    const t1 = await createTrfReq();
    const t2 = await createTrfReq();
    expect(t1.status).toBe(201);
    expect(t2.status).toBe(201);
    const trfBody1 = await t1.json();
    const trfBody2 = await t2.json();
    expect(trfBody1.data.id).toBe(trfBody2.data.id);

    const dispatchReq = () =>
      app.request(
        `http://localhost/api/manage/store-transfers/${trfBody1.data.id}/dispatch`,
        {
          method: 'POST',
          headers: { 'Idempotency-Key': 'idem-trf-dispatch-1' },
        },
        env
      );
    const disp1 = await dispatchReq();
    const disp2 = await dispatchReq();
    expect(disp1.status).toBe(200);
    expect(disp2.status).toBe(200);

    const balAAfterDisp = await db
      .prepare('SELECT on_hand FROM store_inventory_balances WHERE store_id = ? AND variant_id = ?')
      .bind(storeA.id, 'var_sota_1')
      .first();
    const ledgerSumA = await db
      .prepare(
        'SELECT COALESCE(SUM(quantity_delta), 0) AS total_delta FROM store_inventory_ledger WHERE store_id = ? AND variant_id = ?'
      )
      .bind(storeA.id, 'var_sota_1')
      .first();
    expect(balAAfterDisp.on_hand).toBe(5); // 10 - 3 - 2 = 5
    expect(ledgerSumA.total_delta).toBe(5);
  });
});
