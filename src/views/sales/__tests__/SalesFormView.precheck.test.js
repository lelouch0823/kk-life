import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { reactive, ref } from 'vue';
import SalesFormView from '@/views/sales/SalesFormView.vue';
import { _resetSalesPreorderBagForTest } from '@/composables/sales/useSalesPreorderBag';

const mockRoute = reactive({ params: {}, query: {} });

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  requestSales: vi.fn(),
}));

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: mocks.push, back: vi.fn(), replace: vi.fn() }),
  useRoute: () => mockRoute,
}));

vi.mock('@/composables/useRequestAdapters', () => ({
  useRequestAdapters: () => ({
    requestSales: mocks.requestSales,
    requestAuth: vi.fn(),
    requestPublic: vi.fn(),
  }),
}));

vi.mock('@/composables/useSalesProducts', () => ({
  useSalesProducts: () => ({
    loadSalesProduct: vi.fn(),
    loadSalesProductWithStatus: vi.fn(),
  }),
}));

vi.mock('@/composables/useOrders', () => ({
  useOrders: () => ({ createSalesOrder: vi.fn() }),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ addToast: vi.fn() }),
}));

const bindButton = (testId, id, name, variantId) => `
  <button
    data-testid="${testId}"
    @click="$emit('select', {
      id: '${id}',
      name: '${name}',
      selectedVariant: { id: '${variantId}', sku: 'SKU-${variantId}', options_values: {} },
    })"
  >bind</button>
`;

const mountView = () =>
  mount(SalesFormView, {
    global: {
      provide: {
        salesContext: {
          prefillData: ref(null),
          setPrefillData: vi.fn(),
          loadOrders: vi.fn(),
          salesOrderMode: ref('refactor'),
          activeSalesStoreId: ref('store-1'),
        },
      },
      stubs: {
        ProductBindingSection: {
          template: `<div>${bindButton('bind-a', 'p-a', '商品甲', 'va-1')}${bindButton('bind-b', 'p-b', '商品乙', 'vb-1')}</div>`,
        },
        OrderForm: {
          template:
            '<div><button data-testid="change-qty" @click="$emit(\'quantity-change\', 5)">qty5</button></div>',
        },
        PreorderRulePrecheckSummary: {
          props: ['result', 'loading'],
          template:
            '<div data-testid="precheck-stub"><span v-if="result" data-testid="precheck-line-name">{{ result.lines[0].name }}</span></div>',
        },
      },
    },
  });

describe('SalesFormView precheck target isolation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.requestSales.mockReset();
    mockRoute.params = {};
    mockRoute.query = {};
    _resetSalesPreorderBagForTest();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('clears old precheck result immediately on product switch and never shows A suggestion under B after B fails', async () => {
    mocks.requestSales
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: {
            summary: { maxSeverity: 'warning' },
            lines: [{ lineKey: 'single', name: '服务端A', quantityRule: { suggestedQuantity: 8 } }],
          },
        }),
      })
      .mockRejectedValueOnce(new Error('precheck failed for B'));

    const wrapper = mountView();
    await wrapper.get('[data-testid="bind-a"]').trigger('click');
    await vi.advanceTimersByTimeAsync(500);
    await flushPromises();

    expect(mocks.requestSales).toHaveBeenCalledTimes(1);
    expect(wrapper.get('[data-testid="precheck-line-name"]').text()).toBe('商品甲');

    // 切到商品 B：防抖窗口内立即清空旧结果，不展示 A 的建议
    await wrapper.get('[data-testid="bind-b"]').trigger('click');
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[data-testid="precheck-line-name"]').exists()).toBe(false);

    // B 预检失败（composable 内部保留旧 result）：签名不一致仍然返回 null，绝不把 A 建议挂到 B 名下
    await vi.advanceTimersByTimeAsync(500);
    await flushPromises();

    expect(mocks.requestSales).toHaveBeenCalledTimes(2);
    expect(JSON.parse(mocks.requestSales.mock.calls[1][1].body).lines[0].variantId).toBe('vb-1');
    expect(wrapper.find('[data-testid="precheck-line-name"]').exists()).toBe(false);

    wrapper.unmount();
  });

  it('clears old precheck result on quantity change during debounce so stale suggestedQuantity is hidden', async () => {
    mocks.requestSales.mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        data: {
          summary: { maxSeverity: 'warning' },
          lines: [{ lineKey: 'single', name: '服务端A', quantityRule: { suggestedQuantity: 8 } }],
        },
      }),
    });

    const wrapper = mountView();
    await wrapper.get('[data-testid="bind-a"]').trigger('click');
    await vi.advanceTimersByTimeAsync(500);
    await flushPromises();
    expect(wrapper.find('[data-testid="precheck-line-name"]').exists()).toBe(true);

    // 数量变化走防抖刷新：防抖期内旧签名不匹配当前签名，不展示旧建议量
    await wrapper.get('[data-testid="change-qty"]').trigger('click');
    expect(wrapper.find('[data-testid="precheck-line-name"]').exists()).toBe(false);

    await vi.advanceTimersByTimeAsync(500);
    await flushPromises();
    expect(JSON.parse(mocks.requestSales.mock.calls.at(-1)[1].body).lines[0].quantity).toBe(5);
    expect(wrapper.find('[data-testid="precheck-line-name"]').exists()).toBe(true);
    wrapper.unmount();
  });
});
