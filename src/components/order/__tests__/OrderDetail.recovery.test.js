import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import OrderDetail from '@/components/order/OrderDetail.vue';
import OrderLogisticsCard from '@/components/order/OrderLogisticsCard.vue';

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({ t: (key) => key }),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ addToast: vi.fn() }),
}));

vi.mock('@/composables/useLightbox', () => ({
  useLightbox: () => ({
    visible: false,
    currentFile: null,
    currentIndex: 0,
    total: 0,
    hasPrev: false,
    hasNext: false,
    open: vi.fn(),
    close: vi.fn(),
    prev: vi.fn(),
    next: vi.fn(),
    download: vi.fn(),
  }),
}));

const baseOrder = {
  id: 'o-1',
  orderNo: 'SO-1',
  status: 'pending',
  quantity: 1,
  hasNewFeedback: true,
  files: [],
  timeline: [],
  currentData: { name: 'Test Product' },
  originalData: {},
  customer: { name: 'Alice' },
};

const mountOrderDetail = (props = {}) =>
  mount(OrderDetail, {
    props: {
      order: baseOrder,
      mode: 'sales',
      ...props,
    },
    global: {
      stubs: {
        OrderTimeline: true,
        OrderFileGrid: true,
        OrderInfoCard: true,
        OrderPersonCard: true,
        OrderStatusHeader: true,
        OrderLinesCard: true,
        OrderPrintView: true,
        OrderEditModal: true,
        Modal: true,
        ConfirmDialog: true,
        Lightbox: true,
        AppIcon: true,
      },
    },
  });

describe('OrderDetail recovery UX', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows recoverable warning when markAsRead fails on tokenless endpoint', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('network'));
    vi.stubGlobal('fetch', fetchMock);

    const wrapper = mountOrderDetail();
    await vi.waitFor(() => {
      expect(wrapper.find('[data-testid="mark-read-warning"]').exists()).toBe(true);
    });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/sales/orders/o-1/read',
      expect.objectContaining({ method: 'PATCH', credentials: 'include' })
    );
    expect(wrapper.find('[data-testid="mark-read-retry"]').exists()).toBe(true);
  });

  it('comment submit failure preserves input and exposes retry', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }));

    const wrapper = mountOrderDetail({ commentError: 'send failed', pendingComment: 'hello' });
    await wrapper.vm.$nextTick();

    const input = wrapper.find('input');
    expect(input.element.value).toBe('hello');
    expect(wrapper.find('[data-testid="comment-retry"]').exists()).toBe(true);

    await wrapper.get('[data-testid="comment-retry"]').trigger('click');
    expect(wrapper.emitted('comment')?.[0]?.[0]).toBe('hello');
  });

  it('falls back to originalData snapshot fields in current info when currentData is sparse', () => {
    const wrapper = mount(OrderDetail, {
      props: {
        order: {
          ...baseOrder,
          currentData: { name: 'Test Product' },
          originalData: {
            brand: 'Archive Brand',
            series: 'Archive Series',
            size: 'Archive Size',
            color: 'Archive Color',
            material: 'Archive Material',
            remark: 'Archive Remark',
            deadline: '2026-04-13',
          },
        },
        mode: 'sales',
      },
      global: {
        stubs: {
          OrderTimeline: true,
          OrderFileGrid: true,
          OrderInfoCard: {
            props: ['data'],
            template: '<div data-testid="order-info-card">{{ JSON.stringify(data) }}</div>',
          },
          OrderPersonCard: true,
          OrderStatusHeader: true,
          OrderLinesCard: true,
          OrderPrintView: true,
          OrderEditModal: true,
          Modal: true,
          ConfirmDialog: true,
          Lightbox: true,
          AppIcon: true,
        },
      },
    });

    const infoPayload = wrapper.get('[data-testid="order-info-card"]').text();
    expect(infoPayload).toContain('Archive Brand');
    expect(infoPayload).toContain('Archive Series');
    expect(infoPayload).toContain('Archive Size');
    expect(infoPayload).toContain('Archive Color');
    expect(infoPayload).toContain('Archive Material');
  });

  it('deduplicates markAsRead per orderId so parent refresh cannot trigger an infinite remount loop', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ success: true }) });
    vi.stubGlobal('fetch', fetchMock);

    const wrapper = mountOrderDetail();
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 即使 order prop 更新后 hasNewFeedback 仍为 true，同一 orderId 也不得重复发起 PATCH /read
    await wrapper.setProps({ order: { ...baseOrder, hasNewFeedback: true } });
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('OrderLogisticsCard skips admin /api/manage logistics fetch in sales mode', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const wrapper = mount(OrderLogisticsCard, {
      props: {
        orderId: 'o-sales-1',
        mode: 'sales',
        initialTrackingNo: 'SF123456',
        initialCarrier: 'sf',
      },
      global: {
        stubs: { AppIcon: true },
      },
    });
    await flushPromises();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain('SF123456');
  });
});
