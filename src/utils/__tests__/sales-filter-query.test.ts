import { describe, expect, it } from 'vitest';
import {
  AUTHORITATIVE_CATEGORY_TREE,
  SELLABLE_CATEGORY_TREE,
} from '../../../shared/utils/category-taxonomy.js';
import {
  applyCategoryIntentSelection,
  areSalesRouteQueriesEqual,
  buildSalesFilterRouteQuery,
  buildSearchFilterIntentSuggestions,
  filterSellableCategoryGroups,
  getUnmappedFlatCategories,
  parseSalesFilterRouteQuery,
  resolveActiveMajorCategoryGroup,
  toggleMajorCategorySelection,
  toggleMinorCategorySelection,
} from '../sales-filter-query';

describe('sales-filter-query utils', () => {
  const fullSellableGroups = SELLABLE_CATEGORY_TREE.map((group) => ({
    id: group.id,
    name: group.name,
    count: group.children.length * 10,
    children: group.children.map((child) => ({
      id: child.id,
      name: child.name,
      count: 10,
    })),
  }));

  it('round-trips ALL 6 sellable major categories, ALL 30 minor categories, and special-char legacy categories through route query cleanly', () => {
    // 1. 全量 6 大类与 30 细类逐一 URL 编解码无损往返（含中文顿号“、”）
    for (const group of fullSellableGroups) {
      const majorQ = buildSalesFilterRouteQuery('', {
        stockState: 'in_stock',
        categories: [group.name],
      });
      const majorParsed = parseSalesFilterRouteQuery(majorQ);
      expect(majorParsed.filters.categories).toEqual([group.name]);
      expect(areSalesRouteQueriesEqual(majorQ, majorQ)).toBe(true);

      for (const child of group.children) {
        const minorQ = buildSalesFilterRouteQuery('  测试  ', {
          stockState: 'low_stock',
          categories: [child.name],
          brands: ['ASTIER DE VILLATTE'],
          series: ['JOHN DERIAN'],
          sortBy: 'stock',
        });
        const minorParsed = parseSalesFilterRouteQuery(minorQ);
        expect(minorParsed.keyword).toBe('测试');
        expect(minorParsed.filters.categories).toEqual([child.name]);
        expect(minorParsed.filters.stockState).toBe('low_stock');
        expect(minorParsed.filters.brands).toEqual(['ASTIER DE VILLATTE']);
        expect(minorParsed.filters.series).toEqual(['JOHN DERIAN']);
        expect(minorParsed.filters.sortBy).toBe('stock');
        expect(areSalesRouteQueriesEqual(minorQ, minorQ)).toBe(true);
      }
    }

    // 2. 兼容带斜杠的历史扁平品类（如“餐具/周边”）与默认空值清理
    const legacyQ = buildSalesFilterRouteQuery('', { categories: ['餐具/周边', '茶壶、咖啡壶与水壶'] });
    expect(parseSalesFilterRouteQuery(legacyQ).filters.categories).toEqual([
      '餐具/周边',
      '茶壶、咖啡壶与水壶',
    ]);
    expect(buildSalesFilterRouteQuery('羊绒', { stockState: 'all', categories: [] })).toEqual({
      q: '羊绒',
    });
  });

  it('resolves active major group, mutually deduplicates major/minor toggles, and narrows major -> minor cleanly on search intent click across all 30 minors', () => {
    for (const group of fullSellableGroups) {
      expect(resolveActiveMajorCategoryGroup([group.name], fullSellableGroups)?.id).toBe(group.id);

      for (const child of group.children) {
        expect(resolveActiveMajorCategoryGroup([child.name], fullSellableGroups)?.id).toBe(group.id);

        // 先选细类再点大类 -> 互斥收拢为大类
        const promoted = toggleMajorCategorySelection([child.name], group);
        expect(promoted).toEqual([group.name]);

        // 先选大类再点细类 -> 解除大类整选并精确落到细类
        const narrowed = toggleMinorCategorySelection([group.name], group, child.name);
        expect(narrowed).toEqual([child.name]);

        // 搜索意图直达：已选大类时点该大类下的细类意图 -> 必须剥离父大类，精确收敛到子细类！
        const intentNarrowed = applyCategoryIntentSelection(
          [group.name],
          child.name,
          fullSellableGroups
        );
        expect(intentNarrowed).toEqual([child.name]);

        // 搜索意图直达：已选细类时点所属大类意图 -> 必须剥离同组细类并收敛为父大类！
        const intentPromoted = applyCategoryIntentSelection(
          [child.name],
          group.name,
          fullSellableGroups
        );
        expect(intentPromoted).toEqual([group.name]);
      }
    }

    // 跨大类多选时应返回 null（不展开单个大类的子条）
    expect(
      resolveActiveMajorCategoryGroup(['汤盘', '香氛蜡烛'], fullSellableGroups)
    ).toBeNull();

    // 跨大类意图直达应保留另一大类的已选条件
    expect(
      applyCategoryIntentSelection(['餐桌器皿'], '香氛蜡烛', fullSellableGroups)
    ).toEqual(['餐桌器皿', '香氛蜡烛']);
  });

  it('filters out ALL non-sellable groups (boutique VM + dev seed), detects hybrid unmapped flat categories, and builds search intent suggestions', () => {
    const rawWithForbidden = AUTHORITATIVE_CATEGORY_TREE.map((g) => ({
      id: g.id,
      name: g.name,
      children: g.children.map((c) => ({ id: c.id, name: c.name })),
    }));
    const safeGroups = filterSellableCategoryGroups(rawWithForbidden);
    expect(safeGroups).toHaveLength(6);
    expect(safeGroups.map((g) => g.id)).not.toContain('cat_boutique_vm');
    expect(safeGroups.map((g) => g.id)).not.toContain('cat_dev_seed');

    const unmapped = getUnmappedFlatCategories(
      ['汤盘', '限定联名', '香水与香氛试用装', '本地开发演示商品'],
      fullSellableGroups
    );
    expect(unmapped).toEqual(['限定联名']);

    const options = {
      brands: ['ASTIER DE VILLATTE', 'TRUDON'],
      categories: ['平盘', '汤盘', '限定联名', '香水与香氛试用装'],
      categoryGroups: fullSellableGroups,
      series: [],
    };

    const hits = buildSearchFilterIntentSuggestions('盘', options, {
      categories: ['平盘'],
      brands: [],
    });
    expect(hits.some((h) => h.value === '汤盘')).toBe(true);
    expect(hits.some((h) => h.value === '平盘')).toBe(false);

    // 混合自定义品类也可被意图胶囊命中，且非卖品绝不命中
    expect(buildSearchFilterIntentSuggestions('限定', options, {})).toEqual([
      expect.objectContaining({ kind: 'category', value: '限定联名' }),
    ]);
    expect(buildSearchFilterIntentSuggestions('试用装', options, {})).toEqual([]);

    expect(buildSearchFilterIntentSuggestions('trudon', options, {})).toEqual([
      expect.objectContaining({ kind: 'brand', value: 'TRUDON' }),
    ]);

    // 拼音意图直达：输入 tp / zhb 同样命中单一原子中文品类
    expect(
      buildSearchFilterIntentSuggestions('tp', options, {}).some((h) => h.value === '汤盘')
    ).toBe(true);
    expect(
      buildSearchFilterIntentSuggestions('zhb', options, {}).some((h) => h.value === '指环杯')
    ).toBe(true);
  });

  it('round-trips minPrice, maxPrice, and sortOrder cleanly and auto-normalizes reversed price bounds', () => {
    const query = buildSalesFilterRouteQuery('mg', {
      stockState: 'in_stock',
      sortBy: 'price',
      sortOrder: 'asc',
      minPrice: 1500,
      maxPrice: 500,
    });
    expect(query).toEqual({
      q: 'mg',
      stockState: 'in_stock',
      sortBy: 'price',
      sortOrder: 'asc',
      minPrice: '500',
      maxPrice: '1500',
    });

    const parsed = parseSalesFilterRouteQuery(query);
    expect(parsed.keyword).toBe('mg');
    expect(parsed.filters.sortBy).toBe('price');
    expect(parsed.filters.sortOrder).toBe('asc');
    expect(parsed.filters.minPrice).toBe(500);
    expect(parsed.filters.maxPrice).toBe(1500);
    expect(areSalesRouteQueriesEqual(query, query)).toBe(true);
  });
});
