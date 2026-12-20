import { describe, it, expect, beforeEach, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { reactive, ref } from 'vue';
import SalesFormView from '@/views/sales/SalesFormView.vue';
import {
  _resetSalesPreorderBagForTest,
  useSalesPreorderBag,
} from '@/composables/sales/useSalesPreorderBag';

const mockRoute = reactive({ params: {}, query: {} });

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  createSalesOrder: vi.fn(),
  loadSalesProduct: vi.fn(),
  addToast: vi.fn(),
}));

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: mocks.push, back: vi.fn(), replace: vi.fn() }),
  useRoute: () => mockRoute,
}));

vi.mock('@/composables/useSalesProducts', () => ({
  useSalesProducts: () => ({
    loadSalesProduct: mocks.loadSalesProduct,
    loadSalesProductWithStatus: vi.fn(),
  }),
}));

vi.mock('@/composables/useOrders', () => ({
  useOrders: () => ({
    createSalesOrder: mocks.createSalesOrder,
  }),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ addToast: mocks.addToast }),
}));

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({ t: (key) => key }),
}));

const mountView = () =>
  mount(SalesFormView, {
    global: {
      provide: {
        salesContext: {
          prefillData: ref({ name: 'Existing Product' }),
          setPrefillData: vi.fn(),
          loadOrders: vi.fn(),
          salesOrderMode: ref('refactor'),
        },
      },
      stubs: {
        ProductBindingSection: {
          props: ['variantSelectPolicy'],
          template: `
            <div>
              <span data-testid="variant-policy">{{ variantSelectPolicy }}</span>
              <button data-testid="trigger-product-error" @click="$emit('product-fetch-error', 'fetch failed')">error</button>
              <button
                data-testid="bind-product"
                @click="$emit('select', {
                  id: 'p-1',
                  name: 'Bound Product',
                  brand: 'KK',
                  series: 'Series A',
                  dimension_map: { size: '尺码', color: '颜色', material: '材质' },
                  selectedVariant: {
                    id: 'v-1',
                    sku: 'SKU-1',
                    options_values: { size: 'M', color: '黑色', material: '皮革' },
                  },
                })"
              >bind</button>
            </div>
          `,
        },
        OrderForm: {
          props: ['submitError', 'disabledFields'],
          template: `
            <div>
              <div data-testid="disabled-fields">{{ JSON.stringify(disabledFields) }}</div>
              <button data-testid="submit-order" @click="$emit('submit', { name: 'Existing Product', fileIds: ['f-1'] })">submit</button>
              <p v-if="submitError" data-testid="submit-error">{{ submitError }}</p>
            </div>
          `,
        },
      },
    },
  });

describe('SalesFormView resilience', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRoute.params = {};
    mockRoute.query = {};
    _resetSalesPreorderBagForTest();
  });

  it('shows inline product-fetch error with retry action', async () => {
    mocks.createSalesOrder.mockResolvedValue(true);
    const wrapper = mountView();
    expect(wrapper.get('[data-testid="variant-policy"]').text()).toBe('allow_out_of_stock');

    await wrapper.get('[data-testid="trigger-product-error"]').trigger('click');

    expect(wrapper.find('[data-testid="product-fetch-error"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="product-fetch-retry"]').exists()).toBe(true);
  });

  it('locks all bound snapshot fields after product selection', async () => {
    const wrapper = mountView();

    await wrapper.get('[data-testid="bind-product"]').trigger('click');

    const disabledFields = wrapper.get('[data-testid="disabled-fields"]').text();
    expect(disabledFields).toContain('name');
    expect(disabledFields).toContain('brand');
    expect(disabledFields).toContain('series');
    expect(disabledFields).toContain('sku');
    expect(disabledFields).toContain('size');
    expect(disabledFields).toContain('color');
    expect(disabledFields).toContain('material');
  });

  it('prevents silent submit failure and keeps form state', async () => {
    mocks.createSalesOrder.mockResolvedValue(false);
    const wrapper = mountView();

    await wrapper.get('[data-testid="submit-order"]').trigger('click');

    expect(wrapper.find('[data-testid="submit-error"]').exists()).toBe(true);
    expect(mocks.push).not.toHaveBeenCalled();
    expect(mocks.createSalesOrder).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Existing Product', fileIds: ['f-1'] }),
      expect.any(Function),
      expect.any(String)
    );
  });

  it('surfaces server rejection message when bound product becomes unavailable on submit', async () => {
    mocks.createSalesOrder.mockResolvedValue({
      ok: false,
      error: 'variant must be in stock',
    });
    const wrapper = mountView();

    await wrapper.get('[data-testid="bind-product"]').trigger('click');
    await wrapper.get('[data-testid="submit-order"]').trigger('click');

    expect(wrapper.get('[data-testid="submit-error"]').text()).toBe('variant must be in stock');
    expect(mocks.push).not.toHaveBeenCalled();
  });

  it('never silently binds activeVariants[0] when requested query variantId is retired/unavailable', async () => {
    mockRoute.query = { productId: 'p-coat', variantId: 'var-xl-retired', qty: '3' };
    mocks.loadSalesProduct.mockResolvedValueOnce({
      id: 'p-coat',
      name: '羊绒大衣',
      brand: 'Loro',
      variants: [{ id: 'var-s-active', sku: 'COAT-S', available_quantity: 5 }],
    });

    const wrapper = mountView();
    await flushPromises();

    // 严禁锁死为错误的 S 码快照，应保持绑定选择器打开并展示下架重选提示
    expect(wrapper.find('[data-testid="locked-product-snapshot"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="product-fetch-error"]').exists()).toBe(true);
    expect(mocks.addToast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'warning' })
    );
  });

  it('resets visualViewport baseline on device orientation/width change instead of misdetecting landscape as keyboard open', async () => {
    const listeners = new Map();
    const fakeViewport = {
      width: 390,
      height: 844,
      addEventListener: (evt, fn) => listeners.set(evt, fn),
      removeEventListener: () => {},
    };
    const origViewport = window.visualViewport;
    const origInnerHeight = window.innerHeight;
    Object.defineProperty(window, 'visualViewport', { value: fakeViewport, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true });

    const wrapper = mountView();
    await flushPromises();

    // 1. 宽度不变、高度收缩 > 140px -> 识别为软键盘弹起
    fakeViewport.height = 500;
    listeners.get('resize')?.();
    expect(document.documentElement.getAttribute('data-sales-keyboard-open')).toBe('true');

    // 2. 横屏旋转（宽度变为 844，高度变为 390）-> 重置基准高度并解除软键盘标记，防止提交栏隐身
    fakeViewport.width = 844;
    fakeViewport.height = 390;
    Object.defineProperty(window, 'innerHeight', { value: 390, configurable: true });
    listeners.get('resize')?.();
    expect(document.documentElement.hasAttribute('data-sales-keyboard-open')).toBe(false);

    wrapper.unmount();
    Object.defineProperty(window, 'visualViewport', { value: origViewport, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: origInnerHeight, configurable: true });
  });

  it('supports one-tap removal of unavailable items in bag mode', async () => {
    const bag = useSalesPreorderBag();
    bag.setSalespersonScope('sp-form-bag');
    bag.addItem({
      productId: 'p-ok',
      variantId: 'v-ok',
      productName: 'Active Mug',
      preorderQty: 1,
    });
    bag.addItem({
      productId: 'p-dead',
      variantId: 'v-dead',
      productName: 'Retired Mug',
      preorderQty: 1,
      unavailable: true,
    });
    mockRoute.query = { source: 'bag' };

    const wrapper = mountView();
    await flushPromises();

    const removeBtn = wrapper.get('[data-testid="bag-form-remove-unavailable-btn"]');
    await removeBtn.trigger('click');
    await flushPromises();

    expect(bag.hasUnavailableItems.value).toBe(false);
    expect(bag.itemCount.value).toBe(1);
    wrapper.unmount();
  });
});
