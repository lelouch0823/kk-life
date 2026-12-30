/**
 * S1 §2.2 / §2.3 专项测试：
 * - getOrderPayments（orders:manage）与 getOrderLogistics（orders:read）门店隔离、归档拦截、limit 20 与字段裁剪
 * - propose_transition_store_transfer（orders:manage + stores:read）基于真实 SQLite + StoreInventoryService
 *   验证调出仓/调入仓角色归属、四态状态机、真实库存扣减/增加/回补、并发幂等、取消原因、审计与 module_refresh('stores')
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRealSqliteD1 } from '../../../test/helpers/real-sqlite-d1.js';
import { executeAITool } from '../../utils/ai-tool-executor.js';
import { createActionOrchestrator, createAIActionService } from '../action-service.js';
import { createActionSubmitters } from '../action-submitters.js';
import { StoreInventoryService } from '../../services/StoreInventoryService.js';
import { StoreRepository } from '../../repositories/StoreRepository.js';

const CRYPTO_KEY = 's1-transfer-transition-test-key-0123456789abcdef';
let openDbs = [];

beforeEach(() => {
  openDbs = [];
});

afterEach(() => {
  while (openDbs.length > 0) {
    try {
      openDbs.pop().close();
    } catch {
      // ignore
    }
  }
  vi.restoreAllMocks();
});

function makeDb() {
  const db = createRealSqliteD1();
  openDbs.push(db);
  return db;
}

const SM_A = {
  id: 'sm-a-id',
  name: '店长A',
  role: 'store_manager',
  assignments: [{ role: 'store_manager', scope_type: 'store', scope_id: 'store-A' }],
};

describe('S1 §2.2 订单收付款与物流只读工具', () => {
  it('getOrderPayments 返回汇总与最多 20 条流水，拦截跨店/归档/无权限', async () => {
    const manyPayments = Array.from({ length: 25 }, (_, i) => ({
      id: `pay-${i}`,
      amount: 10,
      type: 'payment',
      method: 'wechat',
      referenceNo: `REF-${i}`,
      notes: '货款',
      receivedAt: 1700000000000 + i,
    }));
    const paymentRepo = {
      findByOrder: vi.fn().mockResolvedValue(manyPayments),
      getPaymentSummary: vi.fn().mockResolvedValue({ paid: 100, refunded: 20, netPaid: 80 }),
      getOrderAmount: vi.fn().mockResolvedValue(120),
    };
    const orderRepo = {
      findActiveById: vi.fn().mockResolvedValue({
        id: 'ord-1',
        orderNo: 'ORD-S1-1',
        storeId: 'store-A',
        archived_at: null,
      }),
    };
    const repos = { orderRepo, paymentRepo, authzUser: SM_A };

    const ok = await executeAITool('getOrderPayments', { id: 'ord-1' }, repos);
    expect(ok.error).toBeUndefined();
    expect(ok.summary).toEqual({
      orderAmount: 120,
      totalPaid: 80,
      paid: 100,
      refunded: 20,
      outstanding: 40,
    });
    expect(paymentRepo.findByOrder).toHaveBeenCalledWith('ord-1', { limit: 20 });
    expect(ok.payments).toHaveLength(20);

    // 跨店拒绝且不查询资金表
    orderRepo.findActiveById.mockResolvedValueOnce({
      id: 'ord-2',
      storeId: 'store-B',
      archived_at: null,
    });
    const cross = await executeAITool('getOrderPayments', { id: 'ord-2' }, repos);
    expect(cross.error).toBe(true);
    expect(paymentRepo.getPaymentSummary).toHaveBeenCalledTimes(1);

    // 已归档拒绝
    orderRepo.findActiveById.mockResolvedValueOnce({
      id: 'ord-3',
      storeId: 'store-A',
      archived_at: 1700000000000,
    });
    const archived = await executeAITool('getOrderPayments', { id: 'ord-3' }, repos);
    expect(archived.error).toBe(true);

    // 仅有 orders:read 的账号（viewer 或直授 orders:read 的 store 用户无 orders:manage）无权调用
    const viewerOnly = await executeAITool(
      'getOrderPayments',
      { id: 'ord-1' },
      {
        orderRepo,
        paymentRepo,
        authzUser: {
          id: 'v1',
          role: 'viewer',
          assignments: [{ role: 'viewer', scope_type: 'global' }],
        },
      }
    );
    expect(viewerOnly).toEqual({ error: true, message: 'AI tool permission denied' });
  });

  it('getOrderLogistics 按 orders:read 放行本店，限制 20 条轨迹并标注 isMock，拦截跨店与归档', async () => {
    const orderRepo = {
      findActiveById: vi.fn().mockResolvedValue({
        id: 'ord-1',
        orderNo: 'ORD-LOG-1',
        storeId: 'store-A',
        archived_at: null,
        trackingNo: 'SF123456789',
        carrier: 'sf',
      }),
    };
    const logisticsService = {
      queryTracking: vi.fn().mockResolvedValue({
        trackingNo: 'SF123456789',
        carrier: 'sf',
        status: 'in_transit',
        isMock: true,
        events: Array.from({ length: 25 }, (_, i) => ({
          status: 'in_transit',
          statusText: '运输中',
          description: `节点 ${i}`,
          location: '中转中心',
          timestamp: new Date(1700000000000 + i * 1000).toISOString(),
        })),
      }),
    };
    // SM_A 具备 orders:read（store-A）
    const res = await executeAITool(
      'getOrderLogistics',
      { id: 'ord-1' },
      { orderRepo, logisticsService, authzUser: SM_A }
    );
    expect(res.error).toBeUndefined();
    expect(res.trackingNo).toBe('SF123456789');
    expect(res.carrier).toBe('sf');
    expect(res.isMock).toBe(true);
    expect(res.events).toHaveLength(20);
    expect(logisticsService.queryTracking).toHaveBeenCalledWith('SF123456789', 'sf');

    // 跨店拒绝
    orderRepo.findActiveById.mockResolvedValueOnce({
      id: 'ord-x',
      storeId: 'store-B',
      archived_at: null,
      trackingNo: 'SF99',
    });
    const cross = await executeAITool(
      'getOrderLogistics',
      { id: 'ord-x' },
      { orderRepo, logisticsService, authzUser: SM_A }
    );
    expect(cross.error).toBe(true);
    expect(logisticsService.queryTracking).toHaveBeenCalledTimes(1);

    // 归档拒绝
    orderRepo.findActiveById.mockResolvedValueOnce({
      id: 'ord-z',
      storeId: 'store-A',
      archived_at: 123,
      trackingNo: 'SF98',
    });
    const archived = await executeAITool(
      'getOrderLogistics',
      { id: 'ord-z' },
      { orderRepo, logisticsService, authzUser: SM_A }
    );
    expect(archived.error).toBe(true);

    // 无运单号时优雅返回 hasTracking=false，不调用外部查询
    orderRepo.findActiveById.mockResolvedValueOnce({
      id: 'ord-n',
      storeId: 'store-A',
      archived_at: null,
      currentData: {},
    });
    const noTracking = await executeAITool(
      'getOrderLogistics',
      { id: 'ord-n' },
      { orderRepo, logisticsService, authzUser: SM_A }
    );
    expect(noTracking.hasTracking).toBe(false);
    expect(noTracking.events).toEqual([]);
  });
});

describe('S1 §2.3 门店调拨审批流四态提案与提交（真实 SQLite 库存与状态机）', () => {
  async function seedTransferWorld() {
    const db = makeDb();
    const ts = Date.now();
    await db
      .prepare(
        `INSERT INTO products (id, name, spu, created_at, updated_at) VALUES ('p-trf', '羊毛衫', 'SPU-TRF', ?, ?)`
      )
      .bind(ts, ts)
      .run();
    await db
      .prepare(
        `INSERT INTO product_variants (id, product_id, sku, price, stock_quantity, status, created_at, updated_at)
         VALUES ('var-trf-1', 'p-trf', 'SKU-TRF-1', 399, 100, 'active', ?, ?)`
      )
      .bind(ts, ts)
      .run();

    const storeRepo = new StoreRepository(db);
    const storeA = await storeRepo.create({
      code: 'TRA',
      name: '调出店A',
      isActive: true,
      hasLocalInventory: true,
    });
    const storeB = await storeRepo.create({
      code: 'TRB',
      name: '调入店B',
      isActive: true,
      hasLocalInventory: true,
    });
    const storeC = await storeRepo.create({
      code: 'TRC',
      name: '无关店C',
      isActive: true,
      hasLocalInventory: true,
    });

    const service = new StoreInventoryService(db);
    const globalOpt = { scope: { mode: 'global', storeIds: [] }, actor: { id: 'admin-1' } };
    await service.adjustStoreInventory(
      storeA.id,
      'var-trf-1',
      { mode: 'set', quantity: 30 },
      globalOpt
    );
    await service.adjustStoreInventory(
      storeB.id,
      'var-trf-1',
      { mode: 'set', quantity: 2 },
      globalOpt
    );

    const userA = {
      id: `user-${storeA.id}`,
      name: '店长A',
      role: 'store_manager',
      assignments: [{ role: 'store_manager', scope_type: 'store', scope_id: storeA.id }],
    };
    const userB = {
      id: `user-${storeB.id}`,
      name: '店长B',
      role: 'store_manager',
      assignments: [{ role: 'store_manager', scope_type: 'store', scope_id: storeB.id }],
    };

    return { db, service, storeA, storeB, storeC, userA, userB };
  }

  const getBalance = async (service, storeId) => service.getLocalStockBalance(storeId, 'var-trf-1');

  it('approve → dispatch → receive 全链路角色归属、真实库存增减、提案不落库与预览字段完整', async () => {
    const { db, service, storeA, storeB, userA, userB } = await seedTransferWorld();
    const env = { DB: db, ACTION_SLOT_ENCRYPTION_KEY: CRYPTO_KEY };
    const globalScope = { mode: 'global', storeIds: [] };
    const transfer = await service.createTransfer(
      {
        fromStoreId: storeA.id,
        toStoreId: storeB.id,
        variantId: 'var-trf-1',
        quantity: 5,
        note: '补货',
      },
      { actor: { id: userB.id }, scope: globalScope }
    );
    expect(await getBalance(service, storeA.id)).toBe(30);
    expect(await getBalance(service, storeB.id)).toBe(2);

    const runTool = (args, user) =>
      executeAITool('propose_transition_store_transfer', args, {
        storeInventoryService: service,
        env,
        authzUser: user,
      });

    // 1) approve：调入方 B 无权审批；调出方 A 可按调拨单号 + 中文“审批通过”提案
    const wrongApprove = await runTool(
      { transferId: transfer.transferNo, action: '审批通过' },
      userB
    );
    expect(wrongApprove.error).toBe(true);
    expect(wrongApprove.proposalRejected).toBe(true);

    const pApprove = await runTool({ transferId: transfer.transferNo, action: '审批' }, userA);
    expect(pApprove.kind).toBe('action_preview');
    expect(pApprove.payload.summary.transferNo).toBe(transfer.transferNo);
    expect(pApprove.payload.summary.routeLabel).toContain('调出店A');
    expect(pApprove.payload.summary.routeLabel).toContain('调入店B');
    expect(pApprove.payload.summary.statusFlow).toBe('待审批 → 已审批');
    expect(pApprove.payload.summary.inventoryImpact).toContain('暂不立即变更');
    // 提案后业务表仍为 requested
    expect((await service.getTransferById(transfer.id)).status).toBe('requested');

    const confirm = async (user, sessionId) =>
      createActionOrchestrator({ env, user, repos: { storeInventoryService: service } }).advance({
        userId: user.id,
        user,
        text: '确认',
        confirmation: true,
        sessionId,
      });

    const cApprove = await confirm(userA, pApprove.payload.sessionId);
    expect(cApprove.kind).toBe('action_submitted');
    expect(cApprove.payload.successMessage).toContain('审批通过');
    expect((await service.getTransferById(transfer.id)).status).toBe('approved');
    expect(await getBalance(service, storeA.id)).toBe(30); // approve 不扣现货

    // 2) dispatch：非调出方 B 拒绝；调出方 A 确认后现货 30 → 25
    const wrongDispatch = await runTool({ transferId: transfer.id, action: 'dispatch' }, userB);
    expect(wrongDispatch.proposalRejected).toBe(true);

    const pDispatch = await runTool({ transferId: transfer.id, action: '发货' }, userA);
    expect(pDispatch.kind).toBe('action_preview');
    expect(pDispatch.payload.summary.inventoryImpact).toContain('扣减调出仓现货 5 件');
    const cDispatch = await confirm(userA, pDispatch.payload.sessionId);
    expect(cDispatch.kind).toBe('action_submitted');
    expect((await service.getTransferById(transfer.id)).status).toBe('in_transit');
    expect(await getBalance(service, storeA.id)).toBe(25);

    // 3) receive：调出方 A 无权签收；调入方 B 确认签收后调入仓现货 2 → 7
    const wrongReceive = await runTool({ transferId: transfer.id, action: '签收' }, userA);
    expect(wrongReceive.proposalRejected).toBe(true);

    const pReceive = await runTool({ transferId: transfer.id, action: '签收' }, userB);
    expect(pReceive.kind).toBe('action_preview');
    expect(pReceive.payload.summary.inventoryImpact).toContain('增加调入仓现货 5 件');
    const cReceive = await confirm(userB, pReceive.payload.sessionId);
    expect(cReceive.kind).toBe('action_submitted');
    expect((await service.getTransferById(transfer.id)).status).toBe('received');
    expect(await getBalance(service, storeB.id)).toBe(7);
    expect(await getBalance(service, storeA.id)).toBe(25);

    // 4) 已 received 再 cancel / 再 receive：预检直接拒绝非法状态迁移
    const illegalCancel = await runTool({ transferId: transfer.id, action: 'cancel' }, userB);
    expect(illegalCancel.error).toBe(true);
    expect(illegalCancel.proposalRejected).toBe(true);
    const illegalReceive = await runTool({ transferId: transfer.id, action: 'receive' }, userB);
    expect(illegalReceive.proposalRejected).toBe(true);
  });

  it('在途取消回补调出仓库存、纯他店调拨拦截、同幂等键重放不重复扣减与并发第二笔 409 拦截', async () => {
    const { db, service, storeA, storeB, storeC, userA, userB } = await seedTransferWorld();
    const env = { DB: db, ACTION_SLOT_ENCRYPTION_KEY: CRYPTO_KEY };
    const globalScope = { mode: 'global', storeIds: [] };

    // A) 无关第三方店长的跨店对敲与 IDOR 查询拒绝（storeC 与 storeB 均不在 userA 管辖内时组合成 storeC→storeB）
    const foreignTransfer = await service.createTransfer(
      { fromStoreId: storeC.id, toStoreId: storeB.id, variantId: 'var-trf-1', quantity: 1 },
      { actor: { id: userB.id }, scope: globalScope }
    );
    const foreignProposal = await executeAITool(
      'propose_transition_store_transfer',
      { transferId: foreignTransfer.id, action: 'approve' },
      { storeInventoryService: service, env, authzUser: userA }
    );
    expect(foreignProposal.error).toBe(true);
    expect(foreignProposal.proposalRejected).toBe(true);
    expect(JSON.stringify(foreignProposal)).not.toContain('无关店C');

    // B) dispatch 幂等重放：同一 idempotencyKey 确认两次只扣一次调出库存
    const tIdem = await service.createTransfer(
      { fromStoreId: storeA.id, toStoreId: storeB.id, variantId: 'var-trf-1', quantity: 4 },
      { actor: { id: userA.id }, scope: globalScope }
    );
    const submitters = createActionSubmitters({ db, storeInventoryService: service });
    const beforeIdem = await getBalance(service, storeA.id);
    const meta = {
      idempotencyKey: 'idem-trf-dispatch-1',
      sessionId: 'sess-trf-idem-1',
      user: { ...userA, role: 'admin', assignments: [{ role: 'admin', scope_type: 'global' }] },
      userId: userA.id,
    };
    const once = await submitters.transition_store_transfer(
      { transferId: tIdem.id, action: 'dispatch' },
      meta
    );
    const replay = await submitters.transition_store_transfer(
      { transferId: tIdem.id, action: 'dispatch' },
      meta
    );
    expect(once.label).toBe(replay.label);
    expect(await getBalance(service, storeA.id)).toBe(beforeIdem - 4);
    expect((await service.getTransferById(tIdem.id)).status).toBe('in_transit');

    // C) 在途取消：由调出方发起 cancel 并附原因 → 现货回补 4 件回 storeA
    const pCancelInflight = await executeAITool(
      'propose_transition_store_transfer',
      { transferId: tIdem.transferNo, action: 'cancel', cancelReason: '客户临时取消提货' },
      { storeInventoryService: service, env, authzUser: userA }
    );
    expect(pCancelInflight.kind).toBe('action_preview');
    expect(pCancelInflight.payload.summary.cancelReason).toBe('客户临时取消提货');
    expect(pCancelInflight.payload.summary.inventoryImpact).toContain('回补调出仓现货 4 件');
    const cancelTurn = await createActionOrchestrator({
      env,
      user: userA,
      repos: { storeInventoryService: service },
    }).advance({
      userId: userA.id,
      user: userA,
      text: '确认',
      confirmation: true,
      sessionId: pCancelInflight.payload.sessionId,
    });
    expect(cancelTurn.kind).toBe('action_submitted');
    expect(await getBalance(service, storeA.id)).toBe(beforeIdem); // 已回补
    expect((await service.getTransferById(tIdem.id)).status).toBe('cancelled');
    expect((await service.getTransferById(tIdem.id)).cancelReason).toBe('客户临时取消提货');

    // D) 并发 409：两个不同用户对同一 requested 调拨单同时发起 approve 草稿，第一笔提交成功，第二笔抛 409 且业务表不被覆盖
    const tRace = await service.createTransfer(
      { fromStoreId: storeA.id, toStoreId: storeB.id, variantId: 'var-trf-1', quantity: 1 },
      { actor: { id: userA.id }, scope: globalScope }
    );
    const admin1 = {
      id: 'admin-race-1',
      role: 'admin',
      assignments: [{ role: 'admin', scope_type: 'global', scope_id: '*' }],
    };
    const admin2 = {
      id: 'admin-race-2',
      role: 'admin',
      assignments: [{ role: 'admin', scope_type: 'global', scope_id: '*' }],
    };
    const pr1 = await executeAITool(
      'propose_transition_store_transfer',
      { transferId: tRace.id, action: 'approve' },
      { storeInventoryService: service, env, authzUser: admin1 }
    );
    const pr2 = await executeAITool(
      'propose_transition_store_transfer',
      { transferId: tRace.id, action: 'approve' },
      { storeInventoryService: service, env, authzUser: admin2 }
    );
    expect(pr1.kind).toBe('action_preview');
    expect(pr2.kind).toBe('action_preview');

    const orch1 = createActionOrchestrator({
      env,
      user: admin1,
      repos: { storeInventoryService: service },
    });
    const orch2 = createActionOrchestrator({
      env,
      user: admin2,
      repos: { storeInventoryService: service },
    });
    const r1 = await orch1.advance({
      userId: admin1.id,
      user: admin1,
      text: '确认',
      confirmation: true,
      sessionId: pr1.payload.sessionId,
    });
    expect(r1.kind).toBe('action_submitted');
    const afterFirst = await service.getTransferById(tRace.id);
    expect(afterFirst.status).toBe('approved');

    await expect(
      orch2.advance({
        userId: admin2.id,
        user: admin2,
        text: '确认',
        confirmation: true,
        sessionId: pr2.payload.sessionId,
      })
    ).rejects.toMatchObject({ statusCode: 409 });
    const afterSecond = await service.getTransferById(tRace.id);
    expect(afterSecond.status).toBe('approved');
    expect(afterSecond.approvedBy).toBe(admin1.id); // 第二笔 409 未覆盖 approved_by

    // 不同 idempotencyKey 对已 in_transit 单据再 dispatch：底层原子 SQL 守卫拒绝，绝不重复扣减库存
    const stockAfterCancel = await getBalance(service, storeA.id);
    const tDispatchRace = await service.createTransfer(
      { fromStoreId: storeA.id, toStoreId: storeB.id, variantId: 'var-trf-1', quantity: 6 },
      { actor: { id: admin1.id }, scope: globalScope }
    );
    await expect(
      submitters.transition_store_transfer(
        { transferId: tDispatchRace.id, action: 'dispatch' },
        { ...meta, idempotencyKey: 'idem-dispatch-race-1', user: admin1, userId: admin1.id }
      )
    ).resolves.toBeTruthy();
    expect(await getBalance(service, storeA.id)).toBe(stockAfterCancel - 6);
    await expect(
      submitters.transition_store_transfer(
        { transferId: tDispatchRace.id, action: 'dispatch' },
        { ...meta, idempotencyKey: 'idem-dispatch-race-2', user: admin1, userId: admin1.id }
      )
    ).rejects.toThrow();
    expect(await getBalance(service, storeA.id)).toBe(stockAfterCancel - 6); // 不重复扣减
  });

  it('handleTurn 确认调拨审批后写入专属审计 ai.action.store_transfer.transition 与 module_refresh(stores)', async () => {
    const { db, service, storeA, storeB, userA } = await seedTransferWorld();
    const transfer = await service.createTransfer(
      { fromStoreId: storeA.id, toStoreId: storeB.id, variantId: 'var-trf-1', quantity: 2 },
      { actor: { id: userA.id }, scope: { mode: 'global', storeIds: [] } }
    );
    const env = { DB: db, ACTION_SLOT_ENCRYPTION_KEY: CRYPTO_KEY };
    const repos = { storeInventoryService: service };
    const pending = [];

    const proposal = await executeAITool(
      'propose_transition_store_transfer',
      { transferId: transfer.id, action: 'approve' },
      { ...repos, env, authzUser: userA }
    );
    const sessionId = proposal.payload.sessionId;

    const c = {
      env: { DB: db },
      req: { url: 'http://localhost/api/manage/ai/stream', method: 'POST', header: () => '' },
      executionCtx: {
        waitUntil: (p) => {
          const wrapped = Promise.resolve(p).catch(() => {});
          pending.push(wrapped);
        },
      },
    };
    const actionService = createAIActionService({
      createActionOrchestrator: (ctx) =>
        createActionOrchestrator({ ...ctx, repos: { ...(ctx.repos || {}), ...repos } }),
    });
    const result = await actionService.handleTurn({
      text: '确认',
      context: { actionSessionId: sessionId },
      user: userA,
      actionContext: {
        c,
        env: { DB: db, ACTION_SLOT_ENCRYPTION_KEY: CRYPTO_KEY },
        user: userA,
        sessionId,
        repos,
        createManagedOrder: vi.fn(),
        createManagedProduct: vi.fn(),
      },
    });
    await Promise.all(pending);

    expect(result.handled).toBe(true);
    expect(result.event?.type).toBe('action_submitted');
    expect(result.refreshEvent).toMatchObject({
      type: 'module_refresh',
      data: { module: 'stores' },
    });
    const auditRow = await db
      .prepare(
        `SELECT action, target_type, target_id FROM audit_logs WHERE action = 'ai.action.store_transfer.transition' LIMIT 1`
      )
      .first();
    expect(auditRow).toBeTruthy();
    expect(auditRow.target_id).toBe(transfer.id);
  });
});

describe('Phase2 复审回归 M1：调拨流转统一使用动作级 resolveActionScope(user, orders:manage)', () => {
  it('领域守卫与提交器传给 prepareTransitionTransferBatch / transitionTransfer 的 scope 均严格等于 orderScope', async () => {
    const { resolveActionScope } = await import('../../lib/hono/_shared/data-scope.js');
    const { validateStoreTransferTransitionSlots } = await import('../action-domain-guards.js');
    const { createActionSubmitters } = await import('../action-submitters.js');

    const user = {
      id: 'sm-m1-user',
      name: '店长A',
      role: 'store_manager',
      assignments: [{ role: 'store_manager', scope_type: 'store', scope_id: 'store-A' }],
    };
    const expectedOrderScope = resolveActionScope(user, 'orders:manage');
    expect(expectedOrderScope.mode).toBe('stores');

    const prepareTransitionTransferBatch = vi.fn().mockResolvedValue({ statements: [] });
    const transitionTransfer = vi.fn().mockResolvedValue({
      id: 'trf-m1',
      transferNo: 'TRF-M1',
      fromStoreId: 'store-A',
      toStoreId: 'store-B',
      status: 'approved',
      quantity: 2,
    });
    const storeInventoryService = {
      getTransferById: vi.fn().mockResolvedValue({
        id: 'trf-m1',
        transferNo: 'TRF-M1',
        fromStoreId: 'store-A',
        toStoreId: 'store-B',
        status: 'requested',
        quantity: 2,
        variantId: 'v-1',
      }),
      prepareTransitionTransferBatch,
      transitionTransfer,
    };

    const guard = await validateStoreTransferTransitionSlots(
      { transferId: 'trf-m1', action: 'approve' },
      { storeInventoryService, user }
    );
    expect(guard.payload.action).toBe('approve');
    expect(prepareTransitionTransferBatch).toHaveBeenCalledTimes(1);
    expect(prepareTransitionTransferBatch.mock.calls[0][2].scope).toEqual(expectedOrderScope);

    // 提交器验证：通过 runIdempotent 真实 command_idempotency 表执行一次提交
    const db = makeDb();
    const submitters = createActionSubmitters({
      db,
      storeInventoryService,
      storeRepo: null,
      variantRepo: null,
    });
    const res = await submitters.transition_store_transfer(
      { transferId: 'trf-m1', action: 'approve' },
      {
        idempotencyKey: 'test-m1-scope-key',
        userId: user.id,
        user,
        db,
      }
    );
    expect(res.id).toBe('trf-m1');
    expect(transitionTransfer).toHaveBeenCalledTimes(1);
    expect(transitionTransfer.mock.calls[0][2].scope).toEqual(expectedOrderScope);
  });
});
