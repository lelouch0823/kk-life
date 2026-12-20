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
    localStorage.clear();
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

  it('supports merging into existing bag on duplicate, accumulates split same-variant lines, and flags inactive variants', async () => {
    const bag = useSalesPreorderBag();
    bag.addItem({
      productId: 'existing-p',
      variantId: 'existing-v',
      productName: 'Existing Scarf',
      preorderQty: 1,
    });

    mocks.getSalesOrder.mockResolvedValueOnce({
      id: 'order-1',
      orderNo: 'SO-SPLIT-1',
      status: 'fulfilled',
      files: [],
      lines: [
        {
          id: 'l-1',
          productId: 'p-1',
          variantId: 'v-1',
          snapshotName: 'Cup',
          orderedQuantity: 2,
          variantStatus: 'active',
        },
        {
          id: 'l-2',
          productId: 'p-1',
          variantId: 'v-1',
          snapshotName: 'Cup',
          orderedQuantity: 3,
          variantStatus: 'active',
        },
        {
          id: 'l-3',
          productId: 'p-2',
          variantId: 'v-archived',
          snapshotName: 'Archived Bowl',
          orderedQuantity: 1,
          variantStatus: 'inactive',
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
          OrderDetail: { props: ['order'], template: '<div />' },
          ConfirmDialog: {
            props: ['modelValue'],
            template: '<div v-if="modelValue"><slot /></div>',
          },
          EmptyState: true,
          AsyncStatePanel: true,
          AppIcon: true,
        },
      },
    });

    await flushPromises();
    await wrapper.get('[data-testid="sales-detail-reorder"]').trigger('click');
    await wrapper.get('[data-testid="dup-append-bag"]').trigger('click');

    // 保留原有 1 款 + 新增合并后 2 款 = 3 款；同规格两行累加为 2 + 3 = 5 件；已停用规格标记 unavailable
    expect(bag.itemCount.value).toBe(3);
    expect(bag.getItemQty('p-1', 'v-1')).toBe(5);
    const archivedEntry = bag.items.value.find((i) => i.variantId === 'v-archived');
    expect(archivedEntry?.unavailable).toBe(true);
  });

  it('exposes revise-and-resubmit action on rejected orders and strips non-schema keys like expectedUpdatedAt', async () => {
    const updateOrder = vi.fn().mockResolvedValue({ ok: true });
    const loadOrders = vi.fn();
    mocks.getSalesOrder.mockResolvedValue({
      id: 'order-1',
      orderNo: 'SO-REJ-1',
      status: 'rejected',
      quantity: 2,
      files: [],
    });

    const wrapper = mount(SalesDetailView, {
      global: {
        provide: {
          salesContext: {
            loadOrders,
            updateOrder,
            setPrefillData: vi.fn(),
            salesOrderMode: { value: 'line-level' },
          },
        },
        stubs: {
          'router-link': true,
          OrderDetail: { props: ['order'], template: '<div />' },
          OrderEditModal: {
            props: ['order', 'mode'],
            emits: ['submit', 'close'],
            template: `
              <div data-testid="sales-edit-modal" :data-mode="mode">
                <button
                  data-testid="emit-edit-submit"
                  @click="$emit('submit', {
                    reason: '修正尺码重提',
                    updates: { size: 'XL' },
                    expectedUpdatedAt: 1700000000000
                  })"
                >save</button>
              </div>
            `,
          },
          EmptyState: true,
          AsyncStatePanel: true,
          AppIcon: true,
        },
      },
    });

    await flushPromises();
    const editBtn = wrapper.get('[data-testid="sales-detail-edit"]');
    expect(editBtn.text()).toContain('修正并重提');

    await editBtn.trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid="sales-edit-modal"]').attributes('data-mode')).toBe('sales');

    await wrapper.get('[data-testid="emit-edit-submit"]').trigger('click');
    await flushPromises();

    expect(updateOrder).toHaveBeenCalledWith('order-1', {
      reason: '修正尺码重提',
      updates: { size: 'XL' },
    });
    expect(updateOrder.mock.calls[0][1]).not.toHaveProperty('expectedUpdatedAt');
    expect(loadOrders).toHaveBeenCalled();
  });
});
