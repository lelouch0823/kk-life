import { describe, expect, it } from 'vitest';
import {
  buildCategoryGroupsFromItems,
  buildDiscoveryFromSnapshot,
  buildFacetsFromSnapshot,
  buildSuggestionsFromSnapshot,
  compareCaseInsensitive,
  filterItemsByStockState,
  queryCatalogFromSnapshot,
  resolvePinyinRecallFromSnapshot,
} from '../sales-catalog-query.js';

const SNAPSHOT_CATEGORIES = [
  { id: 'cat_tableware', name: '餐桌器皿', parentId: null, sortOrder: 10 },
  { id: 'cat_tw_dinner_plate', name: '餐盘', parentId: 'cat_tableware', sortOrder: 105 },
  { id: 'cat_tw_mugs', name: '马克杯', parentId: 'cat_tableware', sortOrder: 180 },
  { id: 'cat_tw_custom_tea_tray', name: '手工茶托', parentId: 'cat_tableware', sortOrder: 260 },
  { id: 'cat_homedecor', name: '家居陈设', parentId: null, sortOrder: 20 },
  { id: 'cat_hd_vase', name: '花瓶', parentId: 'cat_homedecor', sortOrder: 210 },
  { id: 'cat_fragrance', name: '家居香氛', parentId: null, sortOrder: 30 },
  { id: 'cat_fr_candle', name: '香氛蜡烛', parentId: 'cat_fragrance', sortOrder: 310 },
  { id: 'cat_boutique_vm', name: '专柜物料与试用装', parentId: null, sortOrder: 70 },
  { id: 'cat_vm_props', name: '陈列道具与展示底座', parentId: 'cat_boutique_vm', sortOrder: 730 },
];

function createSampleSnapshot() {
  return {
    categories: SNAPSHOT_CATEGORIES,
    items: [
      {
        id: 'p-1',
        name: '巴黎白瓷大餐盘',
        brand: 'Astier',
        series: 'Simple',
        category: '餐盘',
        catIds: ['cat_tw_dinner_plate', 'cat_tw_custom_tea_tray'],
        spu: 'PLT-001',
        productCode: 'CODE-1001',
        price: 680,
        currency: 'CNY',
        available: 15,
        alertThreshold: 5,
        hasImages: true,
        primaryImage: '/file/p1',
        weight: 80,
        createdAt: 1000,
        updatedAt: 5000,
      },
      {
        id: 'p-2',
        name: '经典手绘马克杯',
        brand: 'Astier',
        series: 'Classic',
        category: '马克杯',
        catIds: ['cat_tw_mugs'],
        spu: 'MUG-002',
        productCode: 'CODE-1002',
        price: 420,
        currency: 'CNY',
        available: 3,
        alertThreshold: 5,
        hasImages: true,
        primaryImage: '/file/p2',
        weight: 80,
        createdAt: 2000,
        updatedAt: 6000,
      },
      {
        id: 'p-3',
        name: '雕塑感浮雕花瓶',
        brand: 'Buly',
        series: 'Atelier',
        category: '花瓶',
        catIds: ['cat_hd_vase'],
        spu: 'VAS-003',
        productCode: 'CODE-1003',
        price: 1200,
        currency: 'CNY',
        available: 0,
        alertThreshold: 5,
        hasImages: false,
        primaryImage: null,
        weight: 90,
        createdAt: 3000,
        updatedAt: 4000,
      },
      {
        id: 'p-4',
        name: '雪松木质香氛蜡烛',
        brand: 'Buly',
        series: 'Wood',
        category: '香氛蜡烛',
        catIds: ['cat_fr_candle'],
        spu: 'CND-004',
        productCode: 'CODE-1004',
        price: 0,
        currency: 'CNY',
        available: 8,
        isLowStock: false,
        hasImages: false,
        primaryImage: null,
        weight: 80,
        createdAt: 4000,
        updatedAt: 7000,
      },
      {
        id: 'p-5',
        name: '定制限量黑陶皿',
        brand: 'alpha',
        series: 'Limited',
        category: '手工茶托',
        catIds: ['cat_tw_custom_tea_tray', 'cat_vm_props'],
        spu: 'BLK-005',
        productCode: 'CODE-1005',
        price: 950,
        currency: 'CNY',
        available: 2,
        isLowStock: true,
        hasImages: true,
        primaryImage: '/file/p5',
        weight: 50,
        createdAt: 2500,
        updatedAt: 5500,
      },
    ],
  };
}

describe('sales-catalog-query engine', () => {
  it('compares strings case-insensitively', () => {
    expect(compareCaseInsensitive('alpha', 'Astier')).toBeLessThan(0);
    expect(compareCaseInsensitive('Astier', 'astier')).toBe(0);
  });

  describe('filterItemsByStockState', () => {
    it('filters by in_stock, out_of_stock, low_stock (explicit boolean & threshold fallback), and all', () => {
      const { items } = createSampleSnapshot();

      expect(filterItemsByStockState(items, 'all').map((i) => i.id)).toEqual([
        'p-1',
        'p-2',
        'p-3',
        'p-4',
        'p-5',
      ]);
      expect(filterItemsByStockState(items, 'in_stock').map((i) => i.id)).toEqual([
        'p-1',
        'p-2',
        'p-4',
        'p-5',
      ]);
      expect(filterItemsByStockState(items, 'out_of_stock').map((i) => i.id)).toEqual(['p-3']);
      // p-2 (available=3 <= threshold=5), p-5 (isLowStock=true); p-4 has isLowStock=false
      expect(filterItemsByStockState(items, 'low_stock').map((i) => i.id)).toEqual(['p-2', 'p-5']);
    });
  });

  describe('buildCategoryGroupsFromItems & buildFacetsFromSnapshot', () => {
    it('aggregates major/minor counts, includes custom child categories, and excludes non-sellable VM categories', () => {
      const snapshot = createSampleSnapshot();
      const groups = buildCategoryGroupsFromItems(snapshot.items, snapshot.categories);

      const tableware = groups.find((g) => g.id === 'cat_tableware');
      expect(tableware).toBeTruthy();
      // p-1 (餐盘 + 手工茶托), p-2 (马克杯), p-5 (手工茶托) => 3 unique products in tableware
      expect(tableware.count).toBe(3);
      expect(tableware.children.map((c) => [c.id, c.count])).toEqual([
        ['cat_tw_dinner_plate', 1],
        ['cat_tw_mugs', 1],
        ['cat_tw_custom_tea_tray', 2],
      ]);
      // Non-sellable VM category must never leak into sellable categoryGroups
      expect(groups.some((g) => g.id === 'cat_boutique_vm')).toBe(false);
    });

    it('falls back to static SELLABLE_CATEGORY_TREE when snapshotCategories is empty', () => {
      const items = [
        { id: 'a', category: '餐盘', available: 5 },
        { id: 'b', category: '家居陈设', available: 2 },
        { id: 'c', category: '未知分类', available: 1 },
      ];
      const groups = buildCategoryGroupsFromItems(items, []);
      expect(groups.map((g) => [g.id, g.count])).toEqual([
        ['cat_tableware', 1],
        ['cat_homedecor', 1],
      ]);
    });

    it('builds sorted facets excluding non-sellable boutique categories', () => {
      const snapshot = createSampleSnapshot();
      const facets = buildFacetsFromSnapshot(snapshot, { stockState: 'in_stock' });
      expect(facets.total).toBe(4);
      expect(facets.filters.brands).toEqual(['alpha', 'Astier', 'Buly']);
      expect(facets.filters.categories).not.toContain('陈列道具与展示底座');
      expect(facets.filters.categories).toContain('餐盘');
      expect(facets.filters.categoryGroups.length).toBeGreaterThan(0);
    });
  });

  describe('resolvePinyinRecallFromSnapshot', () => {
    it('recalls products and categories via full pinyin, initials, and multi-token queries', () => {
      const snapshot = createSampleSnapshot();

      const mugRecall = resolvePinyinRecallFromSnapshot(snapshot, 'makebei');
      expect(mugRecall.productIds).toContain('p-2');
      expect(mugRecall.categoryNames).toContain('马克杯');

      const initialsRecall = resolvePinyinRecallFromSnapshot(snapshot, 'mkb');
      expect(initialsRecall.productIds).toContain('p-2');

      const multiToken = resolvePinyinRecallFromSnapshot(snapshot, 'astier canpan');
      expect(multiToken.productIds).toContain('p-1');

      expect(resolvePinyinRecallFromSnapshot(snapshot, '')).toEqual({
        productIds: [],
        categoryNames: [],
        categoryIds: [],
      });
    });
  });

  describe('queryCatalogFromSnapshot', () => {
    it('supports hierarchical category expansion, price range bounds (including maxPrice=0), and extraMatchedProductIds', () => {
      const snapshot = createSampleSnapshot();

      // Parent major category '餐桌器皿' expands to 餐盘, 马克杯, 手工茶托
      const byMajor = queryCatalogFromSnapshot(snapshot, {
        stockState: 'all',
        categories: ['餐桌器皿'],
      });
      expect(byMajor.total).toBe(3);
      expect(new Set(byMajor.pageIds)).toEqual(new Set(['p-1', 'p-2', 'p-5']));

      // Price range excludes 0-priced p-4 when maxPrice > 0
      const byPrice = queryCatalogFromSnapshot(snapshot, {
        stockState: 'all',
        minPrice: 400,
        maxPrice: 700,
      });
      expect(new Set(byPrice.pageIds)).toEqual(new Set(['p-1', 'p-2']));

      // maxPrice === 0 matches only 0-priced items
      const zeroPrice = queryCatalogFromSnapshot(snapshot, {
        stockState: 'all',
        maxPrice: 0,
      });
      expect(zeroPrice.pageIds).toEqual(['p-4']);

      // Search with extraMatchedProductIds (simulating upstream supplier code hit)
      const withExtra = queryCatalogFromSnapshot(snapshot, {
        stockState: 'all',
        search: 'NONEXISTENT_CODE',
        extraMatchedProductIds: new Set(['p-3']),
      });
      expect(withExtra.pageIds).toEqual(['p-3']);
    });

    it('computes cross-faceted filters without self-locking the active dimension and honors facetsOnly', () => {
      const snapshot = createSampleSnapshot();
      const res = queryCatalogFromSnapshot(snapshot, {
        stockState: 'all',
        brands: ['Astier'],
        categories: ['餐桌器皿'],
        includeFilters: true,
        facetsOnly: true,
      });

      // Matched items: Astier + 餐桌器皿 => p-1, p-2
      expect(res.total).toBe(2);
      expect(res.pageIds).toEqual([]);
      expect(res.limit).toBe(0);
      // Brand facet ignores brand filter so 'alpha' (also in 餐桌器皿) remains selectable!
      expect(res.filters.brands).toEqual(['alpha', 'Astier']);
      // Category facet ignores category filter so Astier's categories stay visible (sorted by localeCompare)
      expect(new Set(res.filters.categories)).toEqual(new Set(['餐盘', '马克杯', '手工茶托']));
      // Series facet applies both brand + category
      expect(res.filters.series).toEqual(['Classic', 'Simple']);
    });

    it('enforces all 5 sort modes with deterministic tie-breakers and pagination clamping', () => {
      const snapshot = createSampleSnapshot();

      // recommended: weight DESC -> in_stock -> hasImages -> createdAt DESC
      // weights: p-3(90, out of stock), p-2(80, in stock, img, created=2000), p-1(80, in stock, img, created=1000), p-4(80, in stock, no img), p-5(50)
      const rec = queryCatalogFromSnapshot(snapshot, { stockState: 'all', sortBy: 'recommended' });
      expect(rec.pageIds).toEqual(['p-3', 'p-2', 'p-1', 'p-4', 'p-5']);

      // price asc: zero-priced p-4 ALWAYS sinks to bottom
      const priceAsc = queryCatalogFromSnapshot(snapshot, {
        stockState: 'all',
        sortBy: 'price',
        sortOrder: 'asc',
      });
      expect(priceAsc.pageIds).toEqual(['p-2', 'p-1', 'p-5', 'p-3', 'p-4']);

      // price desc: zero-priced p-4 STILL sinks to bottom
      const priceDesc = queryCatalogFromSnapshot(snapshot, {
        stockState: 'all',
        sortBy: 'price',
        sortOrder: 'desc',
      });
      expect(priceDesc.pageIds).toEqual(['p-3', 'p-5', 'p-1', 'p-2', 'p-4']);

      // stock desc
      const stockDesc = queryCatalogFromSnapshot(snapshot, {
        stockState: 'all',
        sortBy: 'stock',
        sortOrder: 'desc',
      });
      expect(stockDesc.pageIds).toEqual(['p-1', 'p-4', 'p-2', 'p-5', 'p-3']);

      // updatedAt desc
      const updDesc = queryCatalogFromSnapshot(snapshot, {
        stockState: 'all',
        sortBy: 'updatedAt',
        sortOrder: 'desc',
      });
      expect(updDesc.pageIds).toEqual(['p-4', 'p-2', 'p-5', 'p-1', 'p-3']);

      // Pagination & limit clamping
      const paged = queryCatalogFromSnapshot(snapshot, {
        stockState: 'all',
        sortBy: 'stock',
        sortOrder: 'desc',
        page: 2,
        limit: 2,
      });
      expect(paged.pageIds).toEqual(['p-2', 'p-5']);
      expect(paged.total).toBe(5);

      const clamped = queryCatalogFromSnapshot(snapshot, {
        stockState: 'all',
        page: -3,
        limit: 999,
      });
      expect(clamped.page).toBe(1);
      expect(clamped.limit).toBe(100);
    });
  });

  describe('buildDiscoveryFromSnapshot & buildSuggestionsFromSnapshot', () => {
    it('builds empty-query discovery state with deduplicated hot keywords and featured products', () => {
      const snapshot = createSampleSnapshot();
      const discovery = buildDiscoveryFromSnapshot(snapshot);

      expect(discovery.mode).toBe('discovery');
      expect(discovery.discovery.featuredProducts).toHaveLength(5);
      // p-4 has price=0 -> normalized to null
      const p4 = discovery.discovery.featuredProducts.find((p) => p.id === 'p-4');
      expect(p4.price).toBeNull();
      expect(discovery.discovery.hotKeywords.length).toBeGreaterThan(0);
      expect(discovery.discovery.categories.length).toBeGreaterThan(0);
    });

    it('ranks upstream code exact matches above prefix/contains matches and includes category & brand shortcuts', () => {
      const snapshot = createSampleSnapshot();

      const upstreamHits = new Map([
        ['p-3', { code: 'SUP-900', isExact: true, isPrefix: true }],
        ['p-1', { code: 'SUP-9001', isExact: false, isPrefix: true }],
      ]);

      const res = buildSuggestionsFromSnapshot(snapshot, 'SUP-900', 10, upstreamHits);
      expect(res.mode).toBe('suggest');
      const productSuggs = res.suggestions.filter((s) => s.type === 'product');
      expect(productSuggs[0].id).toBe('p-3');
      expect(productSuggs[0].matchKind).toBe('code');
      expect(productSuggs[0].matchedCode).toBe('SUP-900');
      expect(productSuggs[1].id).toBe('p-1');

      // Category + brand + product blended suggestions for pinyin query
      const catRes = buildSuggestionsFromSnapshot(snapshot, 'canpan', 8);
      expect(catRes.suggestions.some((s) => s.type === 'category' && s.text === '餐盘')).toBe(true);
      expect(catRes.suggestions.some((s) => s.type === 'product' && s.id === 'p-1')).toBe(true);

      const brandRes = buildSuggestionsFromSnapshot(snapshot, 'Astier', 8);
      expect(brandRes.suggestions.some((s) => s.type === 'brand' && s.text === 'Astier')).toBe(true);
    });
  });
});
