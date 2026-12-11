import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import SalesCatalogView from '../SalesCatalogView.vue';
import SalesProductDetailView from '../SalesProductDetailView.vue';

const mocks = vi.hoisted(() => ({
  routerPush: vi.fn(),
  routerBack: vi.fn(),
  loadSalesProducts: vi.fn(),
  loadSalesProduct: vi.fn(),
}));

const productsRef = ref([]);
const loadingRef = ref(false);
const loadingMoreRef = ref(false);
const errorRef = ref('');
const metaRef = ref({ total: 0, page: 1, limit: 12, totalPages: 1 });
const filterOptionsRef = ref({ brands: [], categories: [], series: [] });

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: mocks.routerPush, back: mocks.routerBack }),
  useRoute: () => ({ params: { id: 'prod-1' }, query: {} }),
}));

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    t: (key, fallbackOrParams) => {
      if (typeof fallbackOrParams === 'string') return fallbackOrParams;
      if (fallbackOrParams && typeof fallbackOrParams === 'object' && 'count' in fallbackOrParams) {
        return `${key}:${fallbackOrParams.count}`;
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
    loadSalesProduct: mocks.loadSalesProduct,
  }),
}));

describe('Editorial Ivory SalesCatalogView & SalesProductDetailView', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    productsRef.value = [
      {
        id: 'prod-1',
        name: '羊绒大衣',
        brand: 'Loro',
        series: 'AW26',
        category: '外套',
        sku: 'SKU-COAT-01',
        availableQuantity: 8,
        replenishmentQuantity: 5,
        colorSwatches: ['象牙白'],
      },
    ];
    loadingRef.value = false;
    loadingMoreRef.value = false;
    errorRef.value = '';
    metaRef.value = { total: 1, page: 1, limit: 12, totalPages: 1 };
    filterOptionsRef.value = { brands: ['Loro'], categories: ['外套'], series: ['AW26'] };
    mocks.loadSalesProducts.mockResolvedValue({ ok: true, items: productsRef.value });
  });

  it('loads catalog with filter facets, toggles low-stock quick filter, and navigates to detail / create', async () => {
    const wrapper = mount(SalesCatalogView, {
      global: {
        provide: {
          salesContext: {
            salesperson: ref({ id: 'sp-1', name: '林顾问', store: '上海旗舰店' }),
            notificationUnreadCount: ref(2),
            toggleNotifications: vi.fn(),
          },
        },
        stubs: {
          'router-link': { props: ['to'], template: '<a :href="to"><slot /></a>' },
          AppButton: {
            emits: ['click'],
            template:
              '<button @click="$emit(\'click\', $event)"><slot name="icon-left" /><slot /><slot name="icon-right" /></button>',
          },
          AppIcon: true,
          SearchInput: true,
          AsyncStatePanel: true,
          SalesFilterDrawer: true,
          SalesFilterChip: {
            props: ['label', 'active'],
            emits: ['click'],
            template:
              '<button :data-chip="label" :data-active="active" @click="$emit(\'click\')">{{ label }}</button>',
          },
          SalesProductCard: {
            props: ['product'],
            template: `
              <div>
                <button data-testid="open-detail" @click="$emit('select', product)">detail</button>
                <button data-testid="quick-preorder" @click="$emit('quick-order', product)">preorder</button>
              </div>
            `,
          },
        },
      },
    });

    await flushPromises();
    expect(mocks.loadSalesProducts).toHaveBeenCalledWith(
      expect.objectContaining({
        page: 1,
        includeFilters: true,
        stockState: 'all',
      })
    );

    await wrapper.get('[data-chip="低库存预警"]').trigger('click');
    await flushPromises();
    expect(mocks.loadSalesProducts).toHaveBeenLastCalledWith(
      expect.objectContaining({
        stockState: 'low_stock',
      })
    );

    await wrapper.get('[data-testid="open-detail"]').trigger('click');
    expect(mocks.routerPush).toHaveBeenCalledWith({
      name: 'SalesProductDetail',
      params: { id: 'prod-1' },
    });

    await wrapper.get('[data-testid="quick-preorder"]').trigger('click');
    expect(mocks.routerPush).toHaveBeenLastCalledWith({
      name: 'SalesProductDetail',
      params: { id: 'prod-1' },
    });
  });

  it('loads product detail with variants, selects active variant, and routes to pre-order creation with productId & variantId', async () => {
    mocks.loadSalesProduct.mockResolvedValue({
      id: 'prod-1',
      name: '真丝风衣',
      brand: 'Atelier',
      series: 'SS26',
      spu: 'SPU-900',
      price: 1800,
      currency: 'CNY',
      images: ['/file/hero-1'],
      dimensions: [
        {
          id: 'dim-color',
          name: '颜色',
          values: [{ value: '象牙白' }, { value: '曜石黑' }],
        },
        {
          id: 'dim-size',
          name: '尺码',
          values: [{ value: 'S' }, { value: 'M' }],
        },
      ],
      variants: [
        {
          id: 'var-1',
          sku: 'SKU-IVORY-S',
          price: 1800,
          status: 'active',
          options_values: { 'dim-color': '象牙白', 'dim-size': 'S' },
          available_quantity: 6,
          replenishment_quantity: 10,
        },
        {
          id: 'var-2',
          sku: 'SKU-BLACK-M',
          status: 'active',
          options_values: { 'dim-color': '曜石黑', 'dim-size': 'M' },
          available_quantity: 0,
          replenishment_quantity: 0,
        },
      ],
    });

    const wrapper = mount(SalesProductDetailView, {
      global: {
        stubs: {
          AppButton: {
            props: ['disabled'],
            emits: ['click'],
            template:
              '<button :disabled="disabled" @click="$emit(\'click\', $event)"><slot name="icon-left" /><slot /></button>',
          },
          AppIcon: {
            props: ['name'],
            template: '<i :data-icon-name="name" />',
          },
          AsyncStatePanel: true,
          Lightbox: true,
          SalesColorSwatch: true,
        },
      },
    });

    await flushPromises();

    expect(mocks.loadSalesProduct).toHaveBeenCalledWith('prod-1', { includeOutOfStock: true });
    expect(wrapper.text()).toContain('真丝风衣');
    expect(wrapper.get('[data-testid="sales-detail-price"]').text()).toContain('1,800');
    expect(wrapper.text()).not.toContain('SPU: SPU-900');
    expect(wrapper.text()).not.toContain('SKU: SKU-IVORY-S');
    expect(wrapper.find('[data-testid="gallery-expand-btn"]').exists()).toBe(false);
    // 顶部空间入口使用真实空间图标而非误导性的 share 图标
    expect(wrapper.find('header [data-icon-name="squares-2x2"]').exists()).toBe(true);
    expect(wrapper.find('header [data-icon-name="share"]').exists()).toBe(false);
    expect(wrapper.text()).toContain('SKU-IVORY-S');
    expect(wrapper.text()).toContain('sales.preorder.currentStockCount:6');
    expect(wrapper.text()).toContain('sales.detail.replenishing:10');

    // 点击底部“立即预订” CTA
    const ctaBtn = wrapper
      .findAll('button')
      .find((btn) => btn.text().includes('sales.detail.orderNowWithQty'));
    expect(ctaBtn).toBeTruthy();
    await ctaBtn.trigger('click');

    expect(mocks.routerPush).toHaveBeenCalledWith({
      name: 'SalesCreate',
      query: {
        productId: 'prod-1',
        variantId: 'var-1',
        qty: '1',
      },
    });
  });

  it('only navigates to SalesSearch on explicit submit in SalesCatalogView and clears catalog keyword', async () => {
    const wrapper = mount(SalesCatalogView, {
      global: {
        provide: {
          salesContext: {
            salesperson: ref({ id: 'sp-1', name: '林顾问', store: '上海旗舰店' }),
            notificationUnreadCount: ref(0),
            toggleNotifications: vi.fn(),
          },
        },
        stubs: {
          'router-link': { props: ['to'], template: '<a :href="to"><slot /></a>' },
          AppButton: {
            props: ['type'],
            emits: ['click'],
            template:
              '<button :type="type || \'button\'" @click="$emit(\'click\', $event)"><slot name="icon-left" /><slot /><slot name="icon-right" /></button>',
          },
          AppIcon: true,
          SearchInput: {
            props: ['modelValue'],
            emits: ['update:modelValue', 'search', 'clear'],
            template:
              '<input data-testid="catalog-search-input" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value); $emit(\'search\', $event.target.value)" />',
          },
          AsyncStatePanel: true,
          SalesFilterDrawer: true,
          SalesFilterChip: true,
          SalesProductCard: true,
        },
      },
    });
    await flushPromises();

    // 输入（含内部防抖触发 @search）不应擅自跳页打断输入法
    await wrapper.get('[data-testid="catalog-search-input"]').setValue('羊绒');
    expect(mocks.routerPush).not.toHaveBeenCalled();

    // 显式提交表单后才跳转搜索页并清空首页残留关键词
    await wrapper.get('form[role="search"]').trigger('submit.prevent');
    expect(mocks.routerPush).toHaveBeenCalledWith({
      name: 'SalesSearch',
      query: { q: '羊绒' },
    });
    expect(wrapper.get('[data-testid="catalog-search-input"]').element.value).toBe('');
  });

  it('shows noActiveVariant instead of syncingStock when product has no active variants', async () => {
    mocks.loadSalesProduct.mockResolvedValue({
      id: 'prod-1',
      name: '绝版展示款',
      variants: [],
      dimensions: [],
      images: [],
    });

    const wrapper = mount(SalesProductDetailView, {
      global: {
        stubs: {
          AppButton: {
            props: ['disabled'],
            emits: ['click'],
            template:
              '<button :disabled="disabled" @click="$emit(\'click\', $event)"><slot name="icon-left" /><slot /></button>',
          },
          AppIcon: true,
          AsyncStatePanel: true,
          Lightbox: true,
          SalesColorSwatch: true,
        },
      },
    });
    await flushPromises();

    expect(wrapper.text()).toContain('当前暂无可选在售规格');
    expect(wrapper.text()).not.toContain('同步实时库存中');
  });

  it('keeps B1OCK Index masthead single-line, groups right controls inside utility capsule, and forwards notification trigger event', async () => {
    const toggleNotifications = vi.fn();
    const wrapper = mount(SalesCatalogView, {
      global: {
        provide: {
          salesContext: {
            salesperson: ref({ id: 'sp-1', name: '公用测试销售', store: '上海旗舰店' }),
            notificationUnreadCount: ref(1),
            toggleNotifications,
          },
        },
        stubs: {
          'router-link': {
            props: ['to'],
            template: '<a :href="to" v-bind="$attrs"><slot /></a>',
          },
          AppButton: {
            emits: ['click'],
            template:
              '<button v-bind="$attrs" @click="$emit(\'click\', $event)"><slot name="icon-left" /><slot /><slot name="icon-right" /></button>',
          },
          AppIcon: true,
          SearchInput: true,
          AsyncStatePanel: true,
          SalesFilterDrawer: true,
          SalesFilterChip: true,
          SalesProductCard: true,
        },
      },
    });
    await flushPromises();

    // 品牌标题锁定单行不折行
    const heading = wrapper.get('[data-sales-list-heading="true"]');
    expect(heading.text().replace(/\s+/g, ' ').trim()).toBe('B1OCK Index');
    expect(heading.classes()).toContain('whitespace-nowrap');

    // 右侧工具胶囊岛聚合预订袋、通知与顾问入口
    const capsule = wrapper.get('[data-testid="catalog-utility-capsule"]');
    expect(capsule.classes()).toContain('h-11');

    const notificationBtn = capsule.get('[data-sales-notification-trigger="true"]');
    await notificationBtn.trigger('click');
    expect(toggleNotifications).toHaveBeenCalledTimes(1);
    expect(toggleNotifications.mock.calls[0][0]).toBeInstanceOf(Event);

    const advisorLink = capsule.get('a[href="/sales/stats"]');
    expect(advisorLink.attributes('aria-label')).toBe('公用测试销售 · 上海旗舰店');
  });
});
