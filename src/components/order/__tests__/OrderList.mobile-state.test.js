import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import OrderList from '@/components/order/OrderList.vue';

const mountList = (props = {}, extraStubs = {}) =>
  mount(OrderList, {
    props: {
      orders: [],
      loading: false,
      isPulling: false,
      loadingMore: false,
      ...props,
    },
    global: {
      stubs: {
        AppIcon: true,
        AppImage: true,
        OrderListStatusStack: {
          props: ['procurementStatus'],
          template: '<div data-testid="procurement-badge">{{ procurementStatus }}</div>',
        },
        Skeleton: true,
        ...extraStubs,
      },
      mocks: {
        t: (key) => key,
      },
    },
  });

describe('OrderList mobile state UX', () => {
  it('shows retry CTA on list load error', async () => {
    const wrapper = mountList({ error: 'load failed' });
    expect(wrapper.find('[data-testid="async-error"]').exists()).toBe(true);

    await wrapper.get('[data-testid="retry-action"]').trigger('click');
    expect(wrapper.emitted('refresh')).toBeTruthy();
  });

  it('shows empty guidance instead of blank state', () => {
    const wrapper = mountList();
    expect(wrapper.find('[data-testid="async-empty"]').exists()).toBe(true);
    expect(wrapper.text()).toContain('order.portal.emptyHint');
  });

  it('prefers displayStatus over procurementStatus in list badges', () => {
    const wrapper = mountList({
      orders: [
        {
          id: 'order-1',
          orderNo: 'SO-1',
          status: 'pending',
          displayStatus: 'partially_received',
          procurementStatus: 'ordered',
          productName: 'Hydrated Product',
          createdAt: Date.now(),
        },
      ],
    });

    expect(wrapper.get('[data-testid="procurement-badge"]').text()).toBe('partially_received');
  });

  it('normalizes order-level statuses so raw English Pending/Confirmed never leak into procurement or delivery badges', () => {
    const wrapper = mountList(
      {
        orders: [
          {
            id: 'order-2',
            orderNo: 'SO-2',
            status: 'completed',
            displayStatus: 'pending',
            deliveryStatus: 'pending',
            productName: 'Cashmere Coat',
            createdAt: Date.now(),
          },
        ],
      },
      {
        OrderListStatusStack: {
          props: ['status', 'procurementStatus', 'deliveryStatus'],
          template:
            '<div data-testid="status-pair">{{ status }}|{{ procurementStatus }}|{{ deliveryStatus }}</div>',
        },
      }
    );

    expect(wrapper.get('[data-testid="status-pair"]').text()).toBe('fulfilled|none|not_shipped');
  });

  it('renders clear-filter CTA when filtered list is empty', async () => {
    const wrapper = mountList({ orders: [], filtered: true });
    const clearBtn = wrapper.get('[data-testid="order-list-clear-filter"]');
    await clearBtn.trigger('click');
    expect(wrapper.emitted('clear-filter')).toBeTruthy();
  });
});
