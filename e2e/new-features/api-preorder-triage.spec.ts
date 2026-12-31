import { test, expect } from '@playwright/test';
import type { APIRequestContext } from '@playwright/test';
import { API, IDS, USERS, FIELD_KEYS, cnDateOffset } from './fixtures.mjs';
import {
  BASE_URL,
  createAdminSession,
  createSalesSession,
  d1All,
  d1Exec,
  drainOutbox,
  runSeed,
  uniqueKey,
  waitFor,
} from './api-helpers';

/**
 * 子任务 1（预订单双阶段智能预审）API 级真实集成测试
 * 前置：本地 wrangler pages dev 运行中；本文件 beforeAll 自动重置种子数据。
 */

let admin: APIRequestContext;
let buyer: APIRequestContext;
let manager: APIRequestContext;
let viewer: APIRequestContext;
let limitedBuyer: APIRequestContext;
let salesSz: APIRequestContext;
let salesBj: APIRequestContext;

test.beforeAll(async () => {
  runSeed();
  admin = await createAdminSession(USERS.admin);
  buyer = await createAdminSession(USERS.buyer);
  manager = await createAdminSession(USERS.managerSz);
  viewer = await createAdminSession(USERS.viewer);
  limitedBuyer = await createAdminSession(USERS.limitedBuyer);
  salesSz = await createSalesSession(USERS.salesSz);
  salesBj = await createSalesSession(USERS.salesBj);
});

test.afterAll(async () => {
  d1Exec(
    `UPDATE SystemSettings SET value='exact_quantity' WHERE "key"='${FIELD_KEYS.crossStoreVisibility}'`
  );
  await Promise.all(
    [admin, buyer, manager, viewer, limitedBuyer, salesSz, salesBj]
      .filter(Boolean)
      .map((c) => c.dispose())
  );
});

async function postSalesPrecheck(
  ctx: APIRequestContext,
  body: Record<string, unknown>
): Promise<{ status: number; json: any; text: string }> {
  const res = await ctx.post(API.salesPrecheck, { data: body });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status(), json, text };
}

test.describe('阶段一：销售提报确定性预检（软预警）', () => {
  test('exact_quantity 模式：跨店可调拨仅含共享门店、MOQ 建议、交期红线与零成本泄露', async () => {
    const d2 = cnDateOffset(2);
    const { status, json, text } = await postSalesPrecheck(salesSz, {
      storeId: 'seed-store-sz',
      deadline: d2,
      lines: [
        {
          key: 'k1',
          productId: IDS.prodBasic,
          variantId: IDS.varBasicM,
          quantity: 9,
          deadline: d2,
        },
      ],
    });
    expect(status).toBe(200);
    expect(json.success).toBe(true);
    const line = json.data.lines[0];
    // 跨店现货：仅 store-bj（share=1, active, allow_cross_store? 全局 exact 下对 sales-sz 生效），
    // 不含不共享的 store-sh、停用的 store-off、以及本店 store-sz
    expect(line.transfer).toMatchObject({
      status: 'available',
      visibilityMode: 'exact_quantity',
      peerStoreCount: 1,
      totalAvailableQty: 8,
    });
    expect(line.transfer.stores).toHaveLength(1);
    expect(line.transfer.stores[0]).toMatchObject({
      storeId: 'seed-store-bj',
      storeName: '北京朝阳店',
      inStock: true,
      onHand: 8,
    });
    expect(line.transfer.stores.map((s: any) => s.storeId)).not.toContain('seed-store-sh');
    expect(line.transfer.stores.map((s: any) => s.storeId)).not.toContain('seed-store-off');
    expect(line.transfer.stores.map((s: any) => s.storeId)).not.toContain('seed-store-sz');
    // MOQ 建议：9 → 24（moq=24, step=12, pack=12）
    expect(line.quantityRule).toMatchObject({
      status: 'warning',
      reasonCode: 'MOQ_STEP_PACK_MISMATCH',
      moq: 24,
      orderStep: 12,
      packSize: 12,
      requestedQuantity: 9,
      suggestedQuantity: 24,
      constraintsFeasible: true,
    });
    // 交期：剩余 2 天 < 前置期 7 天 → 红线
    expect(line.deadline).toMatchObject({
      status: 'redline',
      remainingDays: 2,
      leadTimeDays: 7,
      leadTimeSource: 'setting',
      reasonCode: 'INSUFFICIENT_LEAD_TIME',
    });
    expect(json.data.summary).toMatchObject({
      totalLines: 1,
      totalInputLines: 1,
      truncated: false,
      warningCount: 1,
      redlineCount: 1,
      transferableLineCount: 1,
      moqWarningCount: 1,
      deadlineWarningCount: 1,
      maxSeverity: 'redline',
      hasWarnings: true,
    });
    // 零成本/供应商泄露红线（深层响应字符串）
    expect(text).not.toMatch(
      /cost_price|purchasePrice|lastPurchasePrice|supplierName|unitCost|costPrice/i
    );
    expect(text).not.toContain('135');
    expect(text).not.toContain('120');
  });

  test('合规数量与充裕交期、交期 warning 边界及非法交期 INVALID_DEADLINE', async () => {
    const ok = await postSalesPrecheck(salesSz, {
      storeId: 'seed-store-sz',
      lines: [{ key: 'ok', variantId: IDS.varBasicM, quantity: 24, deadline: cnDateOffset(30) }],
    });
    expect(ok.status).toBe(200);
    expect(ok.json.data.lines[0].quantityRule.status).toBe('ok');
    expect(ok.json.data.lines[0].deadline.status).toBe('ok');
    expect(ok.json.data.summary.maxSeverity).toBe('ok');

    const warn = await postSalesPrecheck(salesSz, {
      storeId: 'seed-store-sz',
      lines: [{ key: 'warn', variantId: IDS.varBasicM, quantity: 36, deadline: cnDateOffset(9) }],
    });
    expect(warn.status).toBe(200);
    expect(warn.json.data.lines[0].quantityRule.status).toBe('ok');
    expect(warn.json.data.lines[0].deadline).toMatchObject({
      status: 'warning',
      remainingDays: 9,
      reasonCode: 'TIGHT_LEAD_TIME',
    });

    const invalid = await postSalesPrecheck(salesSz, {
      storeId: 'seed-store-sz',
      lines: [{ key: 'inv', variantId: IDS.varBasicM, quantity: 24, deadline: 'not-a-date' }],
    });
    expect(invalid.status).toBe(200);
    expect(invalid.json.data.lines[0].deadline).toMatchObject({
      status: 'unknown',
      reasonCode: 'INVALID_DEADLINE',
    });

    const empty = await postSalesPrecheck(salesSz, {
      storeId: 'seed-store-sz',
      lines: [{ key: 'e', variantId: IDS.varBasicM, quantity: 24, deadline: '' }],
    });
    expect(empty.json.data.lines[0].deadline.reasonCode).toBe('NO_DEADLINE');
  });

  test('MOQ 无解返回 null（不伪造建议数）、未绑定行跳过、空行数组不生成假行', async () => {
    const infeasible = await postSalesPrecheck(salesSz, {
      storeId: 'seed-store-sz',
      lines: [{ key: 'inf', variantId: IDS.varInfeasible, quantity: 1 }],
    });
    expect(infeasible.status).toBe(200);
    expect(infeasible.json.data.lines[0].quantityRule).toMatchObject({
      status: 'warning',
      suggestedQuantity: null,
      constraintsFeasible: false,
      reasonCode: 'MOQ_STEP_PACK_MISMATCH',
    });

    const unbound = await postSalesPrecheck(salesSz, {
      storeId: 'seed-store-sz',
      lines: [{ key: 'u1', quantity: 3 }],
    });
    expect(unbound.status).toBe(200);
    expect(unbound.json.data.lines[0].quantityRule).toMatchObject({
      status: 'skipped',
      applicable: false,
      reasonCode: 'UNBOUND_LINE',
    });
    expect(unbound.json.data.summary.warningCount).toBe(0);

    const emptyLines = await postSalesPrecheck(salesSz, {
      storeId: 'seed-store-sz',
      lines: [],
    });
    expect(emptyLines.status).toBe(200);
    expect(emptyLines.json.data.lines).toEqual([]);
    expect(emptyLines.json.data.summary).toMatchObject({
      totalLines: 0,
      totalInputLines: 0,
      truncated: false,
    });
  });

  test('100 行上限透明：60 行全部评估不静默截断；超 100 行 schema 拒绝', async () => {
    const lines60 = Array.from({ length: 60 }, (_, i) => ({
      key: `row-${i + 1}`,
      variantId: IDS.varBasicM,
      quantity: 24,
      deadline: cnDateOffset(30),
    }));
    const r60 = await postSalesPrecheck(salesSz, { storeId: 'seed-store-sz', lines: lines60 });
    expect(r60.status).toBe(200);
    expect(r60.json.data.lines).toHaveLength(60);
    expect(r60.json.data.summary).toMatchObject({
      totalLines: 60,
      totalInputLines: 60,
      truncated: false,
    });

    const lines101 = Array.from({ length: 101 }, (_, i) => ({
      key: `row-${i + 1}`,
      variantId: IDS.varBasicM,
      quantity: 24,
    }));
    const r101 = await postSalesPrecheck(salesSz, { storeId: 'seed-store-sz', lines: lines101 });
    expect(r101.status).toBe(400);
  });

  test('跨店可见性三态：全局 off 时显式允许门店降级 availability_only（隐藏件数）、拒绝门店 off', async () => {
    d1Exec(
      `UPDATE SystemSettings SET value='off' WHERE "key"='${FIELD_KEYS.crossStoreVisibility}'`
    );
    try {
      const sz = await postSalesPrecheck(salesSz, {
        storeId: 'seed-store-sz',
        lines: [{ key: 'k1', variantId: IDS.varBasicM, quantity: 24 }],
      });
      expect(sz.status).toBe(200);
      expect(sz.json.data.lines[0].transfer).toMatchObject({
        status: 'available',
        visibilityMode: 'availability_only',
        peerStoreCount: 1,
        totalAvailableQty: null,
      });
      expect(sz.json.data.lines[0].transfer.stores[0]).toMatchObject({
        storeId: 'seed-store-bj',
        inStock: true,
        onHand: null,
      });

      const bj = await postSalesPrecheck(salesBj, {
        storeId: 'seed-store-bj',
        lines: [{ key: 'k1', variantId: IDS.varBasicM, quantity: 24 }],
      });
      expect(bj.status).toBe(200);
      expect(bj.json.data.lines[0].transfer).toMatchObject({
        status: 'not_visible',
        visibilityMode: 'off',
        peerStoreCount: 0,
        totalAvailableQty: null,
        stores: [],
      });
    } finally {
      d1Exec(
        `UPDATE SystemSettings SET value='exact_quantity' WHERE "key"='${FIELD_KEYS.crossStoreVisibility}'`
      );
    }
  });

  test('销售越权门店 403 与未登录 401；buyer 无 portal:sales 不可登录销售端', async () => {
    const cross1 = await postSalesPrecheck(salesSz, {
      storeId: 'seed-store-bj',
      lines: [{ key: 'k1', variantId: IDS.varBasicM, quantity: 24 }],
    });
    expect(cross1.status).toBe(403);

    const cross2 = await postSalesPrecheck(salesBj, {
      storeId: 'seed-store-sz',
      lines: [{ key: 'k1', variantId: IDS.varBasicM, quantity: 24 }],
    });
    expect(cross2.status).toBe(403);

    const anon = await fetch(`${BASE_URL}${API.salesPrecheck}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ storeId: 'seed-store-sz' }),
    });
    expect(anon.status).toBe(401);

    const buyerSales = await fetch(`${BASE_URL}${API.salesLogin}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: USERS.buyer.username, password: USERS.buyer.password }),
    });
    expect(buyerSales.status).toBe(403);

    // 使用随机不存在账号验证错误凭据：避免对种子账号累计失败次数触发登录锁定
    const badPass = await fetch(`${BASE_URL}${API.salesLogin}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: `no-such-sales-${Date.now()}`, password: 'Wrong@123' }),
    });
    expect([400, 401].includes(badPass.status)).toBe(true);
  });
});

test.describe('阶段二：视觉归并权限、队列与三档分流', () => {
  test('角色权限隔离：admin 全可见、store_manager/viewer 无 visualTriage 且无成本泄露、buyer 可访问队列但订单 precheck 403', async () => {
    const adminRes = await admin.get(API.managePrecheck(IDS.orderVisionHigh));
    expect(adminRes.status()).toBe(200);
    const adminData = ((await adminRes.json()) as any).data;
    expect(adminData.visualTriageVisible).toBe(true);
    expect(adminData.permissions).toMatchObject({ canViewTriage: true, canManageTriage: true });
    const highItem = adminData.visualTriage.find((i: any) => i.id === IDS.triageHigh);
    expect(highItem).toMatchObject({
      status: 'ready',
      confidenceTier: 'high',
      recommendedAction: 'link_history',
      orderNo: 'SEED-ORD-VH',
      storeName: '深圳万象城店',
    });

    // store_manager（scoped store-sz，无 canViewCost / products:manage）
    const mgrRes = await manager.get(API.managePrecheck(IDS.orderVisionHigh));
    expect(mgrRes.status()).toBe(200);
    const mgrText = await mgrRes.text();
    const mgrData = JSON.parse(mgrText).data;
    expect(mgrData.visualTriage).toBeNull();
    expect(mgrData.visualTriageVisible).toBe(false);
    expect(mgrData.permissions).toMatchObject({ canViewTriage: false, canManageTriage: false });
    expect(mgrText).not.toMatch(/lastPurchasePrice|supplierName|minPurchasePrice|candidates_json/i);
    // 阶段一对 store_manager 仍可见（其有 orders:read）
    expect(mgrData.lines).toHaveLength(1);

    // viewer 角色默认无 orders:read（也未授 products:manage），订单详情 precheck 应 403 且不泄露成本
    const viewerRes = await viewer.get(API.managePrecheck(IDS.orderVisionHigh));
    expect(viewerRes.status()).toBe(403);
    const viewerText = await viewerRes.text();
    expect(viewerText).not.toMatch(/lastPurchasePrice|supplierName|candidates/i);

    // 门店作用域越权：manager-sz 访问 store-bj 订单
    const crossScope = await manager.get(API.managePrecheck(IDS.orderBjScope));
    expect(crossScope.status()).toBe(403);
    const crossQueue = await manager.get(`${API.manageTriage}?orderId=${IDS.orderBjScope}`);
    expect(crossQueue.status()).toBe(403);
    const mgrConfirm = await manager.post(API.manageTriageConfirm(IDS.triageBjScope), {
      data: { variantId: IDS.varCandAS, productId: IDS.prodCandA },
      headers: { 'Idempotency-Key': uniqueKey('mgr-confirm') },
    });
    expect([401, 403]).toContain(mgrConfirm.status());

    // buyer（products:manage 无 orders:read）：队列可访问，但订单 precheck 被拒
    const queueRes = await buyer.get(`${API.manageTriage}?limit=5&page=1`);
    expect(queueRes.status()).toBe(200);
    const queueData = ((await queueRes.json()) as any).data;
    expect(Object.keys(queueData).sort()).toEqual(['items', 'limit', 'page', 'total']);
    expect(queueData.total).toBeGreaterThanOrEqual(10);
    expect(queueData.limit).toBe(5);
    expect(queueData.items).toHaveLength(5);
    expect(queueData.items[0]).toHaveProperty('orderNo');
    expect(queueData.items[0]).toHaveProperty('storeName');
    expect(queueData.items[0]).toHaveProperty('line');

    const readyOnly = await buyer.get(`${API.manageTriage}?status=ready&limit=50`);
    expect(readyOnly.status()).toBe(200);
    const readyItems = ((await readyOnly.json()) as any).data.items;
    expect(readyItems.length).toBeGreaterThan(0);
    expect(readyItems.every((i: any) => i.status === 'ready')).toBe(true);

    const buyerOrderPrecheck = await buyer.get(API.managePrecheck(IDS.orderVisionHigh));
    expect([401, 403]).toContain(buyerOrderPrecheck.status());

    // 门店作用域主体即使在 users.permissions 直授 products:manage，也不得被放大为全局权限：
    // OPA Fail-Closed 拒绝访问队列（不泄露任何门店记录）
    const limitedQueue = await limitedBuyer.get(`${API.manageTriage}?limit=50`);
    expect(limitedQueue.status()).toBe(403);
    const limitedText = await limitedQueue.text();
    expect(limitedText).not.toMatch(/SEED-ORD|lastPurchasePrice|supplierName|seed-triage-/);
    const limitedCross = await limitedBuyer.get(`${API.manageTriage}?orderId=${IDS.orderBjScope}`);
    expect(limitedCross.status()).toBe(403);
  });

  test('候选变体自带独立线索与可用数、同图线索、封顶提示与错误的超范围角色', async () => {
    const res = await buyer.get(`${API.manageTriage}?orderId=${IDS.orderVisionHigh}`);
    expect(res.status()).toBe(200);
    const items = ((await res.json()) as any).data.items;
    const high = items.find((i: any) => i.id === IDS.triageHigh);
    expect(high.clues.sameImageOrderCount).toBe(1);
    expect(high.clues.sameImageOrders[0]).toMatchObject({ orderNo: 'SEED-MERGE-BJ' });
    const candA = high.candidates[0];
    expect(candA.variants).toHaveLength(2);
    const [varS, varM] = candA.variants;
    expect(varS.variantId).toBe(IDS.varCandAS);
    expect(varM.variantId).toBe(IDS.varCandAM);
    // 切换规格前后面料/底价/库存/合单独立互不混淆
    expect(varS.clues.purchase).toMatchObject({
      lastPurchasePrice: 300,
      minPurchasePrice: 260,
      supplierName: '意大利工坊',
      supplierCode: 'IT-ATELIER-01',
    });
    expect(varM.clues.purchase).toMatchObject({
      lastPurchasePrice: 350,
      minPurchasePrice: 320,
      supplierCode: 'IT-ATELIER-02',
    });
    expect(varM.clues.inventory.globalAvailable).not.toBe(varS.clues.inventory.globalAvailable);
    expect(varS.clues.merge).toMatchObject({
      orderCount: 2,
      otherStoreCount: 1, // 排除本店 store-sz 的待采后仅 store-bj
      totalUnmetQty: 10,
    });
    expect(varS.availableQuantity).toBe(35);
    expect(varM.availableQuantity).toBe(16);
    // 兼容旧字段：顶层仍是默认变体 S 的线索
    expect(candA.clues.purchase.lastPurchasePrice).toBe(300);

    // 封顶提示：6 行无标带图仅 1 行有预审卡片
    const cappedRes = await admin.get(API.managePrecheck(IDS.orderVisionCapped));
    expect(cappedRes.status()).toBe(200);
    const cappedData = ((await cappedRes.json()) as any).data;
    expect(cappedData.visualTriageSummary).toEqual({
      untrackedUnboundImageLines: 5,
      capped: true,
    });

    // 正常订单（1 行且有 pending/ready 卡片）不触发 capped
    const normalRes = await admin.get(API.managePrecheck(IDS.orderVisionSourcing));
    expect(normalRes.status()).toBe(200);
    expect(((await normalRes.json()) as any).data.visualTriageSummary.capped).toBe(false);
  });
});

test.describe('阶段二写操作：确认关联/变体切换/转寻源/重跑与多行订单', () => {
  test('高置信确认关联：回写订单行与单行头表、回填 unit_price、扣预留、幂等重放与重复确认 409', async () => {
    const idemKey = uniqueKey('confirm-high');
    const res = await buyer.post(API.manageTriageConfirm(IDS.triageHigh), {
      data: { productId: IDS.prodCandA, variantId: IDS.varCandAS, note: 'E2E 确认关联 S 码' },
      headers: { 'Idempotency-Key': idemKey },
    });
    expect(res.status()).toBe(200);
    const body = (await res.json()) as any;
    expect(body.success).toBe(true);
    expect(body.data).toMatchObject({
      resultId: IDS.triageHigh,
      orderId: IDS.orderVisionHigh,
      status: 'linked',
      resolvedProductId: IDS.prodCandA,
      resolvedVariantId: IDS.varCandAS,
    });

    // 同一幂等键重复提交：幂等成功不报错
    const replay = await buyer.post(API.manageTriageConfirm(IDS.triageHigh), {
      data: { productId: IDS.prodCandA, variantId: IDS.varCandAS, note: 'E2E 确认关联 S 码' },
      headers: { 'Idempotency-Key': idemKey },
    });
    expect(replay.status()).toBe(200);

    // 同 variant 用新幂等键再次确认：按契约幂等收敛（200 alreadyLinked），不重复回写/扣库存
    const sameVariantAgain = await buyer.post(API.manageTriageConfirm(IDS.triageHigh), {
      data: { productId: IDS.prodCandA, variantId: IDS.varCandAS },
      headers: { 'Idempotency-Key': uniqueKey('confirm-high-same') },
    });
    expect(sameVariantAgain.status()).toBe(200);
    const sameAgainBody = (await sameVariantAgain.json()) as any;
    expect(sameAgainBody.data.alreadyLinked).toBe(true);

    // 换不同 variant 再次确认已 linked 行：409 状态冲突
    const conflict = await buyer.post(API.manageTriageConfirm(IDS.triageHigh), {
      data: { productId: IDS.prodCandA, variantId: IDS.varCandAM },
      headers: { 'Idempotency-Key': uniqueKey('confirm-high-diff') },
    });
    expect(conflict.status()).toBe(409);

    // 数据库精确落库断言：行绑定、头表绑定、unit_price 自动回填变体售价 899
    const [line] = d1All<any>(
      `SELECT id, product_id, variant_id, unit_price, snapshot_name FROM order_lines WHERE id='seed-line-vision-high'`
    );
    expect(line.variant_id).toBe(IDS.varCandAS);
    expect(line.product_id).toBe(IDS.prodCandA);
    expect(Number(line.unit_price)).toBe(899);
    expect(line.snapshot_name).toBe('客户实拍黑色长款大衣');

    const [order] = d1All<any>(
      `SELECT product_id, variant_id, updated_at FROM orders WHERE id='${IDS.orderVisionHigh}'`
    );
    expect(order.product_id).toBe(IDS.prodCandA);
    expect(order.variant_id).toBe(IDS.varCandAS);

    // 该订单为 pending（未确认预订）：需求/预留状态机不会占用库存预留（reserved 保持 5、available 保持 35）
    const [bal] = d1All<any>(
      `SELECT on_hand, reserved, available FROM inventory_balances WHERE variant_id='${IDS.varCandAS}'`
    );
    expect(Number(bal.reserved)).toBe(5);
    expect(Number(bal.available)).toBe(35);

    // 预审记录留痕：状态 linked、操作人存人名（非 UUID）、备注落 review_note
    const [triage] = d1All<any>(
      `SELECT status, reviewed_by, review_note, resolved_variant_id FROM preorder_visual_triage_results WHERE id='${IDS.triageHigh}'`
    );
    expect(triage.status).toBe('linked');
    expect(triage.reviewed_by).toBe('种子买手');
    expect(triage.review_note).toBe('E2E 确认关联 S 码');
    expect(triage.resolved_variant_id).toBe(IDS.varCandAS);
  });

  test('切换到 M 规格后确认关联绑定 M、价格取 M 售价、错误商品-变体不匹配 400', async () => {
    // 错误商品/变体组合：400 且记录仍 ready
    const mismatch = await buyer.post(API.manageTriageConfirm(IDS.triageAltVariant), {
      data: { productId: IDS.prodCandB, variantId: IDS.varCandAM },
      headers: { 'Idempotency-Key': uniqueKey('confirm-mismatch') },
    });
    expect(mismatch.status()).toBe(400);
    const stillReady = d1All<any>(
      `SELECT status FROM preorder_visual_triage_results WHERE id='${IDS.triageAltVariant}'`
    );
    expect(stillReady[0].status).toBe('ready');

    // 正确切换为 M 规格
    const res = await buyer.post(API.manageTriageConfirm(IDS.triageAltVariant), {
      data: { productId: IDS.prodCandA, variantId: IDS.varCandAM },
      headers: { 'Idempotency-Key': uniqueKey('confirm-alt-m') },
    });
    expect(res.status()).toBe(200);
    const [line] = d1All<any>(
      `SELECT variant_id, unit_price FROM order_lines WHERE id='seed-line-vision-alt'`
    );
    expect(line.variant_id).toBe(IDS.varCandAM);
    expect(Number(line.unit_price)).toBe(999);
    // 该订单亦为 pending：绑定 M 规格后不产生预留占用（reserved 保持 2、available 保持 16）
    const [bal] = d1All<any>(
      `SELECT reserved, available FROM inventory_balances WHERE variant_id='${IDS.varCandAM}'`
    );
    expect(Number(bal.reserved)).toBe(2);
    expect(Number(bal.available)).toBe(16);
    const [order] = d1All<any>(
      `SELECT product_id, variant_id FROM orders WHERE id='seed-order-vision-alt'`
    );
    expect(order.variant_id).toBe(IDS.varCandAM);
  });

  test('中置信任一 ready 档可转新供应商寻源并记录备注；重复确认冲突 409', async () => {
    const res = await buyer.post(API.manageTriageSourcing(IDS.triageSourcing), {
      data: { note: '未找到合适历史供应商，转新寻源' },
      headers: { 'Idempotency-Key': uniqueKey('sourcing') },
    });
    expect(res.status()).toBe(200);
    const body = (await res.json()) as any;
    expect(body.data).toMatchObject({ resultId: IDS.triageSourcing, status: 'sourcing_confirmed' });

    const [row] = d1All<any>(
      `SELECT status, review_note, reviewed_by FROM preorder_visual_triage_results WHERE id='${IDS.triageSourcing}'`
    );
    expect(row.status).toBe('sourcing_confirmed');
    expect(row.review_note).toBe('未找到合适历史供应商，转新寻源');
    expect(row.reviewed_by).toBe('种子买手');

    const confirmAfter = await buyer.post(API.manageTriageConfirm(IDS.triageSourcing), {
      data: { productId: IDS.prodCandA, variantId: IDS.varCandAS },
      headers: { 'Idempotency-Key': uniqueKey('confirm-after-sourcing') },
    });
    expect(confirmAfter.status()).toBe(409);
  });

  test('手动重跑：状态回到 pending、run_seq 递增、写入 note、Outbox 消费按 Fail-Closed 降级落 ready', async () => {
    const rerun = await buyer.post(API.manageTriageRerun(IDS.triageRerun), {
      data: { note: '重新检索测试' },
      headers: { 'Idempotency-Key': uniqueKey('rerun') },
    });
    expect(rerun.status()).toBe(200);
    const body = (await rerun.json()) as any;
    expect(body.data.status).toBe('pending');

    // rerun 路由可能通过 waitUntil 立即唤醒 Outbox，也可能稍后由 poller 消费；显式触发一次确保消费
    await drainOutbox();

    const degraded = await waitFor(() => {
      const [row] = d1All<any>(
        `SELECT status, confidence_tier, recommended_action, error_message, run_seq, review_note, trigger_event_id FROM preorder_visual_triage_results WHERE id='${IDS.triageRerun}'`
      );
      return row && row.status === 'ready' && Number(row.run_seq) === 2 ? row : null;
    });
    expect(degraded.confidence_tier).toBe('low');
    expect(degraded.recommended_action).toBe('new_sourcing');
    expect(Number(degraded.run_seq)).toBe(2);
    expect(degraded.review_note).toBe('重新检索测试');
    expect(degraded.trigger_event_id).toBeTruthy();
    expect(degraded.error_message).toBeTruthy();
    expect(
      [
        'VISUAL_SEARCH_DISABLED',
        'VISUAL_SEARCH_UNAVAILABLE',
        'VISUAL_PROVIDER_NOT_CONFIGURED',
        'R2_OBJECT_MISSING',
        'R2_NOT_CONFIGURED',
      ].includes(degraded.error_message)
    ).toBe(true);

    // 管理端接口可见结果
    const pc = await admin.get(API.managePrecheck(IDS.orderVisionRerun));
    expect(pc.status()).toBe(200);
    const item = ((await pc.json()) as any).data.visualTriage.find(
      (i: any) => i.id === IDS.triageRerun
    );
    expect(item).toMatchObject({
      status: 'ready',
      confidenceTier: 'low',
      recommendedAction: 'new_sourcing',
      errorMessage: degraded.error_message,
    });
  });

  test('多行订单确认：第一行确认头表保持 NULL，第二行确认后两行绑定且库存预留累加', async () => {
    const first = await buyer.post(API.manageTriageConfirm(IDS.triageMulti1), {
      data: { productId: IDS.prodCandB, variantId: IDS.varCandBS },
      headers: { 'Idempotency-Key': uniqueKey('multi-1') },
    });
    expect(first.status()).toBe(200);

    let [header] = d1All<any>(
      `SELECT product_id, variant_id FROM orders WHERE id='${IDS.orderVisionMulti}'`
    );
    expect(header.product_id).toBeNull();
    expect(header.variant_id).toBeNull();
    let [l1] = d1All<any>(
      `SELECT variant_id, unit_price FROM order_lines WHERE id='seed-line-multi-1'`
    );
    expect(l1.variant_id).toBe(IDS.varCandBS);
    expect(Number(l1.unit_price)).toBe(1099);
    let [balS] = d1All<any>(
      `SELECT reserved FROM inventory_balances WHERE variant_id='${IDS.varCandBS}'`
    );
    expect(Number(balS.reserved)).toBe(1);

    const second = await buyer.post(API.manageTriageConfirm(IDS.triageMulti2), {
      data: { productId: IDS.prodCandB, variantId: IDS.varCandBM },
      headers: { 'Idempotency-Key': uniqueKey('multi-2') },
    });
    expect(second.status()).toBe(200);
    [header] = d1All<any>(
      `SELECT product_id, variant_id FROM orders WHERE id='${IDS.orderVisionMulti}'`
    );
    expect(header.product_id).toBeNull();
    expect(header.variant_id).toBeNull();
    const [l2] = d1All<any>(
      `SELECT variant_id, unit_price FROM order_lines WHERE id='seed-line-multi-2'`
    );
    expect(l2.variant_id).toBe(IDS.varCandBM);
    expect(Number(l2.unit_price)).toBe(1199);
    const [balM] = d1All<any>(
      `SELECT reserved FROM inventory_balances WHERE variant_id='${IDS.varCandBM}'`
    );
    expect(Number(balM.reserved)).toBe(1);
  });
});

test.describe('订单编辑保留预审与销售建单 Outbox 全链路', () => {
  test('编辑显式行携带原行 id：预审 linked 记录与审核留痕完整保留（不再被级联清空）', async () => {
    // 更新前先确认 seed 数据存在 linked 留痕
    const before = d1All<any>(
      `SELECT status, reviewed_by FROM preorder_visual_triage_results WHERE id='${IDS.triageLinkedHistory}'`
    );
    expect(before).toHaveLength(1);
    expect(before[0]).toMatchObject({ status: 'linked', reviewed_by: '种子买手' });

    const patchRes = await admin.patch(`/api/manage/orders/seed-order-linked-demo`, {
      data: {
        reason: 'E2E 编辑订单保留预审留痕',
        updates: {
          lines: [
            {
              id: 'seed-line-linked-demo',
              name: '已关联历史款展示行-编辑后',
              quantity: 2,
              productId: IDS.prodCandA,
              variantId: IDS.varCandAS,
              mainImageId: IDS.fileVision1,
            },
          ],
        },
      },
      headers: { 'Idempotency-Key': uniqueKey('update-order') },
    });
    expect([200, 201]).toContain(patchRes.status());

    const [line] = d1All<any>(
      `SELECT id, snapshot_name, variant_id, ordered_qty FROM order_lines WHERE order_id='seed-order-linked-demo'`
    );
    expect(line.id).toBe('seed-line-linked-demo');
    // 绑定变体行的快照名由服务端真实商品名派生（不信任客户端传入 name，防伪造快照）
    expect(line.snapshot_name).toBe('历史款双排扣羊毛大衣');
    expect(Number(line.ordered_qty)).toBe(2);
    expect(line.variant_id).toBe(IDS.varCandAS);

    // 预审 linked 结论与人工留痕完整保留
    const after = d1All<any>(
      `SELECT id, order_line_id, status, reviewed_by, resolved_variant_id FROM preorder_visual_triage_results WHERE order_id='seed-order-linked-demo'`
    );
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({
      id: IDS.triageLinkedHistory,
      order_line_id: 'seed-line-linked-demo',
      status: 'linked',
      reviewed_by: '种子买手',
      resolved_variant_id: IDS.varCandAS,
    });

    // 前台接口仍能查到 linked 预审展示
    const pc = await admin.get(API.managePrecheck('seed-order-linked-demo'));
    expect(pc.status()).toBe(200);
    const item = ((await pc.json()) as any).data.visualTriage.find(
      (i: any) => i.id === IDS.triageLinkedHistory
    );
    expect(item).toMatchObject({ status: 'linked', reviewedBy: '种子买手' });
  });

  test('销售带图建单：同批写入 pending 预审占位与 Outbox，消费后降级 ready；管理端立即可查', async () => {
    const createRes = await salesSz.post('/api/sales/orders', {
      data: {
        storeId: 'seed-store-sz',
        name: 'API E2E 新建无标实拍订单',
        brand: 'MaisonTest',
        category: '羊毛大衣',
        quantity: 2,
        deadline: cnDateOffset(20),
        unitPrice: 1299,
        fileIds: [IDS.fileVision1],
        remark: 'E2E 建单视觉归并闭环',
      },
      headers: { 'Idempotency-Key': uniqueKey('sales-create') },
    });
    expect(createRes.status(), await createRes.text()).toBe(201);
    const created = (await createRes.json()) as any;
    expect(created.success).toBe(true);
    const orderId = created.data?.id || created.data?.order?.id;
    expect(orderId).toBeTruthy();

    // 同批写入预审占位 + Outbox 事件（建单 onSuccess 可能已异步唤醒 poller 消费，故允许 pending/ready 任一中间态）
    const triageRows = d1All<any>(
      `SELECT id, status, order_line_id, run_seq, trigger_event_id FROM preorder_visual_triage_results WHERE order_id='${orderId}'`
    );
    expect(triageRows).toHaveLength(1);
    expect(['pending', 'ready']).toContain(triageRows[0].status);
    expect(triageRows[0].order_line_id).toBeTruthy();
    expect(triageRows[0].trigger_event_id).toBeTruthy();
    const outboxEvents = d1All<any>(
      `SELECT id, event_type FROM domain_outbox WHERE aggregate_id='${orderId}' AND event_type='preorder_visual_triage_requested'`
    );
    expect(outboxEvents.length).toBe(1);
    // 建单同批写入：预审占位行的 trigger_event_id 精确指向同批 Outbox 事件
    expect(triageRows[0].trigger_event_id).toBe(outboxEvents[0].id);
    const eventId = outboxEvents[0].id;

    // 显式兜底触发消费（若尚未消费）
    await drainOutbox();

    const readyRow = await waitFor(() => {
      const [row] = d1All<any>(
        `SELECT status, confidence_tier, recommended_action, error_message FROM preorder_visual_triage_results WHERE id='${triageRows[0].id}'`
      );
      return row && row.status === 'ready' ? row : null;
    });
    expect(readyRow.confidence_tier).toBe('low');
    expect(readyRow.recommended_action).toBe('new_sourcing');
    expect(readyRow.error_message).toBeTruthy();

    // 管理端 precheck 查到刚消费出的预审卡片
    const pcRes = await admin.get(API.managePrecheck(orderId));
    expect(pcRes.status()).toBe(200);
    const pcData = ((await pcRes.json()) as any).data;
    expect(pcData.visualTriage).toHaveLength(1);
    expect(pcData.visualTriage[0]).toMatchObject({
      status: 'ready',
      confidenceTier: 'low',
      recommendedAction: 'new_sourcing',
    });
    expect(pcData.visualTriage[0].line?.snapshotName).toContain('API E2E 新建无标实拍订单');
    // Outbox 消费者 job 已成功发布（published），无死信/待处理残留
    const jobs = d1All<any>(
      `SELECT status, consumer_name FROM outbox_consumer_jobs WHERE consumer_name='preorderVisualTriage' AND event_id='${eventId}'`
    );
    expect(jobs).toHaveLength(1);
    expect(jobs[0].status).toBe('published');
  });
});
