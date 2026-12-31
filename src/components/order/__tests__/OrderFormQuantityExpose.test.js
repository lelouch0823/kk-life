import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import OrderForm from '@/components/order/OrderForm.vue';

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({ t: (key, fallback) => fallback || key }),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ addToast: vi.fn() }),
}));

vi.mock('@/composables/useRecentInputs', () => ({
  useRecentInputs: () => ({
    getRecent: () => [],
    saveMultiple: vi.fn(),
  }),
}));

const mountForm = () =>
  mount(OrderForm, {
    props: {
      mode: 'sales',
      prefill: {
        name: 'Desk Lamp',
        deadline: '2027-01-10',
        files: [{ id: 'file-1', url: '/file/file-1' }],
      },
    },
    global: {
      stubs: {
        ImageUploader: {
          props: ['modelValue'],
          template: '<div data-testid="file-count">{{ modelValue.length }}</div>',
          methods: {
            async uploadPendingFiles() {
              return true;
            },
          },
        },
        AutocompleteInput: {
          props: ['modelValue', 'disabled'],
          template: '<input :value="modelValue" :disabled="disabled" />',
        },
        AppInput: {
          props: {
            modelValue: { type: [String, Number], default: '' },
            disabled: Boolean,
            textarea: Boolean,
            type: String,
          },
          inheritAttrs: false,
          template: `
            <component
              :is="textarea ? 'textarea' : 'input'"
              :type="textarea ? undefined : type || 'text'"
              :value="modelValue"
              :disabled="disabled"
              @input="$emit('update:modelValue', $event.target.value)"
            />
          `,
        },
        AppButton: true,
        StatusSelector: true,
        Select: true,
        AppIcon: true,
        OrderLinesEditor: true,
        OrderLinesSummaryBar: true,
      },
    },
  });

describe('OrderForm setQuantity local update (P1-5 regression)', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('setQuantity updates form quantity without resetting remark, deadline or uploaded files', async () => {
    const wrapper = mountForm();
    await flushPromises();

    const dateInput = wrapper.get('input[type="date"]');
    await dateInput.setValue('2027-05-20');
    const remarkArea = wrapper.get('textarea');
    await remarkArea.setValue('门店自提，勿改备注');

    expect(wrapper.emitted('field-change').map((args) => args[0])).toContainEqual({
      field: 'deadline',
      value: '2027-05-20',
    });

    expect(typeof wrapper.vm.setQuantity).toBe('function');
    wrapper.vm.setQuantity(24);
    await wrapper.vm.$nextTick();

    expect(wrapper.vm.getCurrentQuantity()).toBe(24);
    expect(wrapper.get('input[type="date"]').element.value).toBe('2027-05-20');
    expect(wrapper.get('textarea').element.value).toBe('门店自提，勿改备注');
    expect(wrapper.get('[data-testid="file-count"]').text()).toBe('1');
    expect(wrapper.emitted('quantity-change').at(-1)).toEqual([24]);

    wrapper.vm.setQuantity(0);
    wrapper.vm.setQuantity('not-a-number');
    await wrapper.vm.$nextTick();
    expect(wrapper.vm.getCurrentQuantity()).toBe(24);

    wrapper.unmount();
  });
});
