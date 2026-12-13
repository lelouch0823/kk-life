import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import OrderPaymentCard from '@/components/order/OrderPaymentCard.vue';

const mocks = vi.hoisted(() => ({
  authFetch: vi.fn(),
  addToast: vi.fn(),
}));

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    t: (key, fallback) => (typeof fallback === 'string' ? fallback : key),
  }),
}));

vi.mock('@/composables/useAuth', () => ({
  useAuth: () => ({ authFetch: mocks.authFetch }),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ addToast: mocks.addToast }),
}));

const mountCard = (props = {}) =>
  mount(OrderPaymentCard, {
    props: {
      orderId: 'order-1',
      ...props,
    },
    global: {
      stubs: {
        AppButton: {
          props: ['disabled', 'loading', 'text'],
          emits: ['click'],
          template:
            '<button type="button" v-bind="$attrs" :disabled="disabled || loading" @click="$emit(\'click\', $event)"><slot>{{ text }}</slot></button>',
        },
        AppInput: {
          props: ['modelValue', 'type', 'textarea', 'numeric'],
          inheritAttrs: false,
          template: `
            <component
              :is="textarea ? 'textarea' : 'input'"
              :value="modelValue"
              :type="textarea ? undefined : (type || 'text')"
              :data-testid="$attrs['data-testid']"
              @input="$emit('update:modelValue', numeric && $event.target.value !== '' ? Number($event.target.value) : $event.target.value)"
            />
          `,
        },
        Select: {
          props: ['modelValue', 'options'],
          template:
            '<select :value="modelValue" @change="$emit(\'update:modelValue\', $event.target.value)"><option v-for="o in options" :key="o.value" :value="o.value">{{ o.label }}</option></select>',
        },
        ConfirmDialog: {
          props: ['modelValue'],
          template:
            '<button v-if="modelValue" data-testid="confirm-delete" @click="$emit(\'confirm\')">confirm</button>',
        },
        AppIcon: true,
      },
    },
  });

describe('OrderPaymentCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('safely derives paid/refunded without NaN when summary omits them and switches payment/refund modes', async () => {
    // 模拟后端 GET /orders/:id 仅返回 orderAmount/totalPaid/outstanding（缺少 paid/refunded）
    mocks.authFetch
      .mockResolvedValueOnce({
        json: async () => ({
          success: true,
          data: {
            payments: [
              { id: 'p-1', orderId: 'order-1', amount: 300, method: 'cash', receivedAt: 1710000000000 },
              { id: 'p-2', orderId: 'order-1', amount: -50, type: 'refund', method: 'cash', receivedAt: 1710000010000 },
            ],
            summary: { orderAmount: 500, totalPaid: 250, outstanding: 250 },
          },
        }),
      })
      .mockResolvedValueOnce({
        json: async () => ({ success: true, data: { id: 'p-3' } }),
      })
      .mockResolvedValueOnce({
        json: async () => ({
          success: true,
          data: {
            payments: [],
            summary: { orderAmount: 500, totalPaid: 150, paid: 300, refunded: 150, outstanding: 350 },
          },
        }),
      });

    const wrapper = mountCard({
      initialSummary: { orderAmount: 500, totalPaid: 250, outstanding: 250 },
    });
    await flushPromises();

    // 绝不出现 NaN，且由流水推算可退净额 300 - 50 = 250
    expect(wrapper.text()).not.toContain('NaN');
    expect(wrapper.get('[data-testid="payment-refundable"]').text()).toContain('250');

    // 退款徽章样式类名不含非法空格任意值
    const refundBadge = wrapper.get('[data-testid="payment-refund-badge"]');
    expect(refundBadge.classes()).toContain('bg-(--color-danger-bg)');

    // 切换至收款模式
    await wrapper.get('[data-testid="payment-open-add"]').trigger('click');
    expect(wrapper.get('[data-testid="payment-form-title"]').text()).toContain('order.payment.addPayment');

    // 取消后切换至退款模式并提交退款，命中 /refunds 端点
    await wrapper.findAll('button').find((b) => b.text().includes('common.cancel')).trigger('click');
    await wrapper.get('[data-testid="payment-open-refund"]').trigger('click');
    expect(wrapper.get('[data-testid="payment-form-title"]').text()).toContain('order.payment.refundTitle');

    await wrapper.get('[data-testid="payment-amount-input"]').setValue('100');
    await wrapper.get('[data-testid="payment-submit-btn"]').trigger('click');
    await flushPromises();

    expect(mocks.authFetch).toHaveBeenNthCalledWith(
      2,
      '/api/manage/orders/order-1/refunds',
      expect.objectContaining({ method: 'POST' })
    );
    expect(wrapper.emitted('payment-changed')).toHaveLength(1);
  });

  it('hides add payment action for void/rejected orders while keeping refund available', async () => {
    mocks.authFetch.mockResolvedValue({
      json: async () => ({
        success: true,
        data: {
          payments: [{ id: 'p-1', orderId: 'order-void', amount: 200, method: 'bank', receivedAt: 1710000000000 }],
          summary: { orderAmount: 500, totalPaid: 200, paid: 200, refunded: 0, outstanding: 300 },
        },
      }),
    });

    const wrapper = mountCard({ orderId: 'order-void', orderStatus: 'void' });
    await flushPromises();

    expect(wrapper.find('[data-testid="payment-open-add"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="payment-open-refund"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="payment-blocked-banner"]').exists()).toBe(true);
  });

  it('closes and resets the open form when switching orderId to prevent cross-order leakage', async () => {
    mocks.authFetch
      .mockResolvedValueOnce({
        json: async () => ({
          success: true,
          data: {
            payments: [],
            summary: { orderAmount: 500, totalPaid: 0, paid: 0, refunded: 0, outstanding: 500 },
          },
        }),
      })
      .mockResolvedValueOnce({
        json: async () => ({
          success: true,
          data: {
            payments: [],
            summary: { orderAmount: 800, totalPaid: 100, paid: 100, refunded: 0, outstanding: 700 },
          },
        }),
      });

    const wrapper = mountCard({ orderId: 'order-1' });
    await flushPromises();

    await wrapper.get('[data-testid="payment-open-add"]').trigger('click');
    await wrapper.get('[data-testid="payment-amount-input"]').setValue('120');
    expect(wrapper.find('[data-testid="payment-form"]').exists()).toBe(true);

    await wrapper.setProps({ orderId: 'order-2' });
    await flushPromises();

    expect(wrapper.find('[data-testid="payment-form"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="payment-order-amount"]').text()).toContain('800');
  });
});
