import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import SalesDetailView from '../sales/SalesDetailView.vue';
import {
  _resetSalesPreorderBagForTest,
  useSalesPreorderBag,
} from '@/composables/sales/useSalesPreorderBag';

const mocks = vi.hoisted(() => ({
  getSalesOrder: vi.fn(),
  addSalesComment: vi.fn(),
  routerPush: vi.fn(),
}));

vi.mock('@/composables/useOrders', () => ({
  useOrders: () => ({
    getSalesOrder: mocks.getSalesOrder,
    addSalesComment: mocks.addSalesComment,
  }),
}));

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({ t: (_key, fallback) => fallback || '' }),
}));

vi.mock('vue-router', () => ({
  useRoute: () => ({ params: { id: 'order-1' } }),
  useRouter: () => ({ push: mocks.routerPush }),
}));

describe('SalesDetailView duplicate prefill', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetSalesPreorderBagForTest();
    useSalesPreorderBag().setSalespersonScope('sp-dup-test');
    mocks.addSalesComment.mockResolvedValue(true);
    mocks.getSalesOrder.mockResolvedValue({
      id: 'order-1',
      orderNo: 'SO-1001',
      quantity: 9,
      files: [],
      currentData: {
        name: 'Line Snapshot',
        brand: 'KK',
        series: 'Main',
        size: 'L',
        color: 'Black',
        material: 'Cotton',
        quantity: 1,
        remark: 'remark',
      },
    });
  });

  it('uses top-level order quantity when duplicating into create flow', async () => {
    const setPrefillData = vi.fn();

    const wrapper = mount(SalesDetailView, {
      global: {
        provide: {
          salesContext: {
            loadOrders: vi.fn(),
            setPrefillData,
            salesOrderMode: { value: 'line-level' },
          },
        },
        stubs: {
          'router-link': true,
          OrderDetail: {
            props: ['order'],
            template:
              '<button data-testid="duplicate" @click="$emit(\'duplicate\', order)">duplicate</button>',
          },
          EmptyState: true,
          AsyncStatePanel: true,
        },
      },
    });

    await flushPromises();
    await wrapper.get('[data-testid="duplicate"]').trigger('click');

    expect(setPrefillData).toHaveBeenCalledWith(
      expect.objectContaining({
        quantity: 9,
      })
    );
    expect(mocks.routerPush).toHaveBeenCalledWith('/sales/create');
  });

  it('falls back to line snapshot name when duplicating a historical order without currentData name', async () => {
    mocks.getSalesOrder.mockResolvedValueOnce({
      id: 'order-1',
      orderNo: 'SO-1001',
      quantity: 9,
      files: [],
      currentData: {
        brand: 'KK',
        series: 'Main',
        size: 'L',
        color: 'Black',
        material: 'Cotton',
        quantity: 1,
        remark: 'remark',
      },
      lines: [{ id: 'line-1', snapshotName: 'Snapshot Chair' }],
    });
    const setPrefillData = vi.fn();

    const wrapper = mount(SalesDetailView, {
      global: {
        provide: {
          salesContext: {
            loadOrders: vi.fn(),
            setPrefillData,
            salesOrderMode: { value: 'line-level' },
          },
        },
        stubs: {
          'router-link': true,
          OrderDetail: {
            props: ['order'],
            template:
              '<button data-testid="duplicate" @click="$emit(\'duplicate\', order)">duplicate</button>',
          },
          EmptyState: true,
          AsyncStatePanel: true,
        },
      },
    });

    await flushPromises();
    await wrapper.get('[data-testid="duplicate"]').trigger('click');

    expect(setPrefillData).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Snapshot Chair',
      })
    );
  });

  it('falls back to originalData snapshot fields when duplicating a historical order with sparse currentData', async () => {
    mocks.getSalesOrder.mockResolvedValueOnce({
      id: 'order-1',
      orderNo: 'SO-1001',
      quantity: 9,
      files: [],
      originalData: {
        brand: 'Archive Brand',
        series: 'Archive Series',
        size: 'Archive Size',
        color: 'Archive Color',
        material: 'Archive Material',
      },
      currentData: {
        name: 'Current Name',
        quantity: 1,
        remark: 'remark',
      },
      lines: [{ id: 'line-1', snapshotName: 'Snapshot Chair' }],
    });
    const setPrefillData = vi.fn();

    const wrapper = mount(SalesDetailView, {
      global: {
        provide: {
          salesContext: {
            loadOrders: vi.fn(),
            setPrefillData,
            salesOrderMode: { value: 'line-level' },
          },
        },
        stubs: {
          'router-link': true,
          OrderDetail: {
            props: ['order'],
            template:
              '<button data-testid="duplicate" @click="$emit(\'duplicate\', order)">duplicate</button>',
          },
          EmptyState: true,
          AsyncStatePanel: true,
        },
      },
    });

    await flushPromises();
    await wrapper.get('[data-testid="duplicate"]').trigger('click');

    expect(setPrefillData).toHaveBeenCalledWith(
      expect.objectContaining({
        brand: 'Archive Brand',
        series: 'Archive Series',
        size: 'Archive Size',
        color: 'Archive Color',
        material: 'Archive Material',
      })
    );
  });

  it('preserves productId and variantId query params when duplicating a single bound-line order', async () => {
    mocks.getSalesOrder.mockResolvedValueOnce({
      id: 'order-1',
      orderNo: 'SO-BOUND-1',
      status: 'pending',
      quantity: 3,
      files: [],
      lines: [
        {
          id: 'line-1',
          productId: 'prod-9',
          variantId: 'var-9',
          snapshotName: 'Cashmere Coat',
          orderedQuantity: 3,
        },
      ],
    });

    const wrapper = mount(SalesDetailView, {
      global: {
        provide: {
          salesContext: {
            loadOrders: vi.fn(),
            setPrefillData: vi.fn(),
            salesOrderMode: { value: 'line-level' },
          },
        },
        stubs: {
          'router-link': true,
          OrderDetail: {
            props: ['order'],
            template: '<div data-testid="order-detail-stub" />',
          },
          EmptyState: true,
          AsyncStatePanel: true,
          AppIcon: true,
        },
      },
    });

    await flushPromises();
    expect(wrapper.find('[data-testid="sales-detail-void"]').exists()).toBe(true);
    await wrapper.get('[data-testid="sales-detail-reorder"]').trigger('click');

    expect(mocks.routerPush).toHaveBeenCalledWith({
      name: 'SalesCreate',
      query: {
        productId: 'prod-9',
        variantId: 'var-9',
        qty: '3',
      },
    });
  });

  it('asks for confirmation before overwriting non-empty preorder bag on multiline duplicate and keeps OrderDetail mounted on silent refresh', async () => {
    const bag = useSalesPreorderBag();
    bag.addItem({
      productId: 'existing-p',
      variantId: 'existing-v',
      productName: 'Existing Bag Item',
      preorderQty: 1,
    });

    mocks.getSalesOrder.mockResolvedValue({
      id: 'order-1',
      orderNo: 'SO-MULTI-1',
      status: 'confirmed',
      quantity: 5,
      files: [],
      lines: [
        {
          id: 'l-1',
          productId: 'p-1',
          variantId: 'v-1',
          snapshotName: 'Item One',
          orderedQuantity: 2,
        },
        {
          id: 'l-2',
          productId: 'p-2',
          variantId: 'v-2',
          snapshotName: 'Item Two',
          orderedQuantity: 3,
        },
      ],
    });

    const wrapper = mount(SalesDetailView, {
      global: {
        provide: {
          salesContext: {
            loadOrders: vi.fn(),
            setPrefillData: vi.fn(),
            salesOrderMode: { value: 'line-level' },
          },
        },
        stubs: {
          'router-link': true,
          OrderDetail: {
            props: ['order'],
            emits: ['refresh'],
            template:
              '<button data-testid="trigger-refresh" @click="$emit(\'refresh\')">refresh</button>',
          },
          ConfirmDialog: {
            props: ['modelValue', 'themeClass'],
            emits: ['confirm', 'update:modelValue'],
            template:
              '<div v-if="modelValue" data-testid="dup-confirm" :data-theme="themeClass"><button data-testid="confirm-replace" @click="$emit(\'confirm\')">ok</button></div>',
          },
          EmptyState: true,
          AsyncStatePanel: true,
          AppIcon: true,
        },
      },
    });

    await flushPromises();
    // 已确认订单不展示作废按钮
    expect(wrapper.find('[data-testid="sales-detail-void"]').exists()).toBe(false);

    // 静默刷新不卸载 OrderDetail
    await wrapper.get('[data-testid="trigger-refresh"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="trigger-refresh"]').exists()).toBe(true);

    // 预订袋非空时先弹 ConfirmDialog
    await wrapper.get('[data-testid="sales-detail-reorder"]').trigger('click');
    expect(wrapper.find('[data-testid="dup-confirm"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="dup-confirm"]').attributes('data-theme')).toBe(
      'sales-editorial-theme'
    );
    expect(mocks.routerPush).not.toHaveBeenCalled();

    await wrapper.get('[data-testid="confirm-replace"]').trigger('click');
    expect(bag.itemCount.value).toBe(2);
    expect(mocks.routerPush).toHaveBeenCalledWith({
      name: 'SalesCreate',
      query: { source: 'bag' },
    });
  });
});
