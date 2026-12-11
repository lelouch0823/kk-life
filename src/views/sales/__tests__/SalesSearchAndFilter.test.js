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
});
