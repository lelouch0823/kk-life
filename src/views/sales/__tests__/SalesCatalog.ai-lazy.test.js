/**
 * S4 首页顶栏 AI 入口按需懒加载验证（真实 SalesAIChatDrawer 组件，不 mock 模块）：
 * - 初始未点击时 AI 抽屉 DOM 完全不存在（v-if + defineAsyncComponent 双重懒门控）
 * - 点击顶栏 AI 图标后才挂载抽屉并打开到 document.body
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import SalesCatalogView from '../SalesCatalogView.vue';

vi.mock('@/components/sales/SalesOrderPulseCard.vue', () => ({
  default: { name: 'SalesOrderPulseCard', template: '<div data-testid="stub-pulse" />' },
}));
vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({ t: (key) => key }),
}));
vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useRoute: () => ({ path: '/sales', query: {}, params: {} }),
}));
vi.mock('@/composables/useRequestAdapters', () => ({
  useRequestAdapters: () => ({ requestAuth: vi.fn() }),
}));
vi.mock('@/composables/useFocusTrap', () => ({
  useFocusTrap: vi.fn(),
}));
vi.mock('@/composables/sales/useSalesPreorderBag', () => ({
  useSalesPreorderBag: () => ({
    totalPreorderQty: ref(0),
    getItemQty: () => 0,
    openDrawer: vi.fn(),
  }),
}));
vi.mock('@/composables/sales/useSalesFlyToBag', () => ({
  useSalesFlyToBag: () => ({
    bagCatching: ref(false),
    bagCatchPulse: ref(0),
    resolveDisplayBagQty: (v) => v,
  }),
}));
vi.mock('@/composables/sales/useSalesFavorites', () => ({
  useSalesFavorites: () => ({
    isFavorited: () => false,
    isProductPending: () => false,
  }),
}));
vi.mock('@/composables/sales/useSalesProductActions', () => ({
  useSalesProductActions: () => ({
    quickAddProductToBag: vi.fn(() => ({ ok: true })),
    handleToggleProductFavorite: vi.fn(),
  }),
}));
vi.mock('@/composables/useSalesProducts', () => ({
  useSalesProducts: () => ({
    products: ref([]),
    loading: ref(false),
    loadingMore: ref(false),
    error: ref(''),
    meta: ref({ total: 0, page: 1 }),
    filterOptions: ref({}),
    loadSalesProducts: vi.fn(async () => ({ ok: true })),
    previewSalesFilterFacets: vi.fn(async () => null),
    fetchSalesVisualSearchStatus: vi.fn(async () => ({ enabled: false, available: false })),
  }),
}));
vi.mock('@/composables/sales/useSalesScrollChrome', () => ({
  useSalesScrollChrome: () => ({ isScrolled: ref(false) }),
}));

describe('SalesCatalogView AI 入口按需懒加载', () => {
  beforeEach(() => {
    localStorage.clear();
    document.body.innerHTML = '';
    vi.stubGlobal(
      'IntersectionObserver',
      vi.fn(() => ({ observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() }))
    );
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('首屏不挂载 AI 抽屉，首次点击 catalog-utility-capsule 内 AI 按钮后才打开真实抽屉', async () => {
    const wrapper = mount(SalesCatalogView, {
      attachTo: document.body,
      global: {
        stubs: {
          SalesStickyHeader: {
            template: '<div><slot /><slot name="right" /><slot name="below" /></div>',
          },
          SalesFilterDrawer: true,
          BrandLogo: true,
          SalesProductCard: true,
          SalesFilterChip: true,
          AsyncStatePanel: true,
          'router-link': true,
        },
      },
    });
    await flushPromises();

    expect(document.body.querySelector('[data-testid="sales-ai-drawer-panel"]')).toBeNull();

    const capsule = wrapper.find('[data-testid="catalog-utility-capsule"]');
    expect(capsule.exists()).toBe(true);
    const aiBtn = capsule.find('[data-testid="sales-ai-trigger-catalog"]');
    expect(aiBtn.exists()).toBe(true);

    await aiBtn.trigger('click');
    await flushPromises();

    await vi.waitFor(
      () => {
        expect(document.body.querySelector('[data-testid="sales-ai-drawer-panel"]')).not.toBeNull();
      },
      { timeout: 3000, interval: 30 }
    );

    wrapper.unmount();
  });
});
