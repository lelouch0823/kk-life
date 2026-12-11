import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { reactive, ref } from 'vue';
import SalesSearchView from '@/views/sales/SalesSearchView.vue';
import SalesFilterDrawer from '@/components/sales/SalesFilterDrawer.vue';

const mocks = vi.hoisted(() => ({
  routerPush: vi.fn(),
  routerReplace: vi.fn().mockResolvedValue(undefined),
  loadSalesProducts: vi.fn(),
}));

const mockRoute = reactive({
  name: 'SalesSearch',
  path: '/sales/search',
  fullPath: '/sales/search?q=%E7%BE%8A%E7%BB%92',
  query: { q: '羊绒' },
});

const productsRef = ref([]);
const loadingRef = ref(false);
const loadingMoreRef = ref(false);
const errorRef = ref('');
const metaRef = ref({ total: 0, page: 1, limit: 12, totalPages: 1 });
const filterOptionsRef = ref({
  brands: ['Loro', 'Celine'],
  categories: ['外套', '围巾'],
  series: ['AW26'],
});

vi.mock('vue-router', () => ({
  useRouter: () => ({
    push: mocks.routerPush,
    replace: mocks.routerReplace,
  }),
  useRoute: () => mockRoute,
}));

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    t: (key, fallbackOrParams) => {
      if (typeof fallbackOrParams === 'string') return fallbackOrParams;
      if (fallbackOrParams && typeof fallbackOrParams === 'object') {
        return `${key}:${JSON.stringify(fallbackOrParams)}`;
      }
      return key;
    },
  }),
}));

vi.mock('@/composables/useSalesProducts', () => ({
  useSalesProducts: () => ({
    products: productsRef,
    loading: loadingRef,
    loadingMore: loadingMoreRef,
    error: errorRef,
    meta: metaRef,
    filterOptions: filterOptionsRef,
    loadSalesProducts: mocks.loadSalesProducts,
  }),
}));

describe('SalesSearchView & SalesFilterDrawer regression suite', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    mockRoute.name = 'SalesSearch';
    mockRoute.path = '/sales/search';
    mockRoute.fullPath = '/sales/search?q=%E7%BE%8A%E7%BB%92';
    mockRoute.query = { q: '羊绒' };
    productsRef.value = [
      {
        id: 'prod-1',
        name: '高定羊绒大衣',
        brand: 'Loro',
        sku: 'COAT-01',
        availableQuantity: 4,
      },
    ];
    loadingRef.value = false;
    loadingMoreRef.value = false;
    errorRef.value = '';
    metaRef.value = { total: 1, page: 1, limit: 12, totalPages: 1 };
    mocks.loadSalesProducts.mockResolvedValue({ ok: true, items: productsRef.value });
  });

  it('preserves keyword and search results when navigating away to ProductDetail under keep-alive', async () => {
    const wrapper = mount(SalesSearchView, {
      global: {
        stubs: {
          AppIcon: true,
          AsyncStatePanel: true,
          SalesProductCard: true,
          SalesFilterDrawer: true,
        },
      },
    });
    await flushPromises();
    const initialCalls = mocks.loadSalesProducts.mock.calls.length;
    expect(initialCalls).toBe(1);

    // 模拟跳转到商品详情页（route.name 改变且 route.query.q 变为 undefined）
    mockRoute.name = 'SalesProductDetail';
    mockRoute.path = '/sales/products/prod-1';
    mockRoute.query = { matchedCode: 'COAT-01' };
    await flushPromises();

    // 绝不清空搜索框或触发后台全量覆盖请求
    expect(mocks.loadSalesProducts).toHaveBeenCalledTimes(initialCalls);
    expect(wrapper.get('input').element.value).toBe('羊绒');
  });

  it('shows searching placeholder instead of 0 count while loading, supports 4 sort tabs with ArrowRight, and clears recent history', async () => {
    loadingRef.value = true;
    productsRef.value = [];
    metaRef.value = { total: 0, page: 1, limit: 12, totalPages: 1 };

    const wrapper = mount(SalesSearchView, {
      global: {
        stubs: {
          AppIcon: true,
          AsyncStatePanel: true,
          SalesProductCard: true,
          SalesFilterDrawer: true,
        },
      },
    });
    await flushPromises();

    expect(wrapper.get('[data-testid="search-loading-meta"]').text()).toContain('正在检索在售商品');
    expect(wrapper.text()).not.toContain('sales.search.foundCount');

    // 最近搜索区块存在并可一键清空
    expect(wrapper.find('[data-testid="search-recent-section"]').exists()).toBe(true);
    await wrapper.get('[data-testid="search-clear-recent"]').trigger('click');
    expect(wrapper.find('[data-testid="search-recent-section"]').exists()).toBe(false);

    // 排序 tab 共 4 项（含名称排序），每项热区 >=44x44 并支持方向键切换
    const tabs = wrapper.findAll('[role="tab"]');
    expect(tabs).toHaveLength(4);
    expect(tabs[0].classes()).toContain('!min-h-11');
    expect(tabs[0].classes()).toContain('!min-w-11');
    await tabs[0].trigger('keydown', { key: 'ArrowRight' });
    await flushPromises();
    expect(mocks.loadSalesProducts).toHaveBeenLastCalledWith(
      expect.objectContaining({ sortBy: 'stock' })
    );
  });

  it('renders SalesFilterDrawer as bottom-sheet with editorial theme, aria-labelledby, auto-expanded hidden brand, and in-drawer reset', async () => {
    const brands = Array.from({ length: 10 }, (_, idx) => `Brand-${idx + 1}`);
    const wrapper = mount(SalesFilterDrawer, {
      attachTo: document.body,
      props: {
        modelValue: true,
        filters: {
          stockState: 'in_stock',
          brands: ['Brand-10'],
          categories: [],
          series: [],
          sortBy: '',
        },
        options: {
          brands,
          categories: ['外套'],
          series: ['AW26'],
        },
        resultCount: 12,
      },
    });
    await flushPromises();

    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog).toBeTruthy();
    expect(dialog.getAttribute('data-modal-placement')).toBe('bottom-sheet');
    expect(dialog.closest('.sales-editorial-theme')).toBeTruthy();
    const labelledBy = dialog.getAttribute('aria-labelledby');
    expect(labelledBy).toBeTruthy();
    expect(document.getElementById(labelledBy)?.textContent).toContain('多维筛选');

    // 第 10 位品牌已被选中，重开抽屉应自动展开品牌列表使其可见
    expect(dialog.textContent).toContain('Brand-10');

    // 点击重置留在抽屉内清空草稿并展示提示（不直接关闭抽屉）
    const resetBtn = dialog.querySelector('[data-testid="filter-reset-btn"]');
    resetBtn.click();
    await flushPromises();
    expect(wrapper.emitted('reset')).toHaveLength(1);
    expect(wrapper.emitted('update:modelValue')).toBeUndefined();
    expect(dialog.querySelector('[data-testid="filter-clear-draft-notice"]')).toBeTruthy();

    // 点击应用后提交空筛选条件并关闭抽屉
    const applyBtn = dialog.querySelector('[data-testid="filter-apply-btn"]');
    applyBtn.click();
    await flushPromises();
    expect(wrapper.emitted('apply')?.[0]).toEqual([
      {
        stockState: 'all',
        brands: [],
        categories: [],
        series: [],
        sortBy: '',
      },
    ]);
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([false]);

    wrapper.unmount();
  });

  it('renders hierarchical categoryGroups in SalesFilterDrawer and mutually deduplicates major vs minor selections', async () => {
    const wrapper = mount(SalesFilterDrawer, {
      attachTo: document.body,
      props: {
        modelValue: true,
        filters: {
          stockState: 'all',
          brands: [],
          categories: [],
          series: [],
          sortBy: '',
        },
        options: {
          brands: ['ASTIER DE VILLATTE'],
          categories: ['平盘与甜品盘', '深盘与汤盘'],
          categoryGroups: [
            {
              id: 'cat_tableware',
              name: '餐桌器皿',
              count: 420,
              children: [
                { id: 'cat_tw_flat_plates', name: '平盘与甜品盘', count: 180 },
                { id: 'cat_tw_deep_plates', name: '深盘与汤盘', count: 95 },
              ],
            },
          ],
          series: [],
        },
      },
    });
    await flushPromises();

    const dialog = document.body.querySelector('[role="dialog"]');
    const groups = dialog.querySelectorAll('[data-testid="filter-category-group"]');
    expect(groups).toHaveLength(1);
    expect(dialog.textContent).toContain('餐桌器皿');
    expect(dialog.textContent).toContain('平盘与甜品盘');

    // 先选二级细类“平盘与甜品盘”，再点“全部本类”应收拢为一级大类“餐桌器皿”
    const findChipButton = (text) =>
      Array.from(dialog.querySelectorAll('button')).find((btn) => btn.textContent.includes(text));

    findChipButton('平盘与甜品盘').click();
    await flushPromises();
    findChipButton('全部本类').click();
    await flushPromises();

    dialog.querySelector('[data-testid="filter-apply-btn"]').click();
    await flushPromises();

    expect(wrapper.emitted('apply')?.[0]?.[0]?.categories).toEqual(['餐桌器皿']);
    wrapper.unmount();
  });

  it('supports drawer quick-search, dimension tab filtering, draft tag removal, and live preview count updates', async () => {
    vi.useFakeTimers();
    const previewFacets = vi.fn().mockResolvedValue({
      ok: true,
      total: 7,
      filters: {
        brands: ['ASTIER DE VILLATTE'],
        categories: ['深盘与汤盘'],
        categoryGroups: [
          {
            id: 'cat_tableware',
            name: '餐瓷与餐桌器皿',
            count: 7,
            children: [{ id: 'cat_tw_deep_plates', name: '深盘与汤盘', count: 7 }],
          },
        ],
        series: ['JOHN DERIAN'],
      },
    });

    const wrapper = mount(SalesFilterDrawer, {
      attachTo: document.body,
      props: {
        modelValue: true,
        filters: {
          stockState: 'all',
          brands: [],
          categories: [],
          series: [],
          sortBy: '',
        },
        options: {
          brands: ['ASTIER DE VILLATTE', 'TRUDON'],
          categories: ['深盘与汤盘', '香氛蜡烛与补充装'],
          categoryGroups: [
            {
              id: 'cat_tableware',
              name: '餐瓷与餐桌器皿',
              count: 20,
              children: [{ id: 'cat_tw_deep_plates', name: '深盘与汤盘', count: 9 }],
            },
            {
              id: 'cat_fragrance',
              name: '家居香氛与香器',
              count: 10,
              children: [{ id: 'cat_fr_candles', name: '香氛蜡烛与补充装', count: 10 }],
            },
          ],
          series: ['JOHN DERIAN'],
        },
        resultCount: 30,
        previewFacets,
      },
    });
    await flushPromises();

    const dialog = document.body.querySelector('[role="dialog"]');
    // 抽屉内快搜“蜡烛”应自动展开并过滤出香氛分组
    const searchInput = dialog.querySelector('[data-testid="filter-drawer-search"] input');
    searchInput.value = '蜡烛';
    searchInput.dispatchEvent(new Event('input'));
    await flushPromises();
    expect(dialog.textContent).toContain('香氛蜡烛与补充装');
    expect(dialog.textContent).not.toContain('深盘与汤盘');

    // 清空快搜并点选“深盘与汤盘”，触发 180ms 实时计数预估
    searchInput.value = '';
    searchInput.dispatchEvent(new Event('input'));
    await flushPromises();

    const deepPlateChip = Array.from(dialog.querySelectorAll('button')).find((b) =>
      b.textContent.includes('深盘与汤盘')
    );
    deepPlateChip.click();
    await flushPromises();

    // 顶部已选摘要条出现
    expect(dialog.querySelector('[data-testid="filter-draft-summary"]')?.textContent).toContain('深盘与汤盘');

    await vi.advanceTimersByTimeAsync(200);
    await flushPromises();
    expect(previewFacets).toHaveBeenCalledWith(
      expect.objectContaining({ categories: ['深盘与汤盘'] })
    );
    expect(dialog.querySelector('[data-testid="filter-apply-btn"]')?.textContent).toContain(
      'sales.filter.applyWithCount:{"count":7}'
    );

    wrapper.unmount();
    vi.useRealTimers();
  });

  it('exposes hierarchical category quick-filter strips and search intent shortcuts in SalesSearchView with URL sync', async () => {
    mockRoute.query = { q: '汤盘' };
    filterOptionsRef.value = {
      brands: ['ASTIER DE VILLATTE'],
      categories: ['平盘与甜品盘', '深盘与汤盘'],
      categoryGroups: [
        {
          id: 'cat_tableware',
          name: '餐瓷与餐桌器皿',
          count: 25,
          children: [
            { id: 'cat_tw_flat_plates', name: '平盘与甜品盘', count: 16 },
            { id: 'cat_tw_deep_plates', name: '深盘与汤盘', count: 9 },
          ],
        },
      ],
      series: ['JOHN DERIAN'],
    };

    const wrapper = mount(SalesSearchView, {
      global: {
        stubs: {
          AppIcon: true,
          AsyncStatePanel: true,
          SalesProductCard: true,
          SalesFilterDrawer: true,
        },
      },
    });
    await flushPromises();

    // 搜索关键词“汤盘”即时命中的品类意图直达条可见
    const intentStrip = wrapper.get('[data-testid="search-intent-strip"]');
    expect(intentStrip.text()).toContain('深盘与汤盘');

    // 点击一级大类胶囊展开二级细类条并同步 URL category 参数
    const catStrip = wrapper.get('[data-testid="search-category-strip"]');
    const majorBtn = catStrip.findAll('button').find((b) => b.text().includes('餐瓷与餐桌器皿'));
    await majorBtn.trigger('click');
    await flushPromises();

    expect(wrapper.find('[data-testid="search-subcategory-strip"]').exists()).toBe(true);
    expect(mocks.loadSalesProducts).toHaveBeenLastCalledWith(
      expect.objectContaining({ categories: ['餐瓷与餐桌器皿'] })
    );
    expect(mocks.routerReplace).toHaveBeenLastCalledWith({
      name: 'SalesSearch',
      query: expect.objectContaining({ q: '汤盘', category: '餐瓷与餐桌器皿' }),
    });

    // 已选一级大类「餐瓷与餐桌器皿」时点击意图直达「深盘与汤盘」，必须剥离父大类，精确切换为 ['深盘与汤盘']
    const intentBtn = wrapper
      .get('[data-testid="search-intent-strip"]')
      .findAll('button')
      .find((b) => b.text().includes('深盘与汤盘'));
    await intentBtn.trigger('click');
    await flushPromises();

    expect(mocks.loadSalesProducts).toHaveBeenLastCalledWith(
      expect.objectContaining({ search: '', categories: ['深盘与汤盘'] })
    );
    expect(mocks.routerReplace).toHaveBeenLastCalledWith({
      name: 'SalesSearch',
      query: { category: '深盘与汤盘' },
    });
  });

  it('renders all 6 sellable groups, blocks dev seed, and exposes hybrid unmapped flat categories in SalesFilterDrawer', async () => {
    const { AUTHORITATIVE_CATEGORY_TREE } = await import(
      '../../../../shared/utils/category-taxonomy.js'
    );
    const fullGroups = AUTHORITATIVE_CATEGORY_TREE.map((g) => ({
      id: g.id,
      name: g.name,
      count: g.children.length,
      children: g.children.map((c) => ({ id: c.id, name: c.name, count: 1 })),
    }));

    const wrapper = mount(SalesFilterDrawer, {
      attachTo: document.body,
      props: {
        modelValue: true,
        filters: {
          stockState: 'all',
          brands: [],
          categories: [],
          series: [],
          sortBy: '',
        },
        options: {
          brands: ['ASTIER DE VILLATTE'],
          categories: ['深盘与汤盘', '限定联名', '本地开发演示商品'],
          categoryGroups: fullGroups,
          series: [],
        },
      },
    });
    await flushPromises();

    const dialog = document.body.querySelector('[role="dialog"]');
    const renderedGroups = dialog.querySelectorAll('[data-testid="filter-category-group"]');
    expect(renderedGroups).toHaveLength(6);
    expect(dialog.textContent).not.toContain('专柜物料与试用装');
    expect(dialog.textContent).not.toContain('测试与待清理商品');
    expect(dialog.textContent).not.toContain('本地开发演示商品');

    // 未归入权威树的在售自定义品类仍可见并可勾选应用
    const extraFlat = dialog.querySelector('[data-testid="filter-extra-flat-categories"]');
    expect(extraFlat).toBeTruthy();
    expect(extraFlat.textContent).toContain('限定联名');
    extraFlat.querySelector('button').click();
    await flushPromises();

    dialog.querySelector('[data-testid="filter-apply-btn"]').click();
    await flushPromises();
    expect(wrapper.emitted('apply')?.[0]?.[0]?.categories).toEqual(['限定联名']);
    wrapper.unmount();
  });
});
