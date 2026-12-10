import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { reactive, ref } from 'vue';
import SalesProductDetailView from '@/views/sales/SalesProductDetailView.vue';
import SalesFormView from '@/views/sales/SalesFormView.vue';
import SalesPreorderBagDrawer from '@/components/sales/SalesPreorderBagDrawer.vue';
import {
  _resetSalesPreorderBagForTest,
  useSalesPreorderBag,
} from '@/composables/sales/useSalesPreorderBag';

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
  loadSalesProduct: vi.fn(),
  createSalesOrder: vi.fn(),
  addToast: vi.fn(),
  successToast: vi.fn(),
  warningToast: vi.fn(),
  loadOrders: vi.fn(),
}));

const mockRoute = reactive({
  params: { id: 'p-coat' },
  query: {},
  path: '/sales/products/p-coat',
  fullPath: '/sales/products/p-coat',
});

vi.mock('vue-router', () => ({
  useRouter: () => ({
    push: mocks.push,
    replace: mocks.replace,
    back: mocks.back,
  }),
  useRoute: () => mockRoute,
}));

vi.mock('@/composables/useSalesProducts', () => ({
  useSalesProducts: () => ({
    loadSalesProduct: mocks.loadSalesProduct,
    error: ref(null),
  }),
}));

vi.mock('@/composables/useOrders', () => ({
  useOrders: () => ({
    createSalesOrder: mocks.createSalesOrder,
  }),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({
    addToast: mocks.addToast,
    success: mocks.successToast,
    warning: mocks.warningToast,
  }),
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

describe('Sales pre-order flow: out-of-stock selection, extra-qty semantics & bag checkout', () => {
  const mountedWrappers = [];

  afterEach(() => {
    while (mountedWrappers.length > 0) {
      mountedWrappers.pop()?.unmount();
    }
  });

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    _resetSalesPreorderBagForTest();
    const bag = useSalesPreorderBag();
    bag.setSalespersonScope('sp-1');
    mockRoute.params = { id: 'p-coat' };
    mockRoute.query = {};
    mockRoute.path = '/sales/products/p-coat';
    mockRoute.fullPath = '/sales/products/p-coat';
  });

  it('allows selecting an out-of-stock active variant on detail view and adding it to pre-order bag', async () => {
    mocks.loadSalesProduct.mockResolvedValue({
      id: 'p-coat',
      name: '高定羊绒大衣',
      brand: 'Loro',
      series: 'AW26',
      category: '外套',
      spu: 'SPU-COAT',
      images: [],
      dimensions: [
        { id: 'dim-color', name: '颜色', values: [{ value: '象牙白' }, { value: '曜石黑' }] },
        { id: 'dim-size', name: '尺码', values: [{ value: 'S' }, { value: 'L' }] },
      ],
      dimension_map: { 'dim-color': '颜色', 'dim-size': '尺码' },
      variants: [
        {
          id: 'v-in',
          product_id: 'p-coat',
          sku: 'COAT-IVORY-S',
          status: 'active',
          available_quantity: 12,
          replenishment_quantity: 0,
          options_values: { 'dim-color': '象牙白', 'dim-size': 'S' },
        },
        {
          id: 'v-oos',
          product_id: 'p-coat',
          sku: 'COAT-BLACK-L',
          status: 'active',
          available_quantity: 0,
          replenishment_quantity: 5,
          options_values: { 'dim-color': '曜石黑', 'dim-size': 'L' },
        },
      ],
    });

    const wrapper = mount(SalesProductDetailView, {
      global: {
        stubs: {
          Lightbox: true,
        },
      },
    });
    mountedWrappers.push(wrapper);
    await flushPromises();

    // 默认选中现货款，展示“当前现货 12 件”与额外预订说明
    expect(wrapper.text()).toContain('COAT-IVORY-S');
    expect(wrapper.text()).toContain('sales.preorder.extraQtyExplanationWithStock:{"stock":12,"qty":1}');

    // 点击无现货颜色「曜石黑」— 按钮不可被禁用，且切换为无现货 SKU 并仍可加入预订袋
    const obsidianBtn = wrapper
      .findAll('button')
      .find((btn) => btn.text().includes('曜石黑'));
    expect(obsidianBtn).toBeTruthy();
    expect(obsidianBtn.attributes('disabled')).toBeUndefined();
    await obsidianBtn.trigger('click');
    await flushPromises();

    expect(wrapper.text()).toContain('COAT-BLACK-L');
    expect(wrapper.text()).toContain('sales.preorder.extraQtyExplanationZeroStock:{"qty":1}');

    // 将数量步进到 3 件后加入预订袋
    const plusBtn = wrapper.find('button[aria-label="增加"]');
    await plusBtn.trigger('click');
    await plusBtn.trigger('click');

    const addBagBtn = wrapper
      .findAll('button')
      .find((btn) => btn.text().includes('加入预订袋'));
    expect(addBagBtn).toBeTruthy();
    expect(addBagBtn.attributes('disabled')).toBeUndefined();
    await addBagBtn.trigger('click');

    const bag = useSalesPreorderBag();
    expect(bag.itemCount.value).toBe(1);
    expect(bag.items.value[0]).toEqual(
      expect.objectContaining({
        productId: 'p-coat',
        variantId: 'v-oos',
        sku: 'COAT-BLACK-L',
        availableStock: 0,
        preorderQty: 3,
      })
    );
  });

  it('submits a unified multi-line pre-order from bag mode and clears the bag on success', async () => {
    const bag = useSalesPreorderBag();
    bag.addItem({
      productId: 'p-1',
      variantId: 'v-in',
      productName: '羊绒大衣',
      brand: 'Loro',
      sku: 'SKU-IN-S',
      specLabel: '象牙白 / S',
      color: '象牙白',
      size: 'S',
      availableStock: 12,
      preorderQty: 2,
    });
    bag.addItem({
      productId: 'p-2',
      variantId: 'v-oos',
      productName: '极简短外套',
      brand: 'Celine',
      sku: 'SKU-OOS-L',
      specLabel: '曜石黑 / L',
      color: '曜石黑',
      size: 'L',
      availableStock: 0,
      preorderQty: 3,
    });

    mockRoute.query = { source: 'bag' };
    mockRoute.path = '/sales/create';
    mockRoute.fullPath = '/sales/create?source=bag';
    mocks.loadSalesProduct.mockResolvedValue(null);
    mocks.createSalesOrder.mockResolvedValue({
      ok: true,
      data: { id: 'order-bag-1', orderNo: 'SO-BAG-001' },
    });

    const wrapper = mount(SalesFormView, {
      global: {
        provide: {
          salesContext: {
            prefillData: ref(null),
            setPrefillData: vi.fn(),
            loadOrders: mocks.loadOrders,
            salesOrderMode: ref('refactor'),
          },
        },
        stubs: {
          ImageUploader: true,
          OrderForm: true,
          ProductBindingSection: true,
        },
      },
    });
    mountedWrappers.push(wrapper);
    await flushPromises();

    expect(wrapper.find('[data-testid="bag-preorder-form"]').exists()).toBe(true);
    expect(wrapper.text()).toContain('羊绒大衣');
    expect(wrapper.text()).toContain('极简短外套');

    await wrapper.find('[data-testid="bag-preorder-form"]').trigger('submit.prevent');
    await flushPromises();

    expect(mocks.createSalesOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        fileIds: [],
        lines: expect.arrayContaining([
          expect.objectContaining({
            productId: 'p-1',
            variantId: 'v-in',
            quantity: 2,
            stockSnapshot: 12,
          }),
          expect.objectContaining({
            productId: 'p-2',
            variantId: 'v-oos',
            quantity: 3,
            stockSnapshot: 0,
          }),
        ]),
      }),
      expect.any(Function),
      expect.any(String)
    );
    expect(bag.itemCount.value).toBe(0);
    expect(mocks.push).toHaveBeenCalledWith('/sales/orders/order-bag-1');
  });

  it('renders SalesPreorderBagDrawer as editorial bottom-sheet and supports inline undo after deleting an item', async () => {
    const bag = useSalesPreorderBag();
    bag.addItem({
      productId: 'p-1',
      variantId: 'v-1',
      productName: '羊绒围巾',
      sku: 'SCARF-01',
      availableStock: 4,
      preorderQty: 2,
      unitPrice: 880,
    });
    bag.openDrawer();

    const wrapper = mount(SalesPreorderBagDrawer, {
      global: {
        stubs: {
          Modal: {
            props: ['modelValue', 'placement', 'themeClass'],
            template:
              '<div v-if="modelValue" data-testid="bag-modal" :data-placement="placement" :data-theme="themeClass"><slot name="header" /><slot /><slot name="footer" /></div>',
          },
          ConfirmDialog: true,
          AppIcon: true,
        },
      },
    });
    mountedWrappers.push(wrapper);
    await flushPromises();

    const modal = wrapper.get('[data-testid="bag-modal"]');
    expect(modal.attributes('data-placement')).toBe('bottom-sheet');
    expect(modal.attributes('data-theme')).toBe('sales-editorial-theme');

    const deleteBtn = wrapper.find('button[aria-label="common.delete"]');
    expect(deleteBtn.exists()).toBe(true);
    await deleteBtn.trigger('click');
    await flushPromises();

    expect(bag.itemCount.value).toBe(0);
    expect(wrapper.find('[data-testid="bag-undo-banner"]').exists()).toBe(true);

    await wrapper.get('[data-testid="bag-undo-btn"]').trigger('click');
    await flushPromises();
    expect(bag.itemCount.value).toBe(1);
    expect(bag.items.value[0]?.productName).toBe('羊绒围巾');
  });
});
