import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import OrderStatusHeader from '@/components/order/OrderStatusHeader.vue';

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({ t: (_key, fallback) => fallback || _key }),
}));

vi.mock('@/utils/formatters', () => ({
  formatTime: (value) => `formatted-${value}`,
}));

describe('OrderStatusHeader', () => {
  it('shows a delivery confirmation action when the fulfilled order is still in transit', async () => {
    const wrapper = mount(OrderStatusHeader, {
      props: {
        orderNo: 'SO-1',
        productName: 'Chair',
        status: 'fulfilled',
        procurementStatus: 'completed',
        deliveryStatus: 'in_transit',
        canConfirmDelivery: true,
      },
      global: {
        stubs: {
          StatusBadge: { template: '<div><slot /></div>' },
          AppIcon: true,
          OrderProcurementBadge: true,
          OrderDeliveryStatusBadge: true,
        },
      },
    });

    await wrapper.get('[data-testid="confirm-delivery-button"]').trigger('click');

    expect(wrapper.emitted('confirm-delivery')).toEqual([[]]);
  });

  it('renders delivery confirmation metadata after delivery is confirmed', () => {
    const wrapper = mount(OrderStatusHeader, {
      props: {
        orderNo: 'SO-1',
        productName: 'Chair',
        status: 'fulfilled',
        procurementStatus: 'completed',
        deliveryStatus: 'delivered',
        canConfirmDelivery: false,
        deliveryConfirmedAt: 1710000000000,
        deliveryConfirmedBy: 'Admin',
        deliveryNote: 'signed by receiver',
      },
      global: {
        stubs: {
          StatusBadge: { template: '<div><slot /></div>' },
          AppIcon: true,
          OrderProcurementBadge: true,
          OrderDeliveryStatusBadge: true,
        },
      },
    });

    expect(wrapper.text()).toContain('formatted-1710000000000');
    expect(wrapper.text()).toContain('Admin');
    expect(wrapper.text()).toContain('signed by receiver');
  });

  it('does not render a separate delivered lifecycle step after fulfilled', () => {
    const wrapper = mount(OrderStatusHeader, {
      props: {
        orderNo: 'SO-1',
        productName: 'Chair',
        status: 'fulfilled',
        procurementStatus: 'completed',
        deliveryStatus: 'delivered',
      },
      global: {
        stubs: {
          StatusBadge: { template: '<div><slot /></div>' },
          AppIcon: true,
          OrderProcurementBadge: true,
          OrderDeliveryStatusBadge: true,
        },
      },
    });

    expect(wrapper.text()).toContain('Fulfilled');
    expect(wrapper.text()).not.toContain('Delivered');
    expect(wrapper.text()).not.toContain('Void');
    expect(wrapper.find('[data-testid="order-status-stepper"]').exists()).toBe(true);
  });

  it('renders lifecycle steps in an equal-width grid with wrapping labels', () => {
    const wrapper = mount(OrderStatusHeader, {
      props: {
        orderNo: 'SO-GRID',
        productName: 'Chair',
        status: 'pending',
      },
      global: {
        stubs: {
          StatusBadge: { template: '<div><slot /></div>' },
          AppIcon: true,
          OrderProcurementBadge: true,
          OrderDeliveryStatusBadge: true,
        },
      },
    });

    const stepper = wrapper.get('[data-testid="order-status-stepper"]');
    expect(stepper.classes()).toContain('@container');
    const list = stepper.get('ol');
    expect(list.classes()).toContain('grid');
    expect(list.element.style.gridTemplateColumns).toBe('repeat(6, minmax(0, 1fr))');

    const labels = list.findAll('li > span');
    expect(labels).toHaveLength(6);
    for (const label of labels) {
      expect(label.classes()).toContain('whitespace-normal');
      expect(label.classes()).toContain('break-words');
      expect(label.classes()).toContain('@sm:text-[11px]');
      expect(label.classes()).toContain('@md:text-xs');
      expect(label.classes()).not.toContain('whitespace-nowrap');
    }
  });

  it('renders terminated banner instead of full-checked stepper for void and rejected orders', () => {
    for (const status of ['void', 'rejected']) {
      const wrapper = mount(OrderStatusHeader, {
        props: {
          orderNo: 'SO-TERM',
          productName: 'Chair',
          status,
        },
        global: {
          stubs: {
            StatusBadge: { template: '<div><slot /></div>' },
            AppIcon: true,
            OrderProcurementBadge: true,
            OrderDeliveryStatusBadge: true,
          },
        },
      });

      expect(wrapper.find('[data-testid="order-status-stepper"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="order-terminated-banner"]').exists()).toBe(true);
    }
  });
});
