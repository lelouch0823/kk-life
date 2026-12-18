import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SalesCatalogSnapshotService,
  resetSalesCatalogSnapshotCache,
} from '../SalesCatalogSnapshotService.js';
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

function createMockDb({ products = [], productCategories = [], categories = [], hasCol = true } = {}) {
  let queryCount = 0;
  return {
    getQueryCount: () => queryCount,
    prepare: vi.fn((sql) => {
      const stmt = {
        bind: vi.fn(() => stmt),
        first: vi.fn(async () => {
          queryCount += 1;
          return null;
        }),
        all: vi.fn(async () => {
          queryCount += 1;
          if (sql.includes('LIMIT 0')) {
            if (!hasCol) {
              throw new Error('no such column: is_boutique_vm');
            }
            return { results: [] };
          }
          if (sql.includes('FROM products p')) {
            return { results: products };
          }
          if (sql.includes('FROM product_categories pc')) {
            return { results: productCategories };
          }
          if (sql.includes('FROM categories')) {
            return { results: categories };
          }
          return { results: [] };
        }),
      };
      return stmt;
    }),
  };
}

describe('SalesCatalogSnapshotService', () => {
  beforeEach(() => {
    resetSalesCatalogSnapshotCache();
    resetCacheGenerationMemo();
  });

  it('builds snapshot from D1 on cold miss, caches in KV and memory, and switches on generation bump', async () => {
    const kv = createMockKv();
    const db = createMockDb({
      products: [
        {
          id: 'p-1',
          name: '白瓷汤盘',
          brand: 'Astier de Villatte',
          series: 'Adelaide',
          category: '深盘与汤盘',
          spu: 'SPU-001',
          product_code: 'P001',
          images: JSON.stringify(['img-1']),
          currency: 'CNY',
          price: 880,
          available: 5,
          alert_threshold: 10,
          weight: 100,
          // 即使 DB 行里意外混入敏感字段，快照白名单也必须彻底剔除
          cost_price: 200,
          supplier_sku: 'SECRET-SKU',
          suggested_purchase_price: 180,
        },
        {
          id: 'p-2',
          name: '艺术杂志',
          brand: 'Kinfolk',
          series: 'Issue',
          category: '杂志与书刊',
          spu: 'SPU-002',
          product_code: 'P002',
          images: JSON.stringify([]),
          currency: 'CNY',
          price: 160,
          available: 0,
          alert_threshold: 5,
          weight: 10,
        },
      ],
      productCategories: [{ product_id: 'p-1', category_id: 'cat_deep_plate' }],
      categories: [
        { id: 'cat_tableware', name: '餐具与茶具', parent_id: null, sort_order: 1 },
        { id: 'cat_deep_plate', name: '深盘与汤盘', parent_id: 'cat_tableware', sort_order: 2 },
        { id: 'cat_stationery', name: '文具与书刊', parent_id: null, sort_order: 6 },
        { id: 'cat_magazine', name: '杂志与书刊', parent_id: 'cat_stationery', sort_order: 1 },
      ],
    });

    const service = new SalesCatalogSnapshotService();
    const env = { DB: db, KV: kv };

    // 1. 冷启动：读取 D1 并写入 KV
    const snap1 = await service.getSnapshot({ env });
    expect(snap1).not.toBeNull();
    expect(snap1.items).toHaveLength(2);
    expect(kv.put).toHaveBeenCalledTimes(1);

    // 严格校验销售快照白名单：禁止包含采购/成本字段
    const itemJson = JSON.stringify(snap1.items[0]);
    expect(itemJson).not.toContain('cost_price');
    expect(itemJson).not.toContain('supplier_sku');
    expect(itemJson).not.toContain('suggested_purchase_price');

    const queriesAfterCold = db.getQueryCount();

    // 2. 热命中：命中 15s Isolate 内存缓存，不再查 D1 也不再查 KV 快照
    const snap2 = await service.getSnapshot({ env });
    expect(snap2).toBe(snap1);
    expect(db.getQueryCount()).toBe(queriesAfterCold);

    // 3. 模拟代际递增（商品/库存/分类变更后）：立即切换新 Key 并重建快照
    await bumpCacheGeneration(env, [CACHE_SCOPES.SALES_PRODUCTS]);
    const snap3 = await service.getSnapshot({ env });
    expect(snap3).not.toBeNull();
    expect(snap3.generation).not.toBe(snap1.generation);
    expect(kv.put).toHaveBeenCalledTimes(3); // 1st snapshot + gen bump + 2nd snapshot
  });

  it('computes facets, discovery, suggestions, and pinyin recall accurately from snapshot', () => {
    const service = new SalesCatalogSnapshotService();
    const snapshot = {
      generation: '1',
      builtAt: Date.now(),
      categories: [
        { id: 'cat_tableware', name: '餐具与茶具', parentId: null, sortOrder: 1 },
        { id: 'cat_deep_plate', name: '深盘与汤盘', parentId: 'cat_tableware', sortOrder: 2 },
        { id: 'cat_fragrance', name: '香氛与蜡烛', parentId: null, sortOrder: 3 },
        { id: 'cat_candle', name: '香氛蜡烛与补充装', parentId: 'cat_fragrance', sortOrder: 1 },
      ],
      items: [
        {
          id: 'p-1',
          name: '阿德莱德白瓷汤盘',
          brand: 'Astier de Villatte',
          series: 'Adelaide',
          category: '深盘与汤盘',
          spu: 'ADV-001',
          productCode: 'P001',
          primaryImage: 'img-1',
          currency: 'CNY',
          price: 980,
          available: 4,
          alertThreshold: 10,
          weight: 100,
          catIds: ['cat_deep_plate'],
        },
        {
          id: 'p-2',
          name: '巴黎香氛蜡烛',
          brand: 'Trudon',
          series: 'Classic',
          category: '香氛蜡烛与补充装',
          spu: 'TRD-002',
          productCode: 'P002',
          primaryImage: 'img-2',
          currency: 'CNY',
          price: 680,
          available: 0,
          alertThreshold: 5,
          weight: 70,
          catIds: ['cat_candle'],
        },
      ],
    };

    // Facets: in_stock vs all vs out_of_stock vs low_stock
    const inStockFacets = service.buildFacetsFromSnapshot(snapshot, { stockState: 'in_stock' });
    expect(inStockFacets.total).toBe(1);
    expect(inStockFacets.filters.brands).toEqual(['Astier de Villatte']);

    const allFacets = service.buildFacetsFromSnapshot(snapshot, { stockState: 'all' });
    expect(allFacets.total).toBe(2);
    expect(allFacets.filters.brands).toEqual(['Astier de Villatte', 'Trudon']);

    const outFacets = service.buildFacetsFromSnapshot(snapshot, { stockState: 'out_of_stock' });
    expect(outFacets.total).toBe(1);
    expect(outFacets.filters.brands).toEqual(['Trudon']);

    const lowFacets = service.buildFacetsFromSnapshot(snapshot, { stockState: 'low_stock' });
    expect(lowFacets.total).toBe(1);

    // Discovery
    const discovery = service.buildDiscoveryFromSnapshot(snapshot);
    expect(discovery.mode).toBe('discovery');
    expect(discovery.discovery.featuredProducts).toHaveLength(2);
    expect(discovery.discovery.hotKeywords.length).toBeGreaterThan(0);

    // Suggestions (pinyin + upstream code)
    const pinyinSuggest = service.buildSuggestionsFromSnapshot(snapshot, 'tp', 10);
    expect(pinyinSuggest.mode).toBe('suggest');
    expect(pinyinSuggest.suggestions.some((s) => s.type === 'product' && s.id === 'p-1')).toBe(true);

    // Pinyin recall
    const recall = service.resolvePinyinRecallFromSnapshot(snapshot, 'adld');
    expect(recall.productIds).toContain('p-1');
  });

  it('gracefully falls back to null when KV is missing, throws, or schema column is absent', async () => {
    const service = new SalesCatalogSnapshotService();

    // Missing KV
    const db = createMockDb();
    expect(await service.getSnapshot({ env: { DB: db } })).toBeNull();

    // KV throws on get
    const brokenKv = {
      get: vi.fn(async () => {
        throw new Error('KV transient outage');
      }),
      put: vi.fn(),
    };
    expect(await service.getSnapshot({ env: { DB: db, KV: brokenKv } })).toBeNull();

    // Missing projection column (pre-migration 0127)
    const oldDb = createMockDb({ hasCol: false });
    const kv = createMockKv();
    expect(await service.getSnapshot({ env: { DB: oldDb, KV: kv } })).toBeNull();
    expect(kv.put).not.toHaveBeenCalled();

    // Exceeds SNAPSHOT_PRODUCT_LIMIT (6001 rows returned) -> returns null instead of silent truncation
    const oversizedProducts = Array.from({ length: 6001 }, (_, idx) => ({
      id: `p-${idx + 1}`,
      name: `商品-${idx + 1}`,
      brand: 'Brand',
      series: 'Series',
      category: '餐盘',
      images: '[]',
      price: 100,
      available: 1,
      weight: 100,
    }));
    const oversizedDb = createMockDb({ products: oversizedProducts });
    expect(await service.getSnapshot({ env: { DB: oversizedDb, KV: kv } })).toBeNull();
    expect(kv.put).not.toHaveBeenCalled();
  });
});
