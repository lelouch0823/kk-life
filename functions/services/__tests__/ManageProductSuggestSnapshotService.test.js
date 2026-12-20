// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ManageProductSuggestSnapshotService,
  resetManageProductSuggestSnapshotCache,
} from '../ManageProductSuggestSnapshotService.js';
import {
  bumpCacheGeneration,
  CACHE_SCOPES,
  resetCacheGenerationMemo,
} from '../../lib/hono/_shared/cache-generation.js';

function createMockKv() {
  const store = new Map();
  return {
    store,
    get: vi.fn(async (key, type) => {
      const raw = store.get(key);
      if (raw === undefined) return null;
      return type === 'json' ? JSON.parse(raw) : raw;
    }),
    put: vi.fn(async (key, value) => {
      store.set(key, String(value));
    }),
  };
}

function createMockDb({ products = [], upstreamCodes = [], delayMs = 0 } = {}) {
  let productQueries = 0;
  let upstreamQueries = 0;
  return {
    getProductQueries: () => productQueries,
    getUpstreamQueries: () => upstreamQueries,
    prepare: vi.fn((sql) => {
      const stmt = {
        bind: vi.fn(() => stmt),
        all: vi.fn(async () => {
          if (delayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, delayMs));
          }
          if (sql.includes('FROM variant_upstream_codes')) {
            upstreamQueries += 1;
            return { results: upstreamCodes };
          }
          if (sql.includes('FROM products p')) {
            productQueries += 1;
            return { results: products };
          }
          return { results: [] };
        }),
      };
      return stmt;
    }),
  };
}

describe('ManageProductSuggestSnapshotService', () => {
  beforeEach(() => {
    resetManageProductSuggestSnapshotCache();
    resetCacheGenerationMemo();
  });

  it('builds minimal whitelisted snapshot, avoids cross-request Promise sharing on concurrent cold builds, suppresses duplicate KV puts via numeric lease, and uses waitUntil', async () => {
    const kv = createMockKv();
    const waitUntilCalls = [];
    const executionCtx = {
      waitUntil: vi.fn((promise) => {
        waitUntilCalls.push(promise);
      }),
    };
    const db = createMockDb({
      delayMs: 15,
      products: [
        {
          id: 'p-1',
          name: '雪松香薰蜡烛',
          brand: 'ASTIER',
          series: 'Winter',
          category: '香薰蜡烛',
          spu: 'SPU-01',
          product_code: 'PC-01',
          images: JSON.stringify(['/file/img-1', '/file/img-2']),
          currency: 'CNY',
          price: 490,
          available_quantity: 5,
          status: 'active',
          // 即使 DB 行混入敏感成本字段也必须被白名单彻底剥离
          cost_price: 150,
          min_cost_price: 150,
          supplier_sku: 'SECRET-SKU',
          suggested_purchase_price: 140,
        },
        {
          id: 'p-2',
          name: '白瓷汤盘',
          brand: 'trudon',
          series: 'Classic',
          category: '深盘与汤盘',
          spu: 'SPU-02',
          product_code: 'PC-02',
          images: '[]',
          currency: 'CNY',
          price: 0,
          available_quantity: 0,
          status: 'archived',
        },
      ],
      upstreamCodes: [
        {
          product_id: 'p-1',
          system_code: 'OQ6NU2620',
          supplier_code: 'TSCALX2-DL',
          system_code_norm: 'oq6nu2620',
          supplier_code_norm: 'tscalx2dl',
        },
      ],
    });

    const service = new ManageProductSuggestSnapshotService();
    const env = { DB: db, KV: kv };

    // 并发冷请求：严禁共享跨请求 Promise（各走独立 D1 构建），数值租约抑止重复 KV 写并经 waitUntil 异步落盘
    const [snapA, snapB] = await Promise.all([
      service.getSnapshot({ env, executionCtx }),
      service.getSnapshot({ env, executionCtx }),
    ]);

    expect(snapA).not.toBeNull();
    expect(snapB).not.toBeNull();
    expect(db.getProductQueries()).toBe(2);
    expect(kv.put).toHaveBeenCalledTimes(1);
    expect(executionCtx.waitUntil).toHaveBeenCalledTimes(1);
    await Promise.all(waitUntilCalls);

    // 严格最小字段白名单：零成本与采购敏感字段
    const json = JSON.stringify(snapA);
    expect(json).not.toContain('cost_price');
    expect(json).not.toContain('min_cost_price');
    expect(json).not.toContain('supplier_sku');
    expect(json).not.toContain('suggested_purchase_price');
    expect(snapA.items[0]).toEqual({
      id: 'p-1',
      name: '雪松香薰蜡烛',
      brand: 'ASTIER',
      series: 'Winter',
      category: '香薰蜡烛',
      spu: 'SPU-01',
      productCode: 'PC-01',
      status: 'active',
      primaryImage: '/file/img-1',
      currency: 'CNY',
      price: 490,
      availableQuantity: 5,
    });
    expect(snapA.brands).toEqual(['ASTIER', 'trudon']);
    expect(snapA.upstreamCodesComplete).toBe(true);

    // 热命中：0 次 D1 读
    const snapC = await service.getSnapshot({ env, executionCtx });
    expect(snapC).toBe(snapB);
    expect(db.getProductQueries()).toBe(2);

    // 变更 MANAGE_PRODUCTS 代际后立即切换新 Key 并重建
    await bumpCacheGeneration(env, [CACHE_SCOPES.MANAGE_PRODUCTS]);
    const snapD = await service.getSnapshot({ env, executionCtx });
    expect(snapD).not.toBeNull();
    expect(snapD.generation).not.toBe(snapA.generation);
    expect(db.getProductQueries()).toBe(3);
  });

  it('gracefully degrades to null when KV is missing, KV throws, or catalog exceeds 6000 products, and bounds upstream codes > 15000', async () => {
    const service = new ManageProductSuggestSnapshotService();
    const normalDb = createMockDb({ products: [] });

    // 1. 缺 KV -> null
    expect(await service.getSnapshot({ env: { DB: normalDb } })).toBeNull();

    // 2. KV 抛异常 -> null 且绝不写缓存
    const brokenKv = {
      get: vi.fn(async () => {
        throw new Error('KV outage');
      }),
      put: vi.fn(),
    };
    expect(await service.getSnapshot({ env: { DB: normalDb, KV: brokenKv } })).toBeNull();
    expect(brokenKv.put).not.toHaveBeenCalled();

    // 3. 商品超过 6000 行 -> null（避免静默截断）
    const kv = createMockKv();
    const oversizedDb = createMockDb({
      products: Array.from({ length: 6001 }, (_, idx) => ({
        id: `p-${idx}`,
        name: `商品-${idx}`,
        images: '[]',
        status: 'active',
      })),
    });
    expect(await service.getSnapshot({ env: { DB: oversizedDb, KV: kv } })).toBeNull();
    expect(kv.put).not.toHaveBeenCalled();

    // 4. 上游款号超过 15000 行 -> 保留商品快照但标记 upstreamCodesComplete = false
    const manyCodesDb = createMockDb({
      products: [{ id: 'p-1', name: '雪松蜡烛', images: '[]', status: 'active' }],
      upstreamCodes: Array.from({ length: 15001 }, (_, idx) => ({
        product_id: 'p-1',
        system_code: `SYS-${idx}`,
        supplier_code: `SUP-${idx}`,
        system_code_norm: `SYS${idx}`,
        supplier_code_norm: `SUP${idx}`,
      })),
    });
    const snap = await service.getSnapshot({ env: { DB: manyCodesDb, KV: kv } });
    expect(snap).not.toBeNull();
    expect(snap.upstreamCodesComplete).toBe(false);
    expect(snap.upstreamCodes).toEqual([]);
  });

  it('filters pinyin recall by active, archived, or all status accurately', () => {
    const service = new ManageProductSuggestSnapshotService();
    const snapshot = {
      items: [
        { id: 'p-active', name: '雪松香薰蜡烛', brand: 'A', series: '', category: '香薰蜡烛', status: 'active' },
        { id: 'p-archived', name: '雪松香薰礼盒', brand: 'A', series: '', category: '香薰蜡烛', status: 'archived' },
      ],
    };

    expect(service.resolvePinyinRecallFromSnapshot(snapshot, 'xsxx', { status: 'active' }).productIds).toEqual([
      'p-active',
    ]);
    expect(service.resolvePinyinRecallFromSnapshot(snapshot, 'xsxx', { status: 'archived' }).productIds).toEqual([
      'p-archived',
    ]);
    expect(
      service.resolvePinyinRecallFromSnapshot(snapshot, 'xsxx', { status: 'all' }).productIds.sort()
    ).toEqual(['p-active', 'p-archived']);
  });
});
