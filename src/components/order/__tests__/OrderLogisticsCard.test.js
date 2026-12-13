import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import OrderLogisticsCard from '@/components/order/OrderLogisticsCard.vue';

const mocks = vi.hoisted(() => ({
  authFetch: vi.fn(),
  addToast: vi.fn(),
  publishDomainRefresh: vi.fn(),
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

vi.mock('@/composables/useAppRefreshBus', () => ({
  useAppRefreshBus: () => ({
    publishDomainRefresh: mocks.publishDomainRefresh,
  }),
}));

const mountLogistics = (props = {}) =>
  mount(OrderLogisticsCard, {
    props: {
      orderId: 'order-1',
      mode: 'admin',
      ...props,
    },
    global: {
      stubs: {
        AppButton: {
          props: ['disabled', 'loading'],
          emits: ['click'],
          template:
            '<button type="button" v-bind="$attrs" :disabled="disabled || loading" @click="$emit(\'click\', $event)"><slot /></button>',
        },
        AppInput: {
          props: ['modelValue'],
          template:
            '<input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
        },
        Select: {
          props: ['modelValue', 'options'],
          template:
            '<select :value="modelValue" @change="$emit(\'update:modelValue\', $event.target.value)"><option v-for="o in options" :key="o.value" :value="o.value">{{ o.label }}</option></select>',
        },
        AppIcon: true,
      },
    },
  });

describe('OrderLogisticsCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('clears stale logistics immediately on order switch and ignores stale slow responses', async () => {
    let resolveOrder1;
    let resolveOrder2;
    mocks.authFetch
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveOrder1 = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveOrder2 = resolve;
          })
      );

    const wrapper = mountLogistics({
      orderId: 'order-1',
      initialTrackingNo: 'SF-OLD-1',
      initialCarrier: 'sf',
    });

    // 切到 order-2，先让 order-2 响应落地，再让慢速 order-1 响应返回
    await wrapper.setProps({
      orderId: 'order-2',
      initialTrackingNo: '',
      initialCarrier: 'express',
    });

    expect(wrapper.text()).not.toContain('SF-OLD-1');

    resolveOrder2({
      json: async () => ({
        success: true,
        data: {
          trackingNo: 'JD-NEW-2',
          carrier: 'jd',
          carriers: [{ code: 'jd', name: '京东物流' }],
          tracking: {
            events: [
              { id: 'ev-2', statusText: '已签收-订单2', description: '前台代签', timestamp: 1710000000000 },
            ],
          },
        },
      }),
    });
    await flushPromises();
    expect(wrapper.text()).toContain('JD-NEW-2');
    expect(wrapper.text()).toContain('已签收-订单2');

    // 旧订单慢响应到达，必须被 requestId 守卫丢弃
    resolveOrder1({
      json: async () => ({
        success: true,
        data: {
          trackingNo: 'SF-STALE-1',
          carrier: 'sf',
          carriers: [{ code: 'sf', name: '顺丰' }],
          tracking: {
            events: [
              { id: 'ev-1', statusText: '旧单轨迹', description: '不应出现', timestamp: 1710000000000 },
            ],
          },
        },
      }),
    });
    await flushPromises();

    expect(wrapper.text()).toContain('JD-NEW-2');
    expect(wrapper.text()).not.toContain('SF-STALE-1');
    expect(wrapper.text()).not.toContain('旧单轨迹');
  });

  it('saves logistics with object-form toast and publishes orders domain refresh', async () => {
    mocks.authFetch
      .mockResolvedValueOnce({
        json: async () => ({
          success: true,
          data: {
            trackingNo: '',
            carrier: 'sf',
            carriers: [{ code: 'sf', name: '顺丰速运' }],
            tracking: { events: [] },
          },
        }),
      })
      .mockResolvedValueOnce({
        json: async () => ({ success: true }),
      })
      .mockResolvedValueOnce({
        json: async () => ({
          success: true,
          data: {
            trackingNo: 'SF88889999',
            carrier: 'sf',
            carriers: [{ code: 'sf', name: '顺丰速运' }],
            tracking: { events: [] },
          },
        }),
      });

    const wrapper = mountLogistics({ orderId: 'order-1' });
    await flushPromises();

    await wrapper.findAll('button').find((b) => b.text().includes('common.edit')).trigger('click');
    await wrapper.get('input').setValue('SF88889999');
    await wrapper.findAll('button').find((b) => b.text().includes('common.save')).trigger('click');
    await flushPromises();

    expect(mocks.authFetch).toHaveBeenNthCalledWith(
      2,
      '/api/manage/orders/order-1/logistics',
      expect.objectContaining({ method: 'PATCH' })
    );
    expect(mocks.addToast).toHaveBeenCalledWith({
      message: '物流信息已更新',
      type: 'success',
    });
    expect(mocks.publishDomainRefresh).toHaveBeenCalledWith(
      'orders',
      expect.objectContaining({ action: 'logistics_update', orderId: 'order-1' })
    );
  });
});
