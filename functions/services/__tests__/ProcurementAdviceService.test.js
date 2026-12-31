// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRealSqliteD1 } from '../../../test/helpers/real-sqlite-d1.js';
import { ProcurementAdviceService } from '../ProcurementAdviceService.js';

const NOW = Date.UTC(2026, 11, 20, 8, 0, 0); // 2026-12-20 16:00 UTC+8（12月）
const DAY_MS = 86_400_000;

let db;
let seq = 0;
const uid = (p) => `${p}-${++seq}`;

function createMemoryKv() {
  const store = new Map();
  return {
    store,
    get: vi.fn(async (key) => (store.has(key) ? store.get(key) : null)),
    put: vi.fn(async (key, value, opts) => {
      store.set(key, value);
      return opts;
    }),
  };
}

function htmlFetchStub(pagesByUrl = {}, defaultStatus = 200) {
  return vi.fn(async (url, init) => {
    expect(init.redirect).toBe('manual');
    expect(init.signal).toBeDefined();
    const entry =
      pagesByUrl[url] ??
      pagesByUrl[Object.keys(pagesByUrl).find((k) => url === k || url === `${k}/`)];
    if (entry && typeof entry === 'object' && entry.status !== undefined) {
      return new Response(entry.html || 'error', { status: entry.status });
    }
    if (typeof entry === 'string') {
      return new Response(entry, {
        status: defaultStatus,
        headers: { 'content-type': 'text/html' },
      });
    }
    return new Response('not found', { status: 404 });
  });
}

async function seedStore(id, name) {
  await db
    .prepare(
      `INSERT INTO stores (id, code, name, is_active, has_local_inventory, created_at, updated_at)
       VALUES (?, ?, ?, 1, 1, ?, ?)`
    )
    .bind(id, id.toUpperCase(), `${name}-${id}`, NOW, NOW)
    .run();
}

async function seedSalesperson(id, storeId) {
  await db
    .prepare(
      `INSERT INTO salespersons (id, name, password_hash, access_token, store_id, store, created_at, updated_at)
       VALUES (?, ?, 'h', ?, ?, '门店', ?, ?)`
    )
    .bind(id, `销售-${id}`, `tok-${id}`, storeId, NOW, NOW)
    .run();
}

async function seedOrderHeader(orderId, spId, storeId) {
  await db
    .prepare(
      `INSERT INTO orders (id, order_no, salesperson_id, original_data, current_data, store_id, created_at, updated_at)
       VALUES (?, ?, ?, '{}', '{}', ?, ?, ?)`
    )
    .bind(orderId, `NO-${orderId}`, spId, storeId, NOW, NOW)
    .run();
}

async function insertShipmentEvent({ variantId, qty, occurredAt, sourceId = null }) {
  await db
    .prepare(
      `INSERT INTO inventory_events (id, variant_id, event_type, quantity_delta, source_type, source_id, occurred_at, created_at)
       VALUES (?, ?, 'order_shipment', ?, 'order', ?, ?, ?)`
    )
    .bind(uid('ev'), variantId, -Math.abs(qty), sourceId || variantId, occurredAt, occurredAt)
    .run();
}

beforeAll(async () => {
  db = createRealSqliteD1({ applyMigrations: true, foreignKeys: true });
});

afterAll(() => {
  try {
    db.close?.();
  } catch {
    // ignore
  }
});

beforeEach(() => {
  seq += 1000;
});

async function seedProductAndVariant({
  productId,
  variantId,
  brand = 'BrandFR',
  category = '羊毛大衣',
  costPrice = 333,
  sku = `SKU-${variantId}`,
}) {
  await db
    .prepare(
      'INSERT INTO products (id, name, brand, category, images, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
    .bind(productId, `商品-${productId}`, brand, category, '[]', NOW, NOW)
    .run();
  await db
    .prepare(
      `INSERT INTO product_variants (id, product_id, sku, price, cost_price, moq, order_step, pack_size, stock_quantity, status, created_at, updated_at)
       VALUES (?, ?, ?, 1500, ?, 2, 2, 2, 20, 'active', ?, ?)`
    )
    .bind(variantId, productId, sku, costPrice, NOW, NOW)
    .run();
}

describe('ProcurementAdviceService baseline on real SQLite', () => {
  it('computes onHand/available/inTransit/demand and 30/60 global & store velocity with exact index-scoped aggregates', async () => {
    const sfx = uid('base');
    const stA = `stA-${sfx}`;
    const stB = `stB-${sfx}`;
    await seedStore(stA, '门店A');
    await seedStore(stB, '门店B');
    const spId = `sp-${sfx}`;
    await seedSalesperson(spId, stA);
    const oA = `ordA-${sfx}`;
    const oB = `ordB-${sfx}`;
    await seedOrderHeader(oA, spId, stA);
    await seedOrderHeader(oB, spId, stB);

    const pId = `p-${sfx}`;
    const vId = `v-${sfx}`;
    await seedProductAndVariant({ productId: pId, variantId: vId });

    await db
      .prepare(
        'INSERT INTO inventory_balances (variant_id, on_hand, reserved, available, updated_at) VALUES (?, 20, 5, 15, ?)'
      )
      .bind(vId, NOW)
      .run();
    await db
      .prepare(
        'INSERT INTO variant_demand_projection (variant_id, confirmed_qty, total_demand, order_count, updated_at) VALUES (?, 12, 12, 2, ?)'
      )
      .bind(vId, NOW)
      .run();

    // 在途采购：ordered PO 10 件（已收 3 → 余 7），shipping PO 5 件；arrived PO 100 件不得计入在途
    for (const [poStatus, poQty, received, tag] of [
      ['ordered', 10, 3, 'p1'],
      ['shipping', 5, 0, 'p2'],
      ['arrived', 100, 0, 'p3'],
    ]) {
      const poId = `po-${tag}-${sfx}`;
      await db
        .prepare(
          'INSERT INTO purchase_orders (id, po_no, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
        )
        .bind(poId, `PO-${tag}-${sfx}`, poStatus, NOW, NOW)
        .run();
      await db
        .prepare(
          'INSERT INTO purchase_order_items (id, po_id, product_id, variant_id, quantity, received_qty, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
        )
        .bind(uid('poi'), poId, pId, vId, poQty, received, NOW)
        .run();
    }

    // 出库事件：10 天前 A 店 6 件（计入 30d 与 60d），45 天前 B 店 12 件（仅计入 60d），80 天前 50 件（不计入 60d）
    await insertShipmentEvent({
      variantId: vId,
      qty: 6,
      occurredAt: NOW - 10 * DAY_MS,
      sourceId: oA,
    });
    await insertShipmentEvent({
      variantId: vId,
      qty: 12,
      occurredAt: NOW - 45 * DAY_MS,
      sourceId: oB,
    });
    await insertShipmentEvent({
      variantId: vId,
      qty: 50,
      occurredAt: NOW - 80 * DAY_MS,
      sourceId: oA,
    });

    const service = new ProcurementAdviceService(db, { now: () => NOW });
    const res = await service.getAdvice({
      variantId: vId,
      storeId: stA,
      env: { PROCUREMENT_INTEL_SEARCH_PROVIDER: 'none' },
    });

    expect(res.target.productId).toBe(pId);
    expect(res.target.variantId).toBe(vId);
    const b = res.baseline;
    expect(b.onHand).toBe(20);
    expect(b.reserved).toBe(5);
    expect(b.available).toBe(15); // 20 - 5
    expect(b.inTransitQty).toBe(12); // (10-3) + 5 = 12，arrived 不计
    expect(b.totalDemand).toBe(12); // variant_demand_projection
    expect(b.shortage).toBe(0); // max(12 - 20 - 12, 0) = 0
    expect(b.sales.sold30dGlobal).toBe(6);
    expect(b.sales.sold60dGlobal).toBe(18); // 6 + 12
    expect(b.sales.sold30dStore).toBe(6); // 仅 A 店 10 天前 6 件（80 天前那笔超 60 天）
    expect(b.sales.sold60dStore).toBe(6); // A 店 60 天内只有 6 件
    expect(b.seasonality.month).toBe(12);
    expect(b.seasonality.categoryGroup).toBe('warm_winter');
    // 无启用源时 intel 优雅降级为 unavailable，但 baseline 完整
    expect(res.intel.intelStatus).toBe('unavailable');
    expect(res.intel.reasonCode).toBe('NO_ENABLED_SOURCES');
  });

  it('falls back to order_lines demand only for variants missing projection rows (without double counting)', async () => {
    const sfx = uid('demfb');
    const st = `st-${sfx}`;
    await seedStore(st, '门店D');
    const spId = `sp-${sfx}`;
    await seedSalesperson(spId, st);
    const pId = `p-${sfx}`;
    const vProj = `vp-${sfx}`;
    const vRaw = `vr-${sfx}`;
    await seedProductAndVariant({ productId: pId, variantId: vProj });
    await db
      .prepare(
        `INSERT INTO product_variants (id, product_id, sku, price, cost_price, moq, order_step, pack_size, stock_quantity, status, created_at, updated_at)
                VALUES (?, ?, ?, 1500, 300, 1, 1, 1, 5, 'active', ?, ?)`
      )
      .bind(vRaw, pId, `SKU-${vRaw}`, NOW, NOW)
      .run();

    // vProj 有投影行（投影值 7），同时存在未满足订单 100 件——必须优先投影值 7，不叠加回退值
    await db
      .prepare(
        'INSERT INTO variant_demand_projection (variant_id, confirmed_qty, total_demand, order_count, updated_at) VALUES (?, 7, 7, 1, ?)'
      )
      .bind(vProj, NOW)
      .run();
    // vRaw 无投影行——应回退 order_lines 未满足余量 (20 - 5 cancelled - 3 shipped) = 12
    await db
      .prepare(
        'INSERT INTO variant_demand_projection (variant_id, confirmed_qty, total_demand, order_count, updated_at) VALUES (?, 0, 0, 0, ?)'
      )
      .bind(vRaw, NOW)
      .run();
    await db.prepare('DELETE FROM variant_demand_projection WHERE variant_id = ?').bind(vRaw).run();

    const oId = `o-${sfx}`;
    await db
      .prepare(
        `INSERT INTO orders (id, order_no, salesperson_id, original_data, current_data, store_id, status, created_at, updated_at)
                VALUES (?, ?, ?, '{}', '{}', ?, 'confirmed', ?, ?)`
      )
      .bind(oId, `NO-${oId}`, spId, st, NOW, NOW)
      .run();
    await db
      .prepare(
        `INSERT INTO order_lines (id, order_id, product_id, variant_id, snapshot_name, ordered_qty, cancelled_qty, shipped_qty, created_at, updated_at)
                VALUES (?, ?, ?, ?, '商品行', 100, 0, 0, ?, ?)`
      )
      .bind(uid('ol1'), oId, pId, vProj, NOW, NOW)
      .run();
    await db
      .prepare(
        `INSERT INTO order_lines (id, order_id, product_id, variant_id, snapshot_name, ordered_qty, cancelled_qty, shipped_qty, created_at, updated_at)
                VALUES (?, ?, ?, ?, '商品行2', 20, 5, 3, ?, ?)`
      )
      .bind(uid('ol2'), oId, pId, vRaw, NOW, NOW)
      .run();

    const service = new ProcurementAdviceService(db, { now: () => NOW });
    const byProduct = await service.getAdvice({
      productId: pId,
      env: { PROCUREMENT_INTEL_SEARCH_PROVIDER: 'none' },
    });
    // vProj 投影 7 + vRaw 回退 12 = 19
    expect(byProduct.baseline.totalDemand).toBe(19);

    const byRawVariant = await service.getAdvice({
      variantId: vRaw,
      env: { PROCUREMENT_INTEL_SEARCH_PROVIDER: 'none' },
    });
    expect(byRawVariant.baseline.totalDemand).toBe(12);
  });

  it('validates product/variant pairing and throws NotFound for missing target', async () => {
    const sfx = uid('val');
    const pId = `p-${sfx}`;
    const vId = `v-${sfx}`;
    await seedProductAndVariant({ productId: pId, variantId: vId });
    const service = new ProcurementAdviceService(db, { now: () => NOW });
    await expect(service.getAdvice({ variantId: 'missing-v', env: {} })).rejects.toThrow(/不存在/);
    await expect(
      service.getAdvice({ productId: 'other-p', variantId: vId, env: {} })
    ).rejects.toThrow(/不匹配/);
    await expect(service.getAdvice({ env: {} })).rejects.toThrow(/至少提供一个/);
  });
});

describe('ProcurementAdviceService overseas intel, provenance, KV cache & graceful degradation', () => {
  async function setupTargetWithSources({ sources }) {
    const sfx = uid('intel');
    const pId = `p-${sfx}`;
    const vId = `v-${sfx}`;
    const targetBrand = `Brand-${sfx}`;
    await seedProductAndVariant({
      productId: pId,
      variantId: vId,
      brand: targetBrand,
      category: '羊毛外套',
    });
    const sourceIds = [];
    for (const s of sources) {
      const sid = uid('src');
      sourceIds.push(sid);
      const resolvedBrand = s.brand === '__TARGET_BRAND__' ? targetBrand : (s.brand ?? null);
      const explicitProductId = Object.prototype.hasOwnProperty.call(s, 'productId')
        ? s.productId
        : resolvedBrand
          ? null
          : pId;
      await db
        .prepare(
          `INSERT INTO procurement_intel_sources (id, product_id, brand, name, url, language, is_enabled, sort_order, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
        )
        .bind(
          sid,
          explicitProductId,
          resolvedBrand,
          s.name,
          s.url,
          s.language || 'fr',
          s.isEnabled ?? 1,
          NOW,
          NOW
        )
        .run();
    }
    return { pId, vId, sourceIds, targetBrand };
  }

  function buildAiEnv() {
    return {
      AI_API_KEY: 'secret-key-xyz',
      AI_API_URL: 'https://api.llm.example.com/v1',
      AI_MODEL: 'gpt-test-model',
    };
  }

  it('matches whitelist sources by product/brand (ignoring other brand & disabled), validates provenance and caches in KV', async () => {
    const { pId, vId, sourceIds } = await setupTargetWithSources({
      sources: [
        { name: '品牌法国官网', url: 'https://maison.example.fr/new', language: 'fr' },
        {
          name: '竞品品牌级源(不应匹配)',
          brand: 'CompetitorBrand',
          url: 'https://competitor.example.com/sale',
          language: 'en',
        },
        {
          name: '本品牌品牌级源(同品牌可匹配)',
          brand: '__TARGET_BRAND__',
          url: 'https://maison-brand.example.com/sale',
          language: 'en',
        },
      ],
    });
    // 插入一个不匹配启用态的精确源
    await db
      .prepare(
        `INSERT INTO procurement_intel_sources (id, product_id, name, url, language, is_enabled, sort_order, created_at, updated_at)
         VALUES ('src-disabled-x', ?, '停用源', 'https://disabled.example.com/', 'en', 0, 0, ?, ?)`
      )
      .bind(pId, NOW, NOW)
      .run();

    const kv = createMemoryKv();
    const fetchSpy = htmlFetchStub({
      'https://maison.example.fr/new': '<html><body>Manteau hiver nouveau 890€</body></html>',
    });
    const aiCaller = vi.fn(async (messages, _env, signal) => {
      expect(signal).toBeInstanceOf(AbortSignal);
      const promptText = JSON.stringify(messages);
      expect(promptText).toContain('https://maison.example.fr/new');
      // 内部机密成本 333 绝不外发给外部 LLM！
      expect(promptText).not.toContain('333');
      expect(promptText).not.toContain('cost_price');
      expect(promptText).not.toContain('secret-key-xyz');
      return {
        choices: [
          {
            message: {
              content: JSON.stringify([
                {
                  title: '法国官网冬季主推',
                  summary: '品牌法国官网上架冬季主推大衣，标价 890 欧元',
                  signalType: 'new_arrival',
                  priceText: '890€',
                  sourceUrl: 'https://maison.example.fr/new',
                  sourceName: 'LLM编造的名字',
                },
                {
                  title: '幻觉虚假链接',
                  summary: '指向未抓取的编造页面',
                  signalType: 'promotion',
                  sourceUrl: 'https://maison.example.fr/hallucinated-fake',
                },
              ]),
            },
          },
        ],
      };
    });

    const service = new ProcurementAdviceService(db, {
      now: () => NOW,
      fetchImpl: fetchSpy,
      aiCaller,
      kv,
      resolveAiRuntimeEnv: async () => buildAiEnv(),
    });

    const res1 = await service.getAdvice({ variantId: vId, env: {} });
    expect(res1.intel.intelStatus).toBe('degraded'); // 部分幻觉链接被溯源拦截 → degraded
    expect(res1.intel.items).toHaveLength(1);
    expect(res1.intel.items[0].sourceName).toBe('品牌法国官网'); // 代码真实来源名覆盖 LLM 自述
    expect(res1.intel.items[0].language).toBe('fr');
    expect(res1.intel.items[0].sourceUrl).toBe('https://maison.example.fr/new');
    expect(res1.intel.provenanceDroppedCount).toBe(1);
    expect(res1.intel.sourcesFailed).toBe(1); // MaisonTest 品牌级源 stub 返回 404
    expect(res1.intel.sourceUrls).toEqual(['https://maison.example.fr/new']);
    // 仅匹配到 1 个启用源（竞品品牌与停用源均未被抓取）
    // 竞品品牌源不匹配被排除；精确商品源与品牌级 MaisonTest 源均匹配（2 个启用源）
    expect(res1.intel.sourcesChecked).toBe(2);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(kv.put).toHaveBeenCalledTimes(1);

    // 第二次请求命中 KV 缓存：0 次外网抓取、0 次 LLM 调用，仍通过溯源复核
    // 注：第二个 MaisonTest 品牌级源未配置 HTML stub 返回 404（抓取失败），因此上面已产生 fetchFailures，结果仍含有效条目
    const fetchCallsBefore = fetchSpy.mock.calls.length;
    const aiCallsBefore = aiCaller.mock.calls.length;
    const res2 = await service.getAdvice({ variantId: vId, env: {} });
    expect(res2.intel.cacheHit).toBe(true);
    expect(res2.intel.items).toHaveLength(1);
    expect(fetchSpy.mock.calls.length).toBe(fetchCallsBefore);
    expect(aiCaller.mock.calls.length).toBe(aiCallsBefore);

    // refresh=true 强制绕过缓存重算
    await service.getAdvice({ variantId: vId, refresh: true, env: {} });
    expect(fetchSpy.mock.calls.length).toBeGreaterThan(fetchCallsBefore);
    expect(sourceIds).toHaveLength(3); // DB 共插入 3 个源，仅 2 个匹配（竞品源已排除，由 sourcesChecked=2 证明）
  });

  it('re-validates cached items on KV read and discards tampered cache entries', async () => {
    const { vId } = await setupTargetWithSources({
      sources: [{ name: '品牌官网', url: 'https://official.example.com/p', language: 'en' }],
    });
    const kv = createMemoryKv();
    const fetchSpy = htmlFetchStub({ 'https://official.example.com/p': '<p>Official info</p>' });
    const aiCaller = vi.fn(async () => ({
      choices: [
        {
          message: {
            content: JSON.stringify([
              {
                title: '真实情报',
                summary: '官网真实内容',
                signalType: 'trend',
                sourceUrl: 'https://official.example.com/p',
              },
            ]),
          },
        },
      ],
    }));
    const service = new ProcurementAdviceService(db, {
      now: () => NOW,
      fetchImpl: fetchSpy,
      aiCaller,
      kv,
      resolveAiRuntimeEnv: async () => buildAiEnv(),
    });

    const r1 = await service.getAdvice({ variantId: vId, env: {} });
    expect(r1.intel.intelStatus).toBe('ok');

    // 手动投毒 KV 缓存（将 sourceUrl 改成未抓取的第三方域名）
    for (const [k, raw] of kv.store.entries()) {
      const obj = JSON.parse(raw);
      obj.items[0].sourceUrl = 'https://poisoned-cache.example.com/fake';
      kv.store.set(k, JSON.stringify(obj));
    }

    // 读取缓存时防御性复核发现投毒条目 → 缓存视为无效，走实时重算而不是返回投毒内容
    const fetchCountBefore = fetchSpy.mock.calls.length;
    const r2 = await service.getAdvice({ variantId: vId, env: {} });
    expect(r2.intel.cacheHit).toBe(false);
    expect(fetchSpy.mock.calls.length).toBeGreaterThan(fetchCountBefore);
    expect(JSON.stringify(r2.intel.items)).not.toContain('poisoned-cache.example.com');
    expect(r2.intel.items[0].sourceUrl).toBe('https://official.example.com/p');
  });

  it('drops hallucinated sourceUrls to unavailable and writes 180s negative cache to shield broken sources', async () => {
    const { vId } = await setupTargetWithSources({
      sources: [{ name: '品牌官网', url: 'https://real.example.com/a', language: 'en' }],
    });
    const kv = createMemoryKv();
    const fetchSpy = htmlFetchStub({ 'https://real.example.com/a': '<p>Real page content</p>' });
    const aiCaller = vi.fn(async () => ({
      choices: [
        {
          message: {
            content: JSON.stringify([
              { title: '假链接1', summary: '编造', sourceUrl: 'https://fake1.example.com/a' },
              { title: '假链接2', summary: '编造', sourceUrl: 'https://fake2.example.com/b' },
            ]),
          },
        },
      ],
    }));
    const service = new ProcurementAdviceService(db, {
      now: () => NOW,
      fetchImpl: fetchSpy,
      aiCaller,
      kv,
      resolveAiRuntimeEnv: async () => buildAiEnv(),
    });

    const res = await service.getAdvice({ variantId: vId, env: {} });
    expect(res.intel.intelStatus).toBe('unavailable');
    expect(res.intel.reasonCode).toBe('NO_VERIFIED_SOURCES');
    expect(res.intel.provenanceDroppedCount).toBe(2);
    expect(res.intel.items).toEqual([]);
    expect(res.baseline).toBeDefined();
    expect(kv.put).toHaveBeenCalledTimes(1);
    expect(kv.put.mock.calls[0][2]).toEqual({ expirationTtl: 180 });
    const storedRecord = JSON.parse(kv.put.mock.calls[0][1]);
    expect(storedRecord.negative).toBe(true);

    // 非 refresh 命中负缓存：0 次新外部请求直接返回缓存的 unavailable
    const cached = await service.getAdvice({ variantId: vId, env: {} });
    expect(cached.intel.intelStatus).toBe('unavailable');
    expect(cached.intel.reasonCode).toBe('NO_VERIFIED_SOURCES');
    expect(cached.intel.cacheHit).toBe(true);
    expect(cached.baseline).toBeDefined();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(aiCaller).toHaveBeenCalledTimes(1);
  });

  it('silently degrades across all external failure modes while returning full baseline and never throwing', async () => {
    // 1. 无启用源
    const { vId: vNoSource } = await setupTargetWithSources({ sources: [] });
    const fetchNoSrc = htmlFetchStub({});
    const s1 = new ProcurementAdviceService(db, {
      now: () => NOW,
      fetchImpl: fetchNoSrc,
      kv: createMemoryKv(),
    });
    const r1 = await s1.getAdvice({ variantId: vNoSource, env: {} });
    expect(r1.intel.intelStatus).toBe('unavailable');
    expect(r1.intel.reasonCode).toBe('NO_ENABLED_SOURCES');
    expect(fetchNoSrc).not.toHaveBeenCalled();

    // 2. 全部源抓取失败（HTTP 503 或超时）→ 不调 LLM
    const { vId: vFetchFail } = await setupTargetWithSources({
      sources: [{ name: '故障站', url: 'https://down.example.com/x', language: 'en' }],
    });
    const aiShouldNotCall = vi.fn();
    const s2 = new ProcurementAdviceService(db, {
      now: () => NOW,
      fetchImpl: async () => new Response('bad gateway', { status: 502 }),
      aiCaller: aiShouldNotCall,
      kv: createMemoryKv(),
      resolveAiRuntimeEnv: async () => buildAiEnv(),
    });
    const r2 = await s2.getAdvice({ variantId: vFetchFail, env: {} });
    expect(r2.intel.intelStatus).toBe('unavailable');
    expect(r2.intel.reasonCode).toBe('ALL_SOURCES_UNREACHABLE');
    expect(aiShouldNotCall).not.toHaveBeenCalled();

    // 3. AI 未配置（即便抓取成功也不抛错，附 sourceUrls 供参考）
    const s3 = new ProcurementAdviceService(db, {
      now: () => NOW,
      fetchImpl: htmlFetchStub({ 'https://down.example.com/x': '<p>content available</p>' }),
      aiCaller: aiShouldNotCall,
      kv: createMemoryKv(),
      resolveAiRuntimeEnv: async () => ({}),
    });
    const r3 = await s3.getAdvice({ variantId: vFetchFail, env: {} });
    expect(r3.intel.intelStatus).toBe('unavailable');
    expect(r3.intel.reasonCode).toBe('AI_NOT_CONFIGURED');
    expect(r3.intel.sourceUrls).toContain('https://down.example.com/x');
    expect(aiShouldNotCall).not.toHaveBeenCalled();

    // 4. LLM 抛异常与返回非 JSON
    for (const [mode, expectedReason] of [
      ['throw', 'LLM_REQUEST_FAILED'],
      ['garbage', 'LLM_PARSE_FAILED'],
    ]) {
      const s = new ProcurementAdviceService(db, {
        now: () => NOW,
        fetchImpl: htmlFetchStub({ 'https://down.example.com/x': '<p>valid page body text</p>' }),
        aiCaller: async () => {
          if (mode === 'throw') throw new Error('upstream 500 failure');
          return { choices: [{ message: { content: '抱歉我无法生成 JSON 输出' } }] };
        },
        kv: createMemoryKv(),
        resolveAiRuntimeEnv: async () => buildAiEnv(),
      });
      const r = await s.getAdvice({ variantId: vFetchFail, env: {} });
      expect(r.intel.intelStatus).toBe('unavailable');
      expect(r.intel.reasonCode).toBe(expectedReason);
      expect(r.baseline).toBeDefined();
    }
  });

  it('aborts hanging LLM call on hard timeout (PROCUREMENT_INTEL_LLM_TIMEOUT_MS) and returns LLM_TIMEOUT baseline fallback', async () => {
    const { vId } = await setupTargetWithSources({
      sources: [{ name: '慢响应源', url: 'https://ok.example.com/slow-llm', language: 'en' }],
    });
    const service = new ProcurementAdviceService(db, {
      now: () => NOW,
      fetchImpl: async () =>
        new Response('<p>page body</p>', { headers: { 'content-type': 'text/html' } }),
      aiCaller: (_messages, _env, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              const err = new Error('aborted by timeout');
              err.name = 'AbortError';
              reject(err);
            },
            { once: true }
          );
        }),
      kv: createMemoryKv(),
      resolveAiRuntimeEnv: async () => buildAiEnv(),
    });

    const res = await service.getAdvice({
      variantId: vId,
      env: { PROCUREMENT_INTEL_LLM_TIMEOUT_MS: '1200' }, // 最小允许阈值 1000ms 以上
    });

    expect(res.intel.intelStatus).toBe('unavailable');
    expect(res.intel.reasonCode).toBe('LLM_TIMEOUT');
    expect(res.baseline).toBeDefined();
    expect(typeof res.baseline.baselineQty).toBe('number');
  }, 10000);

  it('marks partial source fetch failure as degraded while keeping verified items from succeeded sources', async () => {
    const { pId, vId } = await setupTargetWithSources({
      sources: [
        { name: '好源A', url: 'https://ok-a.example.com/p', language: 'en' },
        { name: '坏源B', url: 'https://bad-b.example.com/p', language: 'ja' },
      ],
    });
    const service = new ProcurementAdviceService(db, {
      now: () => NOW,
      fetchImpl: htmlFetchStub({
        'https://ok-a.example.com/p': '<p>Good page info</p>',
        'https://bad-b.example.com/p': { status: 503, html: 'service unavailable' },
      }),
      aiCaller: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify([
                {
                  title: '好源情报',
                  summary: '来自成功抓取的官网信息',
                  signalType: 'trend',
                  sourceUrl: 'https://ok-a.example.com/p',
                },
              ]),
            },
          },
        ],
      }),
      kv: createMemoryKv(),
      resolveAiRuntimeEnv: async () => buildAiEnv(),
    });

    const res = await service.getAdvice({ variantId: vId, env: {} });
    expect(res.intel.intelStatus).toBe('degraded');
    expect(res.intel.reasonCode).toBe('PARTIAL_SOURCE_FETCH_FAILED');
    expect(res.intel.sourcesSucceeded).toBe(1);
    expect(res.intel.sourcesFailed).toBe(1);
    expect(res.intel.items).toHaveLength(1);
    expect(pId).toBeTruthy();
  });

  it('outer catch guard converts unexpected intel errors (e.g. sourceRepo failure) into INTEL_INTERNAL_DEGRADED without throwing', async () => {
    const sfx = uid('guard');
    const pId = `p-${sfx}`;
    const vId = `v-${sfx}`;
    await seedProductAndVariant({ productId: pId, variantId: vId });
    const service = new ProcurementAdviceService(db, {
      now: () => NOW,
      sourceRepo: {
        listMatchingForProduct: async () => {
          throw new Error('boom unexpected');
        },
      },
    });
    const res = await service.getAdvice({ variantId: vId, env: {} });
    expect(res.intel.intelStatus).toBe('unavailable');
    expect(res.intel.reasonCode).toBe('INTEL_INTERNAL_DEGRADED');
    expect(res.baseline).toBeDefined();
    expect(res.target.variantId).toBe(vId);
  });

  it('throttles repeated refresh=true within 30s via KV cooldown and allows refresh after 30s', async () => {
    const { vId } = await setupTargetWithSources({
      sources: [{ name: '冷却源', url: 'https://cooldown.example.com/p', language: 'en' }],
    });
    const kv = createMemoryKv();
    let clockMs = NOW;
    const fetchSpy = htmlFetchStub({ 'https://cooldown.example.com/p': '<p>Cooldown body</p>' });
    const aiCaller = vi.fn(async () => ({
      choices: [
        {
          message: {
            content: JSON.stringify([
              {
                title: '冷却情报',
                summary: '冷却测试情报',
                signalType: 'trend',
                sourceUrl: 'https://cooldown.example.com/p',
              },
            ]),
          },
        },
      ],
    }));
    const service = new ProcurementAdviceService(db, {
      now: () => clockMs,
      fetchImpl: fetchSpy,
      aiCaller,
      kv,
      resolveAiRuntimeEnv: async () => buildAiEnv(),
    });

    const first = await service.getAdvice({ variantId: vId, refresh: true, env: {} });
    expect(first.intel.intelStatus).toBe('ok');
    expect(first.intel.cacheHit).toBe(false);
    const fetchAfterFirst = fetchSpy.mock.calls.length;
    const aiAfterFirst = aiCaller.mock.calls.length;

    clockMs = NOW + 10_000;
    const second = await service.getAdvice({ variantId: vId, refresh: true, env: {} });
    expect(second.intel.refreshThrottled).toBe(true);
    expect(fetchSpy.mock.calls.length).toBe(fetchAfterFirst);
    expect(aiCaller.mock.calls.length).toBe(aiAfterFirst);

    clockMs = NOW + 31_000;
    const third = await service.getAdvice({ variantId: vId, refresh: true, env: {} });
    expect(third.intel.refreshThrottled).toBeUndefined();
    expect(fetchSpy.mock.calls.length).toBeGreaterThan(fetchAfterFirst);
    expect(aiCaller.mock.calls.length).toBeGreaterThan(aiAfterFirst);
  });

  it('keeps items but nulls out fabricated originalQuote when pageTextByUrl is checked', async () => {
    const { vId } = await setupTargetWithSources({
      sources: [{ name: '引用源', url: 'https://quote.example.com/p', language: 'en' }],
    });
    const kv = createMemoryKv();
    const service = new ProcurementAdviceService(db, {
      now: () => NOW,
      fetchImpl: htmlFetchStub({
        'https://quote.example.com/p': '<p>Manteau   nouvelle collection</p><p>Prix 890 euros</p>',
      }),
      aiCaller: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify([
                {
                  title: '真实引用',
                  summary: '原文匹配',
                  signalType: 'new_arrival',
                  originalQuote: 'Manteau nouvelle collection Prix 890 euros',
                  sourceUrl: 'https://quote.example.com/p',
                },
                {
                  title: '编造引用',
                  summary: '结论保留但引用不在原文',
                  signalType: 'trend',
                  originalQuote: 'THIS QUOTE IS NOT ON THE PAGE',
                  sourceUrl: 'https://quote.example.com/p',
                },
              ]),
            },
          },
        ],
      }),
      kv,
      resolveAiRuntimeEnv: async () => buildAiEnv(),
    });

    const res = await service.getAdvice({ variantId: vId, env: {} });
    expect(res.intel.items).toHaveLength(2);
    expect(res.intel.items[0].originalQuote).toBe('Manteau nouvelle collection Prix 890 euros');
    expect(res.intel.items[1].originalQuote).toBeNull();
  });

  it('aggregates only active variants for product target and uses representative variant constraints', async () => {
    const sfx = uid('agg');
    const pOne = `p1-${sfx}`;
    const pMany = `p2-${sfx}`;
    const vActive = `va-${sfx}`;
    await seedProductAndVariant({ productId: pOne, variantId: vActive });
    await db
      .prepare(
        'UPDATE product_variants SET moq = 6, order_step = 3, pack_size = 6, created_at = ? WHERE id = ?'
      )
      .bind(NOW, vActive)
      .run();
    await db
      .prepare(
        "INSERT INTO product_variants (id, product_id, sku, price, moq, order_step, pack_size, status, created_at, updated_at) VALUES (?, ?, 'ARCH', 1, 99, 99, 99, 'archived', 1, 1)"
      )
      .bind(`varch-${sfx}`, pOne)
      .run();

    const service = new ProcurementAdviceService(db, { now: () => NOW });
    const oneActive = await service._resolveTarget({ productId: pOne });
    expect(oneActive.variantIds).toEqual([vActive]);
    expect(oneActive.isProductAggregate).toBe(false);
    expect(oneActive.moq).toBe(6);

    await db
      .prepare(
        'INSERT INTO products (id, name, brand, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
      )
      .bind(pMany, '多变体商品', 'BrandAgg', NOW, NOW)
      .run();
    await db
      .prepare(
        "INSERT INTO product_variants (id, product_id, sku, price, moq, order_step, pack_size, status, created_at, updated_at) VALUES (?, ?, 'M1', 10, 8, 4, 8, 'active', ?, ?), (?, ?, 'M2', 10, 12, 6, 12, 'active', ?, ?)"
      )
      .bind(`m1-${sfx}`, pMany, NOW, NOW, `m2-${sfx}`, pMany, NOW + 1, NOW + 1)
      .run();
    const multi = await service._resolveTarget({ productId: pMany });
    expect(multi.variantIds).toHaveLength(2);
    expect(multi.isProductAggregate).toBe(true);
    expect(multi.moq).toBe(8);
    expect(multi.orderStep).toBe(4);
    expect(multi.packSize).toBe(8);
  });
});

describe('客户端断开 signal 透传取消 LLM', () => {
  it('aborts in-flight aiCaller when external request signal aborts without reporting LLM_TIMEOUT', async () => {
    const localDb = createRealSqliteD1({ applyMigrations: true, foreignKeys: true });
    const prevDb = db;
    db = localDb;
    try {
      const svcHolder = {};
      const sfx = uid('extsig');
      const pId = `p-${sfx}`;
      const vId = `v-${sfx}`;
      const brand = `SigBrand-${sfx}`;
      await localDb
        .prepare(
          'INSERT INTO products (id, name, brand, category, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
        )
        .bind(pId, '信号测试外套', brand, '外套', NOW, NOW)
        .run();
      await localDb
        .prepare(
          "INSERT INTO product_variants (id, product_id, sku, price, moq, order_step, pack_size, status, created_at, updated_at) VALUES (?, ?, 'SIG-SKU', 100, 1, 1, 1, 'active', ?, ?)"
        )
        .bind(vId, pId, NOW, NOW)
        .run();
      await localDb
        .prepare(
          "INSERT INTO procurement_intel_sources (id, product_id, name, url, language, is_enabled, sort_order, created_at, updated_at) VALUES (?, ?, '测试源', 'https://sig.example.com/new', 'fr', 1, 0, ?, ?)"
        )
        .bind(`src-${sfx}`, pId, NOW, NOW)
        .run();

      let callerSawAbort = false;
      const svc = new ProcurementAdviceService(localDb, {
        now: () => Date.now(),
        fetchImpl: async () =>
          new Response('<html><body>Nouveau manteau prix 1200 EUR</body></html>', {
            headers: { 'content-type': 'text/html' },
          }),
        aiCaller: (_messages, _env, signal) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener(
              'abort',
              () => {
                callerSawAbort = true;
                const e = new Error('aborted by client disconnect');
                e.name = 'AbortError';
                reject(e);
              },
              { once: true }
            );
          }),
        kv: createMemoryKv(),
        resolveAiRuntimeEnv: async () => ({
          AI_API_KEY: 'sig-key',
          AI_API_URL: 'https://api.llm.example.com/v1',
          AI_MODEL: 'gpt-test',
        }),
      });
      svcHolder.svc = svc;

      const external = new AbortController();
      const timer = setTimeout(() => external.abort(), 120);
      try {
        const res = await svcHolder.svc.getAdvice({
          variantId: vId,
          env: {
            AI_API_KEY: 'sig-key',
            AI_API_URL: 'https://api.llm.example.com/v1',
            AI_MODEL: 'gpt-test',
          },
          signal: external.signal,
        });
        expect(callerSawAbort).toBe(true);
        expect(res.intel.intelStatus).toBe('unavailable');
        expect(res.intel.reasonCode).toBe('LLM_REQUEST_FAILED');
        expect(res.baseline).toBeDefined();
        // 外部取消绝不写 KV（既不写负缓存也不写 cooldown）
        expect(svcHolder.svc.kv.put).not.toHaveBeenCalled();
        expect(svcHolder.svc.kv.store.size).toBe(0);
      } finally {
        clearTimeout(timer);
      }
    } finally {
      db = prevDb;
      localDb.close?.();
    }
  });
});

describe('P1-B4 动销 SQL 索引锁定 EXPLAIN QUERY PLAN', () => {
  it('uses idx_inventory_events_variant_occurred_at instead of event_type index for global & store velocity SQL', async () => {
    const sfx = uid('expl');
    const st = `st-${sfx}`;
    await seedStore(st, '索引店');
    const spId = `sp-${sfx}`;
    await seedSalesperson(spId, st);
    const pId = `p-${sfx}`;
    const vId = `v-${sfx}`;
    await seedProductAndVariant({ productId: pId, variantId: vId });
    const oId = `o-${sfx}`;
    await seedOrderHeader(oId, spId, st);
    await insertShipmentEvent({ variantId: vId, qty: 3, occurredAt: NOW - 5 * DAY_MS, sourceId: oId });

    const captured = [];
    const originalPrepare = db.prepare;
    db.prepare = (sql) => {
      const stmt = originalPrepare(sql);
      if (!String(sql).includes('inventory_events ie')) return stmt;
      const originalBind = stmt.bind;
      stmt.bind = (...params) => {
        const bound = originalBind(...params);
        captured.push({ sql: String(sql), params });
        return bound;
      };
      return stmt;
    };

    try {
      const svc = new ProcurementAdviceService(db, {
        now: () => NOW,
        env: { PROCUREMENT_INTEL_SEARCH_PROVIDER: 'none' },
      });
      await svc._collectBaselineData(
        {
          productId: pId,
          variantId: vId,
          variantIds: [vId],
          category: '大衣',
          productName: '测试',
          brand: 'B',
          moq: 1,
          orderStep: 1,
          packSize: 1,
        },
        st
      );
    } finally {
      db.prepare = originalPrepare;
    }

    const velocitySqls = captured.filter((c) => c.sql.includes('sold30'));
    expect(velocitySqls).toHaveLength(2); // 全站 + 门店各一条
    expect(captured.every((c) => c.sql.includes('INDEXED BY idx_inventory_events_variant_occurred_at'))).toBe(true);

    for (const { sql, params } of velocitySqls) {
      const { results } = await db
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .bind(...params)
        .all();
      const details = results.map((r) => String(r.detail || '')).join('\n');
      expect(details).toContain('idx_inventory_events_variant_occurred_at');
      expect(details).not.toContain('idx_inventory_events_event_type_occurred_at');
      // 对 inventory_events 的访问必须为索引 SEARCH，不允许全表 SCAN ie
      expect(details).not.toMatch(/SCAN\s+(ie|inventory_events)\b/);
    }
  });
});

describe('P1-B5 / P2-7 / P3 缓存、优先级与候选上限', () => {
  function aiEnv() {
    return {
      AI_API_KEY: 'key',
      AI_API_URL: 'https://api.llm.example.com/v1',
      AI_MODEL: 'm1',
    };
  }

  async function seedProductWithSources(sourceRows) {
    const sfx = uid('p3');
    const pId = `p-${sfx}`;
    const vId = `v-${sfx}`;
    const brand = `Brand-${sfx}`;
    await seedProductAndVariant({ productId: pId, variantId: vId, brand });
    let i = 0;
    for (const row of sourceRows) {
      i += 1;
      await db
        .prepare(
          `INSERT INTO procurement_intel_sources (id, product_id, brand, name, url, language, is_enabled, sort_order, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
        )
        .bind(
          `src-${sfx}-${i}`,
          row.productId !== undefined ? row.productId : null,
          row.productId ? null : row.brand !== undefined ? row.brand : brand,
          row.name || `源${i}`,
          row.url,
          row.language || 'en',
          row.sortOrder ?? 0,
          row.createdAt ?? NOW,
          NOW
        )
        .run();
    }
    return { pId, vId, brand };
  }

  it('external abort after KV read during page fetch never writes negative cache or cooldown and preserves existing cache', async () => {
    const url = 'https://abort-fetch.example.com/page';
    const { vId } = await seedProductWithSources([{ url, name: '可取消源' }]);
    const kv = createMemoryKv();
    const external = new AbortController();
    let clock = NOW;

    const svc = new ProcurementAdviceService(db, {
      now: () => clock,
      fetchImpl: async (reqUrl, init) => {
        // 模拟 fetch 阶段客户端断开：fetchImpl 收到合并后的 signal
        external.abort();
        expect(init.signal.aborted).toBe(true);
        throw new Error('network error after abort');
      },
      kv,
      resolveAiRuntimeEnv: async () => aiEnv(),
    });

    const res = await svc.getAdvice({
      variantId: vId,
      refresh: true,
      signal: external.signal,
      env: {},
    });
    expect(res.intel.intelStatus).toBe('unavailable');
    expect(kv.put).not.toHaveBeenCalled();
    expect(kv.store.size).toBe(0);

    // 预置一条有效正缓存后，在 kv.get 之后外部取消，也绝不覆盖已有缓存
    kv.store.set('seed-existing', JSON.stringify({ intelStatus: 'ok', items: [{ title: '保留' }] }));
    const kv2 = createMemoryKv();
    const beforeExisting = new Map(kv2.store);
    const svc2 = new ProcurementAdviceService(db, {
      now: () => clock,
      fetchImpl: async () => {
        external.abort();
        return new Response('down', { status: 503 });
      },
      kv: kv2,
      resolveAiRuntimeEnv: async () => aiEnv(),
    });
    await svc2.getAdvice({ variantId: vId, refresh: true, signal: external.signal, env: {} });
    expect(kv2.put).not.toHaveBeenCalled();
    expect(kv2.store.size).toBe(beforeExisting.size);
    expect(clock).toBeGreaterThan(0);
  });

  it('refresh failure keeps existing positive hot cache in KV while returning degraded result to caller', async () => {
    const url = 'https://refresh-keep.example.com/p';
    const { vId } = await seedProductWithSources([{ url, name: '刷新保留源' }]);
    const kv = createMemoryKv();
    let clockMs = NOW;
    let healthy = true;
    const fetchSpy = vi.fn(async () =>
      healthy
        ? new Response('<p>Healthy brand info</p>', { headers: { 'content-type': 'text/html' } })
        : new Response('down', { status: 503 })
    );
    const aiCaller = vi.fn(async () => ({
      choices: [
        {
          message: {
            content: JSON.stringify([
              { title: '健康情报', summary: '官网正常上新', sourceUrl: url },
            ]),
          },
        },
      ],
    }));
    const svc = new ProcurementAdviceService(db, {
      now: () => clockMs,
      fetchImpl: fetchSpy,
      aiCaller,
      kv,
      resolveAiRuntimeEnv: async () => aiEnv(),
    });

    const first = await svc.getAdvice({ variantId: vId, env: {} });
    expect(first.intel.intelStatus).toBe('ok');
    const mainCacheKey = [...kv.store.keys()].find((k) => !k.endsWith(':cooldown'));
    expect(mainCacheKey).toBeTruthy();
    const cachedBefore = kv.store.get(mainCacheKey);

    // 推进 31s 避开冷却，强制 refresh 但外部全挂
    clockMs = NOW + 31_000;
    healthy = false;
    kv.put.mockClear();
    const refreshed = await svc.getAdvice({ variantId: vId, refresh: true, env: {} });
    expect(refreshed.intel.intelStatus).toBe('unavailable');
    expect(refreshed.intel.reasonCode).toBe('ALL_SOURCES_UNREACHABLE');

    // 主缓存未被负缓存覆盖；冷却标记正常写入避免连点打爆外部源
    expect(kv.store.get(mainCacheKey)).toBe(cachedBefore);
    expect(kv.put).toHaveBeenCalledTimes(1);
    expect(String(kv.put.mock.calls[0][0])).toBe(`${mainCacheKey}:cooldown`);

    // 下次普通非 refresh 请求仍读到原有效热缓存（0 次新抓取）
    fetchSpy.mockClear();
    const nextNormal = await svc.getAdvice({ variantId: vId, env: {} });
    expect(nextNormal.intel.cacheHit).toBe(true);
    expect(nextNormal.intel.intelStatus).toBe('ok');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('prioritizes exact product whitelist source over low sort_order generic sources within MAX_WHITELIST_SOURCES', async () => {
    const exactUrl = 'https://exact-product.example.com/item';
    const { vId } = await seedProductWithSources([
      { url: 'https://gen1.example.com/', sortOrder: 1 },
      { url: 'https://gen2.example.com/', sortOrder: 2 },
      { url: 'https://gen3.example.com/', sortOrder: 3 },
      { url: 'https://gen4.example.com/', sortOrder: 4 },
      { url: exactUrl, productId: null, sortOrder: 99, createdAt: NOW - 999999 }, // 占位
    ]);
    // 上面最后一条是品牌级；再补一条真正的精确商品源（product_id = 当前商品），sort_order=100 最高数值
    const pRow = await db
      .prepare('SELECT product_id AS pid FROM product_variants WHERE id = ?')
      .bind(vId)
      .first();
    const exactPUrl = 'https://exact-product-priority.example.com/p';
    await db
      .prepare(
        `INSERT INTO procurement_intel_sources (id, product_id, brand, name, url, language, is_enabled, sort_order, created_at, updated_at)
         VALUES (?, ?, NULL, '精确商品源', ?, 'en', 1, 100, ?, ?)`
      )
      .bind(uid('exact-p'), pRow.pid, exactPUrl, NOW - 999999, NOW)
      .run();

    const fetchSpy = htmlFetchStub(
      Object.fromEntries(
        ['https://gen1.example.com/', 'https://gen2.example.com/', 'https://gen3.example.com/', exactPUrl].map(
          (u) => [u, `<p>info ${u}</p>`]
        )
      )
    );
    const aiCaller = vi.fn(async () => ({
      choices: [
        {
          message: {
            content: JSON.stringify([{ title: '精确源情报', summary: '来自精确商品源', sourceUrl: exactPUrl }]),
          },
        },
      ],
    }));
    const kv = createMemoryKv();
    const svc = new ProcurementAdviceService(db, {
      now: () => NOW,
      fetchImpl: fetchSpy,
      aiCaller,
      kv,
      resolveAiRuntimeEnv: async () => aiEnv(),
    });

    const res = await svc.getAdvice({ variantId: vId, env: {} });
    expect(res.intel.intelStatus).toBe('ok');
    const fetchedUrls = fetchSpy.mock.calls.map((c) => String(c[0]));
    expect(fetchedUrls).toContain(exactPUrl);
    expect(res.intel.items[0].sourceUrl).toBe(exactPUrl);
  });

  it('skips external search when whitelist candidates fill MAX_FETCH_URLS_PER_REQUEST', async () => {
    const urls = [
      'https://w1.example.com/a',
      'https://w2.example.com/a',
      'https://w3.example.com/a',
      'https://w4.example.com/a',
    ];
    const { vId } = await seedProductWithSources(urls.map((url, idx) => ({ url, sortOrder: idx })));
    const searchMock = vi.fn(async () => ({ ok: true, urls: ['https://extra.example.com/x'] }));
    const fetchSpy = htmlFetchStub(
      Object.fromEntries(urls.map((u) => [u, `<p>page ${u}</p>`]))
    );
    const svc = new ProcurementAdviceService(db, {
      now: () => NOW,
      fetchImpl: fetchSpy,
      searchProvider: {
        isConfigured: () => true,
        getProviderName: () => 'mock-search',
        search: searchMock,
      },
      aiCaller: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify([{ title: '情报', summary: '摘要', sourceUrl: urls[0] }]),
            },
          },
        ],
      }),
      kv: createMemoryKv(),
      resolveAiRuntimeEnv: async () => aiEnv(),
    });

    const res = await svc.getAdvice({ variantId: vId, env: {} });
    expect(res.intel.intelStatus).toBe('ok'); // 无 searchDegraded 标记
    expect(res.intel.reasonCode).toBeNull();
    expect(searchMock).not.toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenCalledTimes(4);

    // 对照：仅 2 个白名单候选时仍正常调用外部搜索补充
    const two = await seedProductWithSources(
      urls.slice(0, 2).map((u, idx) => ({ url: `https://only${idx}.example.com/`, sortOrder: idx }))
    );
    const twoSearch = vi.fn(async () => ({ ok: true, urls: ['https://extra2.example.com/'] }));
    const svc2 = new ProcurementAdviceService(db, {
      now: () => NOW,
      fetchImpl: htmlFetchStub({}),
      searchProvider: {
        isConfigured: () => true,
        getProviderName: () => 'mock-search',
        search: twoSearch,
      },
      resolveAiRuntimeEnv: async () => ({}),
    });
    await svc2.getAdvice({ variantId: two.vId, env: {} });
    expect(twoSearch).toHaveBeenCalledTimes(1);
  });
});
