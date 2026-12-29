import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildAsciiPrefixUpperBound,
  getSnapshotImageRefs,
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

  it('supports full-dimension queryCatalogFromSnapshot (filtering, sorting, linked facets) and loadSearchExtraProductIds', async () => {
    const service = new SalesCatalogSnapshotService();
    const snapshot = {
      generation: '2',
      builtAt: Date.now(),
      categories: [
        { id: 'cat_tableware', name: '餐桌器皿', parentId: null, sortOrder: 10 },
        { id: 'cat_tw_soup_plate', name: '汤盘', parentId: 'cat_tableware', sortOrder: 120 },
        { id: 'cat_tw_small_dish', name: '小碟', parentId: 'cat_tableware', sortOrder: 160 },
        { id: 'cat_stationery', name: '文具出版', parentId: null, sortOrder: 50 },
        { id: 'cat_st_book', name: '艺术画册', parentId: 'cat_stationery', sortOrder: 540 },
      ],
      items: [
        {
          id: 'p-1',
          name: '阿德莱德白瓷汤盘',
          brand: 'Astier de Villatte',
          series: 'Adelaide',
          category: '汤盘',
          spu: 'ADV-001',
          productCode: 'P001',
          primaryImage: 'img-1',
          hasImages: true,
          currency: 'CNY',
          price: 980,
          available: 4,
          alertThreshold: 10,
          weight: 100,
          createdAt: 100,
          updatedAt: 200,
          catIds: ['cat_tw_soup_plate'],
        },
        {
          id: 'p-2',
          name: '迷宫小碟',
          brand: 'Astier de Villatte',
          series: 'Labyrinthe',
          category: '小碟',
          spu: 'ADV-002',
          productCode: 'P002',
          primaryImage: null,
          hasImages: false,
          currency: 'CNY',
          price: 0,
          available: 2,
          alertThreshold: 5,
          weight: 100,
          createdAt: 300,
          updatedAt: 400,
          catIds: ['cat_tw_small_dish'],
        },
        {
          id: 'p-3',
          name: '巴黎艺术画册',
          brand: 'Trudon',
          series: 'Edition',
          category: '艺术画册',
          spu: 'TRD-003',
          productCode: 'P003',
          primaryImage: 'img-3',
          hasImages: true,
          currency: 'CNY',
          price: 320,
          available: 0,
          alertThreshold: 5,
          weight: 10,
          createdAt: 500,
          updatedAt: 600,
          catIds: ['cat_st_book'],
        },
      ],
    };

    // 1. 综合推荐排序（瓷器 100 > 文具 10；同权重有图优先）+ 联动分面
    const recRes = service.queryCatalogFromSnapshot(snapshot, {
      stockState: 'all',
      sortBy: 'recommended',
      includeFilters: true,
    });
    expect(recRes.pageIds).toEqual(['p-1', 'p-2', 'p-3']);
    expect(recRes.filters.brands).toEqual(['Astier de Villatte', 'Trudon']);

    // 2. 价格升序：0 元商品沉底
    const priceAsc = service.queryCatalogFromSnapshot(snapshot, {
      stockState: 'all',
      sortBy: 'price',
      sortOrder: 'asc',
    });
    expect(priceAsc.pageIds).toEqual(['p-3', 'p-1', 'p-2']);

    // 3. 价格上限 maxPrice=0 仅匹配未定价商品
    const unpriced = service.queryCatalogFromSnapshot(snapshot, {
      stockState: 'all',
      maxPrice: 0,
    });
    expect(unpriced.pageIds).toEqual(['p-2']);

    // 4. 大类筛选 + 品牌联动 omit（brands 仅受 category/series 约束，不受当前 brand 筛选自锁）
    const catBrandRes = service.queryCatalogFromSnapshot(snapshot, {
      stockState: 'all',
      categories: ['餐桌器皿'],
      brands: ['Astier de Villatte'],
      includeFilters: true,
    });
    expect(catBrandRes.total).toBe(2);
    expect(catBrandRes.filters.series).toEqual(['Adelaide', 'Labyrinthe']);

    // 5. 多词搜索 + extraMatchedProductIds（如 FTS 描述/变体 SKU 召回）
    const extraRes = service.queryCatalogFromSnapshot(snapshot, {
      stockState: 'all',
      search: 'DESC-ONLY-SKU',
      extraMatchedProductIds: new Set(['p-3']),
    });
    expect(extraRes.pageIds).toEqual(['p-3']);

    // 6. loadSearchExtraProductIds：纯中文不查询变体/上游码表；纯拼音只走范围前缀不触发 %LIKE%；含数字款号正确召回
    const queriedSqls = [];
    const mockSearchDb = {
      prepare: vi.fn((sql) => {
        queriedSqls.push(sql);
        const stmt = {
          bind: vi.fn(() => stmt),
          first: vi.fn(async () => ({ name: 'products_fts' })),
          all: vi.fn(async () => {
            if (sql.includes('products_fts')) return { results: [{ product_id: 'p-fts' }] };
            if (sql.includes('product_variants')) return { results: [{ product_id: 'p-pv' }] };
            if (sql.includes('variant_upstream_codes')) return { results: [{ product_id: 'p-vuc' }] };
            return { results: [] };
          }),
        };
        return stmt;
      }),
    };

    const cjkIds = await service.loadSearchExtraProductIds(mockSearchDb, '白瓷汤盘');
    expect([...cjkIds]).toEqual(['p-fts']);
    expect(queriedSqls.some((s) => s.includes('FROM products_fts') && s.includes('CROSS JOIN'))).toBe(true);
    expect(queriedSqls.some((s) => s.includes('product_variants'))).toBe(false);
    expect(queriedSqls.some((s) => s.includes('variant_upstream_codes'))).toBe(false);

    // 纯拼音输入（无数字）：只允许 B-Tree 范围前缀查，绝不触发 %LIKE% 全表扫描
    queriedSqls.length = 0;
    const emptyRangeDb = {
      prepare: vi.fn((sql) => {
        queriedSqls.push(sql);
        const stmt = {
          bind: vi.fn(() => stmt),
          first: vi.fn(async () => ({ name: 'products_fts' })),
          all: vi.fn(async () => ({ results: [] })),
        };
        return stmt;
      }),
    };
    await service.loadSearchExtraProductIds(emptyRangeDb, 'baici');
    expect(queriedSqls.some((s) => s.includes('LIKE ?'))).toBe(false);
    expect(queriedSqls.some((s) => s.includes('system_code_norm >= ? AND system_code_norm < ?'))).toBe(true);

    queriedSqls.length = 0;
    const codeIds = await service.loadSearchExtraProductIds(mockSearchDb, 'ADV001');
    expect([...codeIds].sort()).toEqual(['p-fts', 'p-pv', 'p-vuc']);
    expect(queriedSqls.some((s) => s.includes('product_variants'))).toBe(true);
    expect(queriedSqls.some((s) => s.includes('variant_upstream_codes'))).toBe(true);
    expect(buildAsciiPrefixUpperBound('AST')).toBe('ASU');
    expect(buildAsciiPrefixUpperBound('ADV001')).toBe('ADV002');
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

  it('avoids cross-request Promise sharing on concurrent cold builds, supports allowBuild=false, never scans variants/variant_images, and aborts on D1 quota errors without poisoning KV', async () => {
    const kv = createMockKv();
    let productsQueryCalls = 0;
    const seenSql = [];
    const waitUntilCalls = [];
    const executionCtx = {
      waitUntil: vi.fn((promise) => {
        waitUntilCalls.push(promise);
      }),
    };
    const db = {
      prepare: vi.fn((sql) => {
        seenSql.push(sql);
        const stmt = {
          bind: vi.fn(() => stmt),
          first: vi.fn(async () => null),
          all: vi.fn(async () => {
            if (sql.includes('LIMIT 0')) return { results: [] };
            if (sql.includes('FROM products p')) {
              productsQueryCalls += 1;
              await new Promise((resolve) => setTimeout(resolve, 15));
              return {
                results: [
                  {
                    id: 'p-1',
                    name: '白瓷杯',
                    brand: 'BrandA',
                    series: 'S1',
                    category: '茶杯',
                    images: JSON.stringify(['/file/hash-1', '/file/hash-1-gallery-2']),
                    price: 100,
                    available: 2,
                    weight: 50,
                  },
                  {
                    id: 'p-2',
                    name: '玻璃壶',
                    brand: 'BrandB',
                    series: 'S2',
                    category: '茶壶',
                    images: JSON.stringify(['img-2']),
                    price: 200,
                    available: 3,
                    weight: 60,
                  },
                ],
              };
            }
            return { results: [] };
          }),
        };
        return stmt;
      }),
    };

    const service = new SalesCatalogSnapshotService();
    const env = { DB: db, KV: kv };

    // 1. allowBuild=false（供 /file/:id Tier 1 使用）：冷未命中必须立即返回 null 且 0 次 D1 查询
    const coldReadOnly = await service.getSnapshot({ env, executionCtx }, { allowBuild: false });
    expect(coldReadOnly).toBeNull();
    expect(productsQueryCalls).toBe(0);
    expect(kv.put).not.toHaveBeenCalled();

    const [snapA, snapB] = await Promise.all([
      service.getSnapshot({ env, executionCtx }),
      service.getSnapshot({ env, executionCtx }),
    ]);

    // 2. Workers-safe：并发冷请求各自独立构建（严禁跨请求 await 同一 Promise 触发 workerd 500），
    //    同时通过数值租约抑止并发重复 KV 写放大（仅触发 1 次 kv.put 且经 waitUntil 异步落盘）
    expect(snapB).not.toBeNull();
    expect(productsQueryCalls).toBe(2);
    expect(kv.put).toHaveBeenCalledTimes(1);
    expect(executionCtx.waitUntil).toHaveBeenCalledTimes(1);
    await Promise.all(waitUntilCalls);

    // 3. 免费额度守卫：快照冷建绝不扫描 product_variants / variant_images（杜绝 2.2 万行/次读放大）
    expect(seenSql.some((s) => s.includes('variant_images') || s.includes('product_variants'))).toBe(
      false
    );

    // 4. 后续热读（含 allowBuild=false）直接命中 Isolate 有界同步内存缓存（零 D1 读）
    const snapC = await service.getSnapshot({ env, executionCtx }, { allowBuild: false });
    expect(productsQueryCalls).toBe(2);
    expect(snapC).not.toBeNull();

    // 5. Tier 1 零额外读取校验：覆盖商品主图与全部副图（含原始值与剥离 /file/ 前缀值）
    const refs = getSnapshotImageRefs(snapA);
    expect(refs?.has('/file/hash-1')).toBe(true);
    expect(refs?.has('hash-1')).toBe(true);
    expect(refs?.has('/file/hash-1-gallery-2')).toBe(true);
    expect(refs?.has('hash-1-gallery-2')).toBe(true);
    expect(refs?.has('img-2')).toBe(true);

    // 6. 下发前端的精简目录索引不包含服务端鉴权专用的 imageRefs 数组
    const clientIndex = service.toClientCatalogIndex(snapA);
    expect('imageRefs' in clientIndex).toBe(false);

    // 7. D1 超额/故障（非 no such table）绝不能把残缺空分类写入 KV
    resetSalesCatalogSnapshotCache();
    const freshKv = createMockKv();
    const quotaFailDb = {
      prepare: vi.fn((sql) => {
        const stmt = {
          bind: vi.fn(() => stmt),
          first: vi.fn(async () => null),
          all: vi.fn(async () => {
            if (sql.includes('LIMIT 0')) return { results: [] };
            if (sql.includes('FROM product_categories')) {
              throw new Error('Your account has exceeded D1 free tier daily row read limit [code: 7500]');
            }
            if (sql.includes('FROM products p')) {
              return { results: [{ id: 'p-1', name: '白瓷杯', images: '[]', price: 100, available: 1 }] };
            }
            return { results: [] };
          }),
        };
        return stmt;
      }),
    };
    const aborted = await service.getSnapshot({ env: { DB: quotaFailDb, KV: freshKv }, executionCtx });
    expect(aborted).toBeNull();
    expect(freshKv.put).not.toHaveBeenCalled();
  });
});
