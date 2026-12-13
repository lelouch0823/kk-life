import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import OrderReturnHistoryCard from '@/components/order/OrderReturnHistoryCard.vue';

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    t: (_key, fallbackOrParams, maybeParams) => {
      const fallback = typeof fallbackOrParams === 'string' ? fallbackOrParams : '';
      const params = typeof fallbackOrParams === 'object' ? fallbackOrParams : maybeParams;
      return fallback
        .replace('{quantity}', String(params?.quantity ?? ''))
        .replace('{status}', String(params?.status ?? ''));
    },
  }),
}));

describe('OrderReturnHistoryCard', () => {
  it('renders return reason, quantity, and note entries', () => {
    const wrapper = mount(OrderReturnHistoryCard, {
      props: {
        returns: [
          {
            id: 'ret-1',
            status: 'restocked',
            reason: 'damage',
            note: 'outer box collapsed',
            quantity: 1,
            createdBy: 'Admin',
            lineLabel: 'Chair A',
            createdAt: 1710000000000,
          },
        ],
      },
      global: {
        stubs: {
          AppIcon: true,
        },
      },
    });

    expect(wrapper.text()).toContain('Return History');
    expect(wrapper.text()).toContain('Chair A');
    expect(wrapper.text()).toContain('Damage');
    expect(wrapper.text()).toContain('outer box collapsed');
    expect(wrapper.text()).toContain('1');
  });

  it('renders unknown return reason and status as readable labels instead of raw backend codes', () => {
    const wrapper = mount(OrderReturnHistoryCard, {
      props: {
        returns: [
          {
            id: 'ret-unknown',
            status: 'awaiting_quality_review',
            reason: 'warehouse_damage_report',
            note: '',
            quantity: 2,
            createdBy: 'Admin',
            lineLabel: 'Chair A',
            createdAt: 1710000000000,
          },
        ],
      },
      global: {
        stubs: {
          AppIcon: true,
        },
      },
    });

    expect(wrapper.text()).toContain('Warehouse Damage Report');
    expect(wrapper.text()).toContain('Awaiting Quality Review');
    expect(wrapper.text()).not.toContain('warehouse_damage_report');
    expect(wrapper.text()).not.toContain('awaiting_quality_review');
  });

  it('exposes return cancellation with confirmation for restocked returns in admin mode only', async () => {
    const wrapper = mount(OrderReturnHistoryCard, {
      props: {
        mode: 'admin',
        returns: [
          {
            id: 'ret-1',
            orderLineId: 'line-1',
            status: 'restocked',
            reason: 'damage',
            quantity: 2,
            createdBy: 'Admin',
            lineLabel: 'Chair A',
            createdAt: 1710000000000,
          },
          {
            id: 'ret-2',
            orderLineId: 'line-1',
            status: 'cancelled',
            reason: 'other',
            quantity: 1,
            createdBy: 'Admin',
            lineLabel: 'Chair A',
            createdAt: 1710000010000,
          },
        ],
      },
      global: {
        stubs: {
          AppIcon: true,
          AppButton: {
            props: ['disabled', 'loading'],
            template:
              '<button type="button" v-bind="$attrs" :disabled="disabled || loading" @click="$emit(\'click\')"><slot /></button>',
          },
          ConfirmDialog: {
            props: ['modelValue'],
            template:
              '<button v-if="modelValue" data-testid="confirm-cancel-return" @click="$emit(\'confirm\')">confirm</button>',
          },
        },
      },
    });

    // 仅 restocked 展示冲正按钮，cancelled 不展示
    expect(wrapper.findAll('[data-testid="cancel-return-button"]')).toHaveLength(1);
    await wrapper.get('[data-testid="cancel-return-button"]').trigger('click');
    await wrapper.get('[data-testid="confirm-cancel-return"]').trigger('click');

    expect(wrapper.emitted('cancel-return')).toEqual([
      [{ returnId: 'ret-1', lineId: 'line-1', quantity: 2, lineLabel: 'Chair A' }],
    ]);
  });
});
