import { describe, it, expect, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { computed, defineComponent, ref } from 'vue';
import ProductBasicInfoSection from '../ProductBasicInfoSection.vue';

const mockLoadTree = vi.fn();

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({ t: (_k, fallback) => fallback || '' }),
}));

vi.mock('@/composables/useCategories', () => ({
  useCategories: () => ({
    tree: ref([
      {
        id: 'cat_tableware',
        name: '餐桌器皿',
        children: [{ id: 'cat_tw_flat_plates', name: '平盘与甜品盘' }],
      },
    ]),
    categoryOptions: computed(() => [
      { value: 'cat_tableware', name: '餐桌器皿', label: '餐桌器皿', level: 0 },
      { value: 'cat_tw_flat_plates', name: '平盘与甜品盘', label: '  平盘与甜品盘', level: 1 },
    ]),
    loadTree: mockLoadTree,
  }),
}));

const AppInputStub = defineComponent({
  name: 'AppInput',
  props: {
    modelValue: { type: [String, Number], default: '' },
    size: { type: String, default: undefined },
  },
  emits: ['update:modelValue'],
  template: `<input v-bind="$attrs" :value="modelValue" @input="$emit('update:modelValue', $event.target.value)" />`,
});

const SelectStub = defineComponent({
  name: 'Select',
  inheritAttrs: false,
  props: {
    modelValue: { type: [String, Number], default: '' },
    options: { type: Array, default: () => [] },
  },
  emits: ['update:modelValue'],
  template: `
    <select
      v-bind="$attrs"
      :value="modelValue"
      @change="$emit('update:modelValue', $event.target.value)"
    >
      <option v-for="option in options" :key="option.value" :value="option.value">
        {{ option.label }}
      </option>
    </select>
  `,
});

describe('ProductBasicInfoSection contract', () => {
  it('emits update-field events without mutating form prop via AppInput and hierarchical category Select', async () => {
    const form = {
      name: '',
      description: '',
      brand: '',
      series: '',
      category: '餐具/周边',
      currency: 'CNY',
      spu: '',
      slug: '',
    };

    const wrapper = mount(ProductBasicInfoSection, {
      props: {
        form,
        currencyOptions: [{ code: 'CNY', symbol: '¥', label: 'RMB' }],
      },
      global: {
        stubs: {
          AppInput: AppInputStub,
          Select: SelectStub,
        },
      },
    });

    await wrapper.get('[data-testid="product-form-name"]').setValue('Test Product');
    await wrapper.get('[data-testid="product-form-brand"]').setValue('Brand-X');
    await wrapper.get('[data-testid="product-form-spu"]').setValue('SPU-001');

    // 兼容历史自由文本分类并可切换至二级细类
    const categorySelect = wrapper.get('[data-testid="product-form-category"]');
    expect(categorySelect.text()).toContain('餐具/周边');
    expect(categorySelect.text()).toContain('平盘与甜品盘');
    await categorySelect.setValue('平盘与甜品盘');

    expect(wrapper.emitted('update-field')).toEqual([
      [{ field: 'name', value: 'Test Product' }],
      [{ field: 'brand', value: 'Brand-X' }],
      [{ field: 'spu', value: 'SPU-001' }],
      [{ field: 'category', value: '平盘与甜品盘' }],
    ]);
    // 单向数据流：不直接变异传入的 props.form
    expect(form.name).toBe('');
  });

  it('emits update-field when currency changes', async () => {
    const form = {
      name: '',
      description: '',
      brand: '',
      series: '',
      category: '',
      currency: 'CNY',
      spu: '',
      slug: '',
    };

    const wrapper = mount(ProductBasicInfoSection, {
      props: {
        form,
        currencyOptions: [
          { code: 'CNY', symbol: '¥', label: 'RMB' },
          { code: 'USD', symbol: '$', label: 'USD' },
        ],
      },
      global: {
        stubs: {
          AppInput: AppInputStub,
          Select: SelectStub,
        },
      },
    });

    await wrapper.get('[data-testid="currency-select"]').setValue('USD');
    expect(wrapper.emitted('update-field')?.[0]).toEqual([{ field: 'currency', value: 'USD' }]);
    expect(form.currency).toBe('CNY');
  });
});
