import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { reactive, ref } from 'vue';
import SalesSearchView from '@/views/sales/SalesSearchView.vue';
import SalesFilterDrawer from '@/components/sales/SalesFilterDrawer.vue';

const mocks = vi.hoisted(() => ({
  routerPush: vi.fn(),
  routerReplace: vi.fn().mockResolvedValue(undefined),
  loadSalesProducts: vi.fn(),
  fetchSalesSearchSuggestions: vi.fn(),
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
    fetchSalesSearchSuggestions: mocks.fetchSalesSearchSuggestions,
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
    mocks.fetchSalesSearchSuggestions.mockResolvedValue({
      ok: true,
      mode: 'discovery',
      query: '',
      totalMatched: 0,
      suggestions: [],
      discovery: {
        hotKeywords: [
          { text: '深盘与汤盘', kind: 'category', count: 95 },
          { text: '迷宫碟', kind: 'product', id: 'maze-1' },
          { text: 'ASTIER DE VILLATTE', kind: 'brand' },
        ],
        categories: [{ id: 'cat_tableware', name: '餐瓷与餐桌器皿', count: 420, childrenCount: 7 }],
        featuredProducts: [
          {
            id: 'feat-1',
            name: '大号克劳丁汤盘',
            price: 1100,
            currency: 'CNY',
            primaryImage: 'img-1',
            availableQuantity: 4,
          },
        ],
      },
    });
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

  it('shows searching placeholder while loading, supports sort dropdown (price desc/asc/stock) with keyboard, and toggles grid/row layout', async () => {
    loadingRef.value = true;
    productsRef.value = [];
    metaRef.value = { total: 0, page: 1, limit: 12, totalPages: 1 };

    const wrapper = mount(SalesSearchView, {
      attachTo: document.body,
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

    // 打开「综合 ▾」下拉菜单（Teleport 至 body 解除父级层叠上下文束缚），选择「价格从低到高」
    const sortTrigger = wrapper.get('[data-testid="search-sort-dropdown-trigger"]');
    await sortTrigger.trigger('click');
    await flushPromises();
    expect(document.body.querySelector('[data-testid="search-sort-dropdown-menu"]')).toBeTruthy();

    document.body.querySelector('[data-testid="sort-option-price-asc"]').click();
    await flushPromises();
    expect(mocks.loadSalesProducts).toHaveBeenLastCalledWith(
      expect.objectContaining({ sortBy: 'price', sortOrder: 'asc' })
    );
    expect(document.body.querySelector('[data-testid="search-sort-dropdown-menu"]')).toBeNull();

    // 切换列表 / 双列网格视图
    loadingRef.value = false;
    productsRef.value = [{ id: 'prod-1', name: '迷宫碟', availableQuantity: 3 }];
    await flushPromises();
    expect(wrapper.get('[data-testid="search-results-container"]').attributes('data-layout')).toBe('row');
    await wrapper.get('[data-testid="search-layout-toggle"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid="search-results-container"]').attributes('data-layout')).toBe('grid');
    wrapper.unmount();
  });

  it('renders Discovery Mode (history, guess-you-want, featured) on empty entry and triggers live Pinyin IME suggestions + real-time search while typing', async () => {
    vi.useFakeTimers();
    localStorage.setItem('kk_sales_recent_product_searches', JSON.stringify(['迷宫碟', '汤盘']));
    mockRoute.query = { focus: '1' };
    mockRoute.fullPath = '/sales/search?focus=1';
    productsRef.value = [];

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

    // 发现态：历史搜索可清空、猜你想搜可隐藏/展开、热选卡片可见
    expect(wrapper.find('[data-testid="search-discovery-panel"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="search-recent-section"]').exists()).toBe(true);
    expect(wrapper.findAll('[data-testid="search-guess-item"]').length).toBeGreaterThan(0);
    expect(wrapper.findAll('[data-testid="search-featured-card"]')).toHaveLength(1);

    await wrapper.get('[data-testid="search-toggle-guess-visibility"]').trigger('click');
    expect(wrapper.find('[data-testid="search-guess-hidden-hint"]').exists()).toBe(true);
    await wrapper.get('[data-testid="search-toggle-guess-visibility"]').trigger('click');

    await wrapper.get('[data-testid="search-clear-recent"]').trigger('click');
    expect(wrapper.find('[data-testid="search-recent-section"]').exists()).toBe(false);

    // 模拟输入法 IME 拼音未上屏阶段（compositionstart + compositionupdate "m'g"）实时触发拼音联想 + 实时搜索
    mocks.fetchSalesSearchSuggestions.mockResolvedValueOnce({
      ok: true,
      mode: 'suggest',
      query: "m'g",
      totalMatched: 2,
      suggestions: [
        {
          type: 'product',
          id: 'maze-2',
          text: '小号迷宫碟',
          brand: 'ASTIER DE VILLATTE',
          price: 600,
          matchKind: 'pinyin',
          matchIndices: [2, 3],
        },
      ],
    });

    const inputEl = wrapper.get('input');
    await inputEl.trigger('compositionstart');
    inputEl.element.value = "m'g";
    await inputEl.trigger('compositionupdate');

    await vi.advanceTimersByTimeAsync(120);
    await flushPromises();

    expect(mocks.fetchSalesSearchSuggestions).toHaveBeenLastCalledWith("m'g", { limit: 10 });
    const liveBox = wrapper.get('[data-testid="search-live-suggestions"]');
    expect(liveBox.text()).toContain('小号迷宫碟');
    expect(liveBox.find('mark').text()).toBe('迷宫');

    // 180ms 后同时自动触发实时结果查询
    await vi.advanceTimersByTimeAsync(100);
    await flushPromises();
    expect(mocks.loadSalesProducts).toHaveBeenLastCalledWith(
      expect.objectContaining({ search: "m'g" })
    );

    vi.useRealTimers();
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
    expect(document.getElementById(labelledBy)?.textContent).toContain('全部筛选');

    // 左侧垂直维度栏与价格区间输入均可见
    expect(dialog.querySelector('[data-testid="filter-left-rail"]')).toBeTruthy();
    expect(dialog.querySelector('[data-testid="filter-price-section"]')).toBeTruthy();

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
        sortOrder: '',
        minPrice: null,
        maxPrice: null,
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
    // 抽屉内支持拼音快搜（输入“lz”应匹配并展开“香氛蜡烛与补充装”）
    const searchInput = dialog.querySelector('[data-testid="filter-drawer-search"] input');
    searchInput.value = 'lz';
    searchInput.dispatchEvent(new Event('input'));
    await flushPromises();
    expect(dialog.textContent).toContain('香氛蜡烛与补充装');
    expect(dialog.textContent).not.toContain('深盘与汤盘');

    // 清空快搜并点选“深盘与汤盘”与价格预设“¥500–1,500”，触发 180ms 实时计数预估
    searchInput.value = '';
    searchInput.dispatchEvent(new Event('input'));
    await flushPromises();

    const deepPlateChip = Array.from(dialog.querySelectorAll('button')).find((b) =>
      b.textContent.includes('深盘与汤盘')
    );
    deepPlateChip.click();
    const pricePresetBtn = Array.from(dialog.querySelectorAll('button')).find((b) =>
      b.textContent.includes('¥500–1,500')
    );
    pricePresetBtn.click();
    await flushPromises();

    // 顶部已选摘要条同时出现品类与价格区间标签
    expect(dialog.querySelector('[data-testid="filter-draft-summary"]')?.textContent).toContain('深盘与汤盘');
    expect(dialog.querySelector('[data-testid="filter-draft-summary"]')?.textContent).toContain('priceTagRange');

    await vi.advanceTimersByTimeAsync(200);
    await flushPromises();
    expect(previewFacets).toHaveBeenCalledWith(
      expect.objectContaining({ categories: ['深盘与汤盘'], minPrice: 500, maxPrice: 1500 })
    );
    expect(dialog.querySelector('[data-testid="filter-apply-btn"]')?.textContent).toContain(
      'sales.filter.applyWithCount:{"count":7}'
    );

    wrapper.unmount();
    vi.useRealTimers();
  });

  it('keeps results header uncluttered without duplicate category strips and narrows categories cleanly via live Pinyin suggestion with URL sync', async () => {
    vi.useFakeTimers();
    mockRoute.query = { q: '汤盘', category: '餐桌器皿' };
    filterOptionsRef.value = {
      brands: ['ASTIER DE VILLATTE'],
      categories: ['平盘', '汤盘'],
      categoryGroups: [
        {
          id: 'cat_tableware',
          name: '餐桌器皿',
          count: 25,
          children: [
            { id: 'cat_tw_flat_plate', name: '平盘', count: 16 },
            { id: 'cat_tw_soup_plate', name: '汤盘', count: 9 },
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

    // 搜索结果页不重复渲染两排外露品类胶囊，品类统一收敛在「筛选」抽屉与单行已选标签条中
    expect(wrapper.find('[data-testid="search-category-strip"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="search-subcategory-strip"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="search-active-filters"]').text()).toContain('餐桌器皿');

    // 输入拼音「tp」触发实时联想中的品类直达项，点击后应剥离父大类并精确收敛到 ['汤盘']
    mocks.fetchSalesSearchSuggestions.mockResolvedValueOnce({
      ok: true,
      mode: 'suggest',
      query: 'tp',
      totalMatched: 9,
      suggestions: [
        {
          type: 'category',
          id: 'cat:汤盘',
          text: '汤盘',
          value: '汤盘',
          parentName: '餐桌器皿',
          count: 9,
          matchIndices: [0, 1],
          matchKind: 'pinyin',
        },
      ],
    });
    const input = wrapper.get('input');
    await input.setValue('tp');
    await vi.advanceTimersByTimeAsync(120);
    await flushPromises();

    await wrapper.get('[data-testid="suggest-item-category"]').trigger('click');
    await flushPromises();

    expect(mocks.loadSalesProducts).toHaveBeenLastCalledWith(
      expect.objectContaining({ search: '', categories: ['汤盘'] })
    );
    expect(mocks.routerReplace).toHaveBeenLastCalledWith({
      name: 'SalesSearch',
      query: { category: '汤盘' },
    });

    vi.useRealTimers();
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
          categories: ['汤盘', '限定联名', '本地开发演示商品'],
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

  it('resets browseAllActive when re-activated on empty discovery route under keep-alive and supports keyboard navigation in live suggestions', async () => {
    vi.useFakeTimers();
    const { defineComponent, h, KeepAlive } = await import('vue');
    const showSearch = ref(true);

    mockRoute.query = { browse: '1' };
    mockRoute.fullPath = '/sales/search?browse=1';

    const Host = defineComponent({
      setup() {
        return () =>
          h(KeepAlive, null, [
            showSearch.value
              ? h(SalesSearchView)
              : h('div', { 'data-testid': 'other-tab' }, 'catalog'),
          ]);
      },
    });

    const wrapper = mount(Host, {
      attachTo: document.body,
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
    expect(wrapper.find('[data-testid="search-discovery-panel"]').exists()).toBe(false);

    // 切走失活后，模拟从选品页搜索栏重新进入无参 /sales/search
    showSearch.value = false;
    await flushPromises();

    mockRoute.query = {};
    mockRoute.fullPath = '/sales/search';
    showSearch.value = true;
    await flushPromises();

    // 重新激活后 browseAllActive 正确归零，恢复展示搜索发现面板
    expect(wrapper.find('[data-testid="search-discovery-panel"]').exists()).toBe(true);

    // 输入关键词触发联想：校验无 role="option" 包裹多按钮违规，且支持搜索框 ArrowDown -> 聚焦候选 -> Escape 归焦
    mocks.fetchSalesSearchSuggestions.mockResolvedValueOnce({
      ok: true,
      mode: 'suggest',
      query: '茶',
      totalMatched: 1,
      suggestions: [
        {
          type: 'product',
          id: 'cup-1',
          text: '白瓷茶杯',
          brand: 'ASTIER DE VILLATTE',
          price: 680,
        },
      ],
    });

    const input = wrapper.get('input');
    await input.setValue('茶');
    await vi.advanceTimersByTimeAsync(120);
    await flushPromises();

    const suggestBox = wrapper.get('[data-testid="search-live-suggestions"]');
    expect(suggestBox.find('[role="option"]').exists()).toBe(false);

    await input.trigger('keydown', { key: 'ArrowDown' });
    const firstSuggestBtn = suggestBox.get('[data-testid="suggest-item-product"]').element;
    expect(document.activeElement).toBe(firstSuggestBtn);

    await suggestBox.trigger('keydown', { key: 'Escape' });
    await flushPromises();
    expect(wrapper.find('[data-testid="search-live-suggestions"]').exists()).toBe(false);
    expect(document.activeElement).toBe(input.element);

    wrapper.unmount();
    vi.useRealTimers();
  });
});
