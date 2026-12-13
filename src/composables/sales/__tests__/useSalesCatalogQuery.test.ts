import { beforeEach, describe, expect, it, vi } from 'vitest';
import { effectScope, nextTick, reactive, ref } from 'vue';
import type { RouteLocationNormalizedLoaded, Router } from 'vue-router';
import { useSalesCatalogQuery } from '../useSalesCatalogQuery';

describe('useSalesCatalogQuery', () => {
  let mockRoute: {
    name: string;
    path: string;
    query: Record<string, string | string[] | undefined>;
  };
  let replaceSpy: ReturnType<typeof vi.fn>;
  let mockRouter: Router;

  beforeEach(() => {
    mockRoute = reactive({
      name: 'SalesSearch',
      path: '/sales/search',
      query: { q: '汤盘', brand: 'Loro', minPrice: '500', maxPrice: '1500' },
    });
    replaceSpy = vi.fn().mockResolvedValue(undefined);
    mockRouter = { replace: replaceSpy } as unknown as Router;
  });

  it('counts minPrice+maxPrice range as 1 filter and clears omitted filters on browser back navigation', async () => {
    const onExternalQueryChange = vi.fn();
    const scope = effectScope();

    await scope.run(async () => {
      const q = useSalesCatalogQuery({
        route: mockRoute as unknown as RouteLocationNormalizedLoaded,
        router: mockRouter,
        onExternalQueryChange,
      });

      expect(q.keyword.value).toBe('汤盘');
      expect(q.filters.value.brands).toEqual(['Loro']);
      expect(q.filters.value.minPrice).toBe(500);
      expect(q.filters.value.maxPrice).toBe(1500);
      // 1 brand + 1 price range = 2
      expect(q.activeFilterCount.value).toBe(2);

      // 模拟浏览器后退：URL 仅剩 q=汤盘，brand 与 price 消失 -> 必须彻底重置缺失维度
      mockRoute.query = { q: '汤盘' };
      await nextTick();

      expect(onExternalQueryChange).toHaveBeenCalledTimes(1);
      expect(q.filters.value.brands).toEqual([]);
      expect(q.filters.value.minPrice).toBeNull();
      expect(q.filters.value.maxPrice).toBeNull();
      expect(q.activeFilterCount.value).toBe(0);
    });
    scope.stop();
  });

  it('ignores external route query changes while inactive under keep-alive or on another route', async () => {
    const isActive = ref(true);
    const onExternalQueryChange = vi.fn();
    const scope = effectScope();

    await scope.run(async () => {
      const q = useSalesCatalogQuery({
        route: mockRoute as unknown as RouteLocationNormalizedLoaded,
        router: mockRouter,
        isActive: () => isActive.value,
        onExternalQueryChange,
      });

      // 失活并跳往详情页
      isActive.value = false;
      mockRoute.name = 'SalesProductDetail';
      mockRoute.query = {};
      await nextTick();

      expect(onExternalQueryChange).not.toHaveBeenCalled();
      expect(q.keyword.value).toBe('汤盘');
      expect(q.filters.value.brands).toEqual(['Loro']);
    });
    scope.stop();
  });

  it('preserves keyword ref during IME composition when preserveKeywordRef is true', () => {
    mockRoute.query = {};
    const scope = effectScope();
    scope.run(() => {
      const q = useSalesCatalogQuery({
        route: mockRoute as unknown as RouteLocationNormalizedLoaded,
        router: mockRouter,
      });

      q.commitToUrl("m'g", q.filters.value, undefined, { preserveKeywordRef: true });
      expect(q.keyword.value).toBe('');
      expect(replaceSpy).toHaveBeenCalledWith({
        name: 'SalesSearch',
        query: { q: "m'g" },
      });
    });
    scope.stop();
  });
});
