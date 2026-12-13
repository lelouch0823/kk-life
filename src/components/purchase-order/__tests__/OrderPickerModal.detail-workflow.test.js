import { describe, it, expect, vi, beforeEach } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import OrderPickerModal from '../OrderPickerModal.vue';

const mocks = vi.hoisted(() => ({
  authFetchJson: vi.fn(),
  addToast: vi.fn(),
  useOrdersCalled: vi.fn(),
}));

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({ t: (_k, fallback) => fallback || '' }),
}));

vi.mock('@/composables/useAuth', () => ({
  useAuth: () => ({
    authFetchJson: mocks.authFetchJson,
  }),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({
    addToast: mocks.addToast,
  }),
}));

vi.mock('@/composables/useOrders', () => ({
  useOrders: () => {
    mocks.useOrdersCalled();
    throw new Error('OrderPickerModal must never call global useOrders singleton');
  },
}));

vi.mock('@vueuse/core', () => ({
  useDebounceFn: (fn) => fn,
}));

const sharedStubs = {
  Teleport: true,
  Transition: false,
  Modal: {
    template: '<div><slot name="header" /><slot /><slot name="footer" /></div>',
    props: ['modelValue', 'title', 'size', 'bodyClass', 'closable', 'closeOnBackdrop', 'labelledBy'],
  },
  ActionBar: { template: '<div><slot name="leading" /><slot /></div>' },
  StatePanel: { template: '<section><slot /></section>' },
  AppButton: {
    props: ['disabled', 'loading'],
    template: '<button :disabled="disabled"><slot /></button>',
  },
  AppCheckbox: {
    props: ['checked'],
    template: '<input type="checkbox" :checked="checked" @change="$emit(\'change\', $event)" />',
  },
  StatusBadge: { template: '<div><slot /></div>' },
  AppIcon: { template: '<i />' },
  SearchInput: {
    props: ['modelValue'],
    emits: ['update:modelValue', 'search'],
    template:
      '<input data-testid="order-picker-search" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value); $emit(\'search\', $event.target.value)" />',
  },
};

function mountPicker(props = {}, workflowStub) {
  return mount(OrderPickerModal, {
    props: {
      visible: false,
      ...props,
    },
    global: {
      stubs: {
        ...sharedStubs,
        OrderWorkflowModal: workflowStub || {
          template: '<div data-testid="order-workflow" />',
          props: ['show', 'order', 'hydrating', 'hydrationError'],
        },
      },
    },
  });
}

describe('OrderPickerModal detail workflow & isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authFetchJson.mockResolvedValue({ success: true, data: [] });
  });

  it('fetches confirmed orders via authFetchJson without touching useOrders singleton and allows unprocured orders', async () => {
    mocks.authFetchJson.mockResolvedValueOnce({
      success: true,
      data: [
        {
          id: 'o-none',
          orderNo: 'SO-NONE',
          status: 'confirmed',
          procurementStatus: 'none',
          productName: 'None Order',
          customerName: 'Alice',
        },
        {
          id: 'o-unprocured',
          orderNo: 'SO-UNPROCURED',
          status: 'confirmed',
          displayStatus: 'unprocured',
          productName: 'Unprocured Order',
          customer: { name: 'Bob' },
        },
        {
          id: 'o-ordered',
          orderNo: 'SO-ORDERED',
          status: 'confirmed',
          procurementStatus: 'ordered',
          productName: 'In Procurement',
        },
        {
          id: 'o-partial',
          orderNo: 'SO-PARTIAL',
          status: 'confirmed',
          displayStatus: 'partially_received',
          productName: 'Partially Received',
        },
      ],
    });

    const wrapper = mountPicker();
    await wrapper.setProps({ visible: true });
    await flushPromises();

    expect(mocks.useOrdersCalled).not.toHaveBeenCalled();
    expect(mocks.authFetchJson).toHaveBeenCalledTimes(1);
    const firstUrl = mocks.authFetchJson.mock.calls[0][0];
    const parsedParams = new URLSearchParams(firstUrl.split('?')[1]);
    expect(firstUrl.startsWith('/api/manage/orders?')).toBe(true);
    expect(parsedParams.get('status')).toBe('confirmed');
    expect(parsedParams.get('procurementStatus')).toBe('none');
    expect(parsedParams.get('limit')).toBe('100');
    expect(parsedParams.get('page')).toBe('1');
    expect(wrapper.text()).toContain('SO-NONE');
    expect(wrapper.text()).toContain('Alice');
    expect(wrapper.text()).toContain('SO-UNPROCURED');
    expect(wrapper.text()).toContain('Bob');
    expect(wrapper.text()).not.toContain('SO-ORDERED');
    expect(wrapper.text()).not.toContain('SO-PARTIAL');
  });

  it('toggles selection on row click and opens detail only via explicit detail button, closing detail when modal closes', async () => {
    mocks.authFetchJson
      .mockResolvedValueOnce({
        success: true,
        data: [
          {
            id: 'o-1',
            orderNo: 'SO-1',
            status: 'confirmed',
            displayStatus: 'unprocured',
            productName: 'Canvas Bag',
          },
        ],
      })
      .mockResolvedValueOnce({
        success: true,
        data: { id: 'o-1', orderNo: 'SO-1', productName: 'Canvas Bag' },
      });

    const wrapper = mountPicker();
    await wrapper.setProps({ visible: true });
    await flushPromises();

    await wrapper.get('[data-testid="purchase-order-order-picker-row-o-1"]').trigger('click');
    expect(wrapper.vm.selected.map((o) => o.id)).toEqual(['o-1']);
    expect(wrapper.vm.showDetailModal).toBe(false);

    await wrapper.get('[data-testid="purchase-order-order-picker-detail-o-1"]').trigger('click');
    await flushPromises();
    expect(wrapper.vm.showDetailModal).toBe(true);
    expect(wrapper.vm.viewingOrder?.id).toBe('o-1');

    // 关闭弹窗同步关闭第 3 层 OrderWorkflowModal，防残留
    await wrapper.setProps({ visible: false });
    await flushPromises();
    expect(wrapper.vm.showDetailModal).toBe(false);
    expect(wrapper.vm.viewingOrder).toBeNull();
  });

  it('shows error banner with retry when fetching orders fails', async () => {
    mocks.authFetchJson
      .mockRejectedValueOnce(new Error('orders service unavailable'))
      .mockResolvedValueOnce({
        success: true,
        data: [
          {
            id: 'o-retry',
            orderNo: 'SO-RETRY',
            status: 'confirmed',
            displayStatus: 'unprocured',
            productName: 'Recovered Order',
          },
        ],
      });

    const wrapper = mountPicker();
    await wrapper.setProps({ visible: true });
    await flushPromises();

    expect(wrapper.find('[data-testid="purchase-order-order-picker-error"]').text()).toContain(
      'orders service unavailable'
    );

    await wrapper
      .get('[data-testid="purchase-order-order-picker-error"] button')
      .trigger('click');
    await flushPromises();

    expect(wrapper.find('[data-testid="purchase-order-order-picker-error"]').exists()).toBe(false);
    expect(wrapper.text()).toContain('SO-RETRY');
  });

  it('keeps detail shell open when detail hydration fails', async () => {
    mocks.authFetchJson.mockResolvedValueOnce({ success: false, error: 'not found' });

    const wrapper = mountPicker({ visible: true });
    await wrapper.vm.viewOrder({ id: 'o-3', orderNo: 'SO-3' });

    expect(wrapper.vm.showDetailModal).toBe(true);
    expect(wrapper.find('[data-testid="order-workflow"]').exists()).toBe(true);
  });

  it('keeps the latest order detail when earlier detail hydration resolves late', async () => {
    let resolveFirst;
    let resolveSecond;
    mocks.authFetchJson
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          })
      );

    const wrapper = mountPicker({ visible: true });

    const firstPending = wrapper.vm.viewOrder({ id: 'o-1', orderNo: 'SO-1' });
    const secondPending = wrapper.vm.viewOrder({ id: 'o-2', orderNo: 'SO-2' });

    resolveSecond({ success: true, data: { id: 'o-2', orderNo: 'SO-2', productName: 'Second' } });
    await secondPending;

    expect(wrapper.vm.viewingOrder).toEqual(expect.objectContaining({ id: 'o-2' }));

    resolveFirst({ success: true, data: { id: 'o-1', orderNo: 'SO-1', productName: 'First' } });
    await firstPending;

    expect(wrapper.vm.viewingOrder).toEqual(expect.objectContaining({ id: 'o-2' }));
  });

  it('keeps previously selected orders when selecting all within a narrower search result', async () => {
    mocks.authFetchJson.mockResolvedValueOnce({
      success: true,
      data: [
        {
          id: 'order-a',
          orderNo: 'SO-A',
          status: 'confirmed',
          procurementStatus: 'none',
          productName: 'Alpha',
        },
        {
          id: 'order-b',
          orderNo: 'SO-B',
          status: 'confirmed',
          displayStatus: 'unprocured',
          productName: 'Beta',
        },
        {
          id: 'order-c',
          orderNo: 'SO-C',
          status: 'confirmed',
          procurementStatus: 'none',
          productName: 'Gamma',
        },
      ],
    });

    const wrapper = mountPicker();
    await wrapper.setProps({ visible: true });
    await flushPromises();

    wrapper.vm.toggleSelect(wrapper.vm.filteredOrders[0]);
    wrapper.vm.searchQuery = 'Beta';
    await wrapper.vm.$nextTick();

    expect(wrapper.vm.filteredOrders.map((order) => order.id)).toEqual(['order-b']);

    wrapper.vm.toggleSelectAll();

    expect(wrapper.vm.selected.map((order) => order.id)).toEqual(['order-a', 'order-b']);
  });

  it('forwards server-side search with procurementStatus=none and supports loading more pages (B-P1-4)', async () => {
    mocks.authFetchJson
      .mockResolvedValueOnce({
        success: true,
        data: [
          {
            id: 'o-p1',
            orderNo: 'SO-001',
            status: 'confirmed',
            procurementStatus: 'none',
            productName: 'Page One Bag',
            customerName: 'Zhang San',
          },
        ],
        pagination: { page: 1, limit: 100, total: 120, totalPages: 2 },
      })
      .mockResolvedValueOnce({
        success: true,
        data: [
          {
            id: 'o-p2',
            orderNo: 'SO-101',
            status: 'confirmed',
            procurementStatus: 'none',
            productName: 'Page Two Coat',
            customerName: 'Li Si',
          },
        ],
        pagination: { page: 2, limit: 100, total: 120, totalPages: 2 },
      })
      .mockResolvedValueOnce({
        success: true,
        data: [
          {
            id: 'o-hit',
            orderNo: 'SO-HIT',
            status: 'confirmed',
            procurementStatus: 'none',
            productName: 'Target Jacket',
            customerName: 'Wang Wu',
          },
        ],
        pagination: { page: 1, limit: 100, total: 1, totalPages: 1 },
      });

    const wrapper = mountPicker();
    await wrapper.setProps({ visible: true });
    await flushPromises();

    // 存在第 2 页时展示加载更多按钮并正确渲染 customerName
    expect(wrapper.text()).toContain('Zhang San');
    const loadMoreBtn = wrapper.get('[data-testid="purchase-order-order-picker-load-more"]');
    await loadMoreBtn.trigger('click');
    await flushPromises();

    const page2Params = new URLSearchParams(mocks.authFetchJson.mock.calls[1][0].split('?')[1]);
    expect(page2Params.get('status')).toBe('confirmed');
    expect(page2Params.get('procurementStatus')).toBe('none');
    expect(page2Params.get('page')).toBe('2');
    expect(wrapper.text()).toContain('SO-001');
    expect(wrapper.text()).toContain('SO-101');
    expect(wrapper.text()).toContain('Li Si');
    expect(wrapper.find('[data-testid="purchase-order-order-picker-load-more"]').exists()).toBe(false);

    // 搜索关键词时重置第 1 页并透传 search + procurementStatus=none 到后端
    await wrapper.get('[data-testid="order-picker-search"]').setValue('Wang Wu');
    await flushPromises();

    const searchParams = new URLSearchParams(mocks.authFetchJson.mock.calls[2][0].split('?')[1]);
    expect(searchParams.get('status')).toBe('confirmed');
    expect(searchParams.get('procurementStatus')).toBe('none');
    expect(searchParams.get('search')).toBe('Wang Wu');
    expect(searchParams.get('page')).toBe('1');
    expect(wrapper.text()).toContain('SO-HIT');
    expect(wrapper.text()).toContain('Wang Wu');
  });
});
