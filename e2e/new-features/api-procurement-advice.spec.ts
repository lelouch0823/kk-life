import { test, expect } from '@playwright/test';
import type { APIRequestContext } from '@playwright/test';
import { API, IDS, USERS } from './fixtures.mjs';
import { BASE_URL, createAdminSession, d1All, d1Exec, runSeed, uniqueKey } from './api-helpers';
import { SEASONAL_CATEGORY_PROFILES } from '../../shared/utils/procurement-baseline.js';

/**
 * 子任务 2（海外买手店动态采购意见卡）API 级真实集成测试
 * 前置：本地 wrangler pages dev 运行中；beforeAll 自动重置种子数据。
 */

let admin: APIRequestContext;
let buyer: APIRequestContext;
let manager: APIRequestContext;
let viewer: APIRequestContext;
let limitedBuyer: APIRequestContext;

const tmpProductId = `seed-advtmp-prod-${Date.now()}`;
const tmpVariantId = `seed-advtmp-var-${Date.now()}`;

test.beforeAll(async () => {
  runSeed();
  admin = await createAdminSession(USERS.admin);
  buyer = await createAdminSession(USERS.buyer);
  manager = await createAdminSession(USERS.managerSz);
  viewer = await createAdminSession(USERS.viewer);
  limitedBuyer = await createAdminSession(USERS.limitedBuyer);

  // 运行时创建独立临时商品+变体（无关注源、无库存），用于 100% 确定性的缓存/冷却时序测试
  const now = Date.now();
  d1Exec(
    `INSERT INTO products (id, name, spu, product_code, slug, category, brand, series, description, images, specifications, options, created_at, updated_at, currency)
     VALUES ('${tmpProductId}', '缓存时序测试夹克', 'TMP-SPU', 'TMP-PC', '${tmpProductId}', '外套', 'CacheBrand', 'T', 'tmp', '[]', '{}', '{}', ${now}, ${now}, 'CNY')`
  );
  d1Exec(
    `INSERT INTO product_variants (id, product_id, sku, price, cost_price, stock_quantity, options_values, status, created_at, updated_at, moq, order_step, pack_size, variant_code)
     VALUES ('${tmpVariantId}', '${tmpProductId}', 'TMP-SKU-1', 199, 80, 0, '{}', 'active', ${now}, ${now}, 2, 2, 2, 'TMP-VC-1')`
  );
});

test.afterAll(async () => {
  d1Exec(`DELETE FROM procurement_intel_sources WHERE id LIKE 'seed-crud-%'`);
  d1Exec(`DELETE FROM product_variants WHERE id='${tmpVariantId}'`);
  d1Exec(`DELETE FROM products WHERE id='${tmpProductId}'`);
  await Promise.all(
    [admin, buyer, manager, viewer, limitedBuyer].filter(Boolean).map((c) => c.dispose())
  );
});

async function getAdvice(
  ctx: APIRequestContext,
  query: string
): Promise<{ status: number; json: any; text: string }> {
  const res = await ctx.get(`${API.advice}?${query}`);
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status(), json, text };
}

test.describe('权限与作用域隔离', () => {
  test('buyer/admin 可访问；store_manager/viewer 403；未登录 401', async () => {
    const ok = await getAdvice(buyer, `variantId=${IDS.varBasicM}&storeId=seed-store-sz`);
    expect(ok.status).toBe(200);
    expect(ok.json.success).toBe(true);

    const adm = await getAdvice(admin, `variantId=${IDS.varBasicM}&storeId=seed-store-sz`);
    expect(adm.status).toBe(200);

    for (const ctx of [manager, viewer]) {
      const denied = await getAdvice(ctx, `variantId=${IDS.varBasicM}&storeId=seed-store-sz`);
      expect(denied.status).toBe(403);
      expect(denied.text).not.toMatch(/lastPurchasePrice|costPrice|baselineQty/);
    }

    const anon = await fetch(
      `${BASE_URL}${API.advice}?variantId=${IDS.varBasicM}&storeId=seed-store-sz`
    );
    expect(anon.status).toBe(401);
  });

  test('门店作用域账号直授 products:manage 不会被放大为全局权限（Fail-Closed 403，无基线/成本泄露）', async () => {
    // 既有安全设计：直授全局权限仅在 global 作用域主体生效；store-scoped 主体即使 users.permissions 含 products:manage 仍被 OPA 拒绝
    for (const query of [
      `variantId=${IDS.varBasicM}`,
      `variantId=${IDS.varBasicM}&storeId=seed-store-sz`,
      `variantId=${IDS.varBasicM}&storeId=seed-store-bj`,
    ]) {
      const res = await getAdvice(limitedBuyer, query);
      expect(res.status).toBe(403);
      expect(res.text).not.toMatch(/baseline|lastPurchasePrice|supplierName|intel/i);
    }
    // 门店店长（无 products:manage）带授权/非授权 storeId 同样 403
    const mgr = await getAdvice(manager, `variantId=${IDS.varBasicM}&storeId=seed-store-sz`);
    expect(mgr.status).toBe(403);
  });

  test('参数校验：缺少 productId/variantId 400；不存在变体 404；product/variant 不匹配 400', async () => {
    const noTarget = await getAdvice(buyer, 'storeId=seed-store-sz');
    expect(noTarget.status).toBe(400);

    const missing = await getAdvice(buyer, 'variantId=not-exist-variant&storeId=seed-store-sz');
    expect(missing.status).toBe(404);

    const mismatch = await getAdvice(
      buyer,
      `productId=${IDS.prodCandB}&variantId=${IDS.varBasicM}&storeId=seed-store-sz`
    );
    expect(mismatch.status).toBe(400);
  });
});

test.describe('确定性补货基线：数值准确性与聚合口径', () => {
  test('变体级基线：库存/在途/需求/动销/季节/约束与公式不变量、静默降级不阻塞', async () => {
    const res = await getAdvice(buyer, `variantId=${IDS.varBasicM}&storeId=seed-store-sz`);
    expect(res.status).toBe(200);
    const data = res.json.data;

    expect(data.target).toMatchObject({
      productId: IDS.prodBasic,
      variantId: IDS.varBasicM,
      isProductAggregate: false,
      sku: 'MT-COAT-M',
      brand: 'MaisonTest',
      category: '羊毛大衣',
      storeId: 'seed-store-sz',
    });

    const b = data.baseline;
    // 库存：on_hand 33 / reserved 5 / available 28
    expect(b).toMatchObject({
      onHand: 33,
      reserved: 5,
      available: 28,
      // 在途 = shipping 25(30-5) + ordered 12 = 37；draft 不计入
      inTransitQty: 37,
      totalDemand: 4,
      leadTimeDays: 7,
      targetCoverageDays: expect.any(Number),
    });
    // 动销：全站 30d=20 / 60d=40；深圳门店 30d=20 / 60d=20（排除 90 天前、正数、非 shipment 事件）
    expect(b.sales).toMatchObject({
      sold30dGlobal: 20,
      sold60dGlobal: 40,
      sold30dStore: 20,
      sold60dStore: 20,
    });
    expect(b.sales.dailySales30Global).toBeCloseTo(20 / 30, 4);
    expect(b.sales.dailySales60Global).toBeCloseTo(40 / 60, 4);
    // 季节：动态读取北京时间当前月份与「大衣」所属保暖冬季品类当月系数（跨月/跨年不炸）
    const currentCnMonth = new Date(Date.now() + 8 * 3600 * 1000).getUTCMonth() + 1;
    const expectedFactor = SEASONAL_CATEGORY_PROFILES.warm_winter.months[currentCnMonth];
    expect(b.seasonality).toMatchObject({
      month: currentCnMonth,
      categoryGroup: 'warm_winter',
      factor: expectedFactor,
      matchedKeyword: '大衣',
    });
    // 约束来自真实变体（MOQ 24 / 步长 12 / 箱规 12）
    expect(b.breakdown.constraints).toMatchObject({ moq: 24, orderStep: 12, packSize: 12 });
    // 公式不变量
    expect(b.breakdown.components.effectiveSupply).toBe(b.available + b.inTransitQty);
    expect(b.rawBaselineQty).toBe(
      Math.max(b.breakdown.components.velocityReplenishmentNeed, b.breakdown.components.orderNetGap)
    );
    expect(b.baselineQty).toBeGreaterThanOrEqual(0);

    // 情报静默降级：无外部 LLM 配置/离线抓取失败 → 200 + unavailable + 基线完整
    expect(['ok', 'degraded', 'unavailable']).toContain(data.intel.intelStatus);
    expect(data.intel.intelStatus).toBe('unavailable');
    expect(['ALL_SOURCES_UNREACHABLE', 'NO_SIGNAL_EXTRACTED', 'NO_VERIFIED_SOURCES']).toContain(
      data.intel.reasonCode
    );
    expect(data.intel.items).toEqual([]);
    expect(Array.isArray(data.intel.sourceUrls)).toBe(true);
  });

  test('按 productId 聚合：仅纳入 active 变体（排除归档变体大库存/500 动销）、约束取代表活跃变体', async () => {
    const res = await getAdvice(buyer, `productId=${IDS.prodBasic}&storeId=seed-store-sz`);
    expect(res.status).toBe(200);
    const data = res.json.data;
    // archived 变体创建时间最早且 moq=6、库存 1000、30 天动销 500 —— 都必须被排除
    expect(data.target).toMatchObject({
      productId: IDS.prodBasic,
      variantId: IDS.varBasicS,
      sku: 'MT-COAT-S',
      isProductAggregate: true,
    });
    const b = data.baseline;
    expect(b).toMatchObject({
      onHand: 43, // 10 + 33
      reserved: 5, // 0 + 5
      available: 38,
      inTransitQty: 37,
      totalDemand: 4,
    });
    expect(b.sales.sold30dGlobal).toBe(28); // 20 + 8
    expect(b.sales.sold60dGlobal).toBe(48); // 40 + 8
    expect(b.breakdown.constraints).toMatchObject({
      moq: 12,
      orderStep: 6,
      packSize: 12,
    });
  });
});

test.describe('负缓存、refresh 冷却与关注源 CRUD 安全', () => {
  test('无源目标：首次计算 → 180s 负缓存命中 → refresh=1 重算并进入 30s 冷却', async () => {
    const q = `variantId=${tmpVariantId}&storeId=seed-store-sz`;
    const first = await getAdvice(buyer, q);
    expect(first.status).toBe(200);
    expect(first.json.data.intel).toMatchObject({
      intelStatus: 'unavailable',
      reasonCode: 'NO_ENABLED_SOURCES',
      sourcesChecked: 0,
      cacheHit: false,
    });

    // 非 refresh 第二次：命中负缓存（不重新计算），仍返回 unavailable
    const second = await getAdvice(buyer, q);
    expect(second.status).toBe(200);
    expect(second.json.data.intel).toMatchObject({
      intelStatus: 'unavailable',
      reasonCode: 'NO_ENABLED_SOURCES',
      cacheHit: true,
    });

    // 首次 refresh=1：绕过缓存重新计算，不处于冷却
    const refresh1 = await getAdvice(buyer, `${q}&refresh=1`);
    expect(refresh1.status).toBe(200);
    expect(refresh1.json.data.intel.cacheHit).toBe(false);
    expect(refresh1.json.data.intel.refreshThrottled).not.toBe(true);

    // 立即第二次 refresh=1：命中 30s 冷却，refreshThrottled = true
    const refresh2 = await getAdvice(buyer, `${q}&refresh=1`);
    expect(refresh2.status).toBe(200);
    expect(refresh2.json.data.intel.refreshThrottled).toBe(true);
    expect(refresh2.json.data.intel.intelStatus).toBe('unavailable');
  });

  test('关注源 CRUD：创建/部分更新/删除 + SSRF 写前拦截 + 审计落库', async () => {
    // 非法 URL 写前拦截：明文 HTTP / 回环 / 带 userinfo
    for (const badUrl of [
      'http://example.com/feed',
      'https://127.0.0.1/feed',
      'https://user:pass@example.com/feed',
      'https://169.254.169.254/latest',
    ]) {
      const bad = await buyer.post(API.adviceSources, {
        data: { productId: IDS.prodBasic, name: '非法源', url: badUrl, language: 'en' },
      });
      expect([400, 422].includes(bad.status()), `bad url ${badUrl} -> ${bad.status()}`).toBe(true);
    }

    // 合法创建
    const createRes = await buyer.post(API.adviceSources, {
      data: {
        productId: IDS.prodBasic,
        name: 'E2E 可信海外源',
        url: 'https://seed-crud.example.com/collections/new',
        language: 'fr',
        isEnabled: 1,
        sortOrder: 2,
        notes: 'e2e',
      },
    });
    expect(createRes.status(), await createRes.text()).toBeLessThan(300);
    const created = (await createRes.json()) as any;
    const sourceId = created.data?.id;
    expect(sourceId).toBeTruthy();
    expect(created.data.url).toBe('https://seed-crud.example.com/collections/new');

    // 列表能查到
    const listRes = await buyer.get(`${API.adviceSources}?productId=${IDS.prodBasic}&limit=100`);
    expect(listRes.status()).toBe(200);
    const listData = (await listRes.json()) as any;
    const listItems = listData.data?.items || listData.data || [];
    expect(Array.isArray(listItems)).toBe(true);
    expect(listItems.some((s: any) => s.id === sourceId)).toBe(true);

    // 部分更新：仅传 isEnabled=0，绝不覆写 name/url
    const updRes = await buyer.put(`${API.adviceSources}/${sourceId}`, {
      data: { isEnabled: 0 },
    });
    expect(updRes.status()).toBe(200);
    const updated = (await updRes.json()) as any;
    expect(updated.data).toMatchObject({
      id: sourceId,
      name: 'E2E 可信海外源',
      url: 'https://seed-crud.example.com/collections/new',
    });
    expect(Number(updated.data.isEnabled ?? updated.data.is_enabled)).toBe(0);

    // 更新时传非法 URL 也应 400
    const badUpd = await buyer.put(`${API.adviceSources}/${sourceId}`, {
      data: { url: 'http://127.0.0.1:8080/evil' },
    });
    expect([400, 422]).toContain(badUpd.status());

    // 删除
    const delRes = await buyer.delete(`${API.adviceSources}/${sourceId}`);
    expect(delRes.status()).toBe(200);
    const afterList = await buyer.get(`${API.adviceSources}?productId=${IDS.prodBasic}&limit=100`);
    const afterItems = ((await afterList.json()) as any).data?.items || [];
    expect(afterItems.some((s: any) => s.id === sourceId)).toBe(false);

    // 审计落库（scheduleAuditEvent 走 waitUntil 异步落库）：轮询直到 create/update/delete 三类记录全部出现
    let auditRows: any[] = [];
    const hasAllAuditActions = (rows: any[]) => {
      const names = new Set(rows.map((r) => String(r.action)));
      return (
        [...names].some((n) => n.includes('source.create')) &&
        [...names].some((n) => n.includes('source.update')) &&
        [...names].some((n) => n.includes('source.delete'))
      );
    };
    for (let i = 0; i < 20; i += 1) {
      await new Promise((r) => setTimeout(r, 200));
      auditRows = d1All<any>(
        `SELECT action, domain, target_id FROM audit_logs WHERE target_id='${sourceId}' OR metadata_json LIKE '%${sourceId}%' ORDER BY created_at ASC`
      );
      if (hasAllAuditActions(auditRows)) break;
    }
    expect(auditRows.length).toBeGreaterThanOrEqual(3);
    const actions = auditRows.map((r) => r.action);
    expect(actions.some((a) => String(a).includes('source.create'))).toBe(true);
    expect(actions.some((a) => String(a).includes('source.update'))).toBe(true);
    expect(actions.some((a) => String(a).includes('source.delete'))).toBe(true);
  });
});
