import { describe, it, expect, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import OrderEditModal from '@/components/OrderEditModal.vue';
import OrderLinesEditor from '@/components/order/OrderLinesEditor.vue';
import OrderLineEditor from '@/components/order/OrderLineEditor.vue';

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({ t: (key, fallback) => (typeof fallback === 'string' ? fallback : key) }),
}));

const baseOrder = {
  id: 'order-1',
  orderNo: 'SO-1001',
  status: 'pending',
  quantity: 5,
  updatedAt: 1710009999000,
  productId: null,
  variantId: null,
  salespersonId: 'sp-1',
  files: [],
  lines: [
    {
      id: 'line-1',
      snapshotName: 'Desk',
      orderedQuantity: 2,
      productId: 'product-1',
      variantId: 'variant-1',
    },
    {
      id: 'line-2',
      snapshotName: 'Chair',
      orderedQuantity: 3,
      productId: 'product-2',
      variantId: 'variant-2',
    },
  ],
  originalData: {
    name: 'Original Desk',
    brand: 'Original Brand',
    remark: 'original remark',
  },
  currentData: {
    name: 'Edited Desk',
    brand: 'Edited Brand',
    remark: 'keep',
    deadline: '',
    lines: [
      {
        name: 'Desk',
        quantity: 2,
        sku: 'SKU-DESK',
        category: 'Tables',
        productId: 'product-1',
        variantId: 'variant-1',
        boundProduct: {
          id: 'product-1',
          name: 'Desk',
          sku: 'SKU-DESK',
          variantId: 'variant-1',
        },
        boundProductVariant: {
          Color: 'Oak',
        },
      },
      {
        name: 'Chair',
        quantity: 3,
        sku: 'SKU-CHAIR',
        category: 'Seating',
        productId: 'product-2',
        variantId: 'variant-2',
        boundProduct: {
          id: 'product-2',
          name: 'Chair',
          sku: 'SKU-CHAIR',
          variantId: 'variant-2',
        },
        boundProductVariant: {
          Color: 'Walnut',
        },
      },
    ],
  },
};

const singleLineManualOrder = {
  ...baseOrder,
  quantity: 1,
  lines: [{ id: 'line-1', snapshotName: 'Manual Item', orderedQuantity: 1 }],
  currentData: {
    remark: 'keep',
    deadline: '',
    lines: [{ name: 'Manual Item', quantity: 1, sku: 'SKU-MANUAL' }],
  },
};

const selectedProduct = {
  id: 'product-9',
  name: 'Bound Coat',
  brand: 'KK',
  series: 'Winter',
  mainImage: '/file/prefill-main-image',
  dimension_map: {},
  selectedVariant: {
    id: 'variant-9',
    sku: 'SKU-BOUND',
    options_values: {},
  },
};

const buildStubs = (overrides = {}) => ({
  Modal: {
    props: ['zIndex'],
    template:
      '<div :data-z-index="zIndex === null || zIndex === undefined ? \'auto\' : String(zIndex)"><slot name="header" /><slot /><slot name="footer" /></div>',
  },
  ProductBindingSection: {
    props: ['boundProduct', 'mode', 'disabled', 'locked'],
    template: `
      <div
        data-testid="product-binding-stub"
        :data-disabled="String(Boolean(disabled))"
        :data-locked="String(Boolean(locked))"
      >
        <button v-if="boundProduct" data-testid="line-unbind-btn" type="button" @click="$emit('unbind')">unbind</button>
      </div>
    `,
  },
  OrderOriginalInfo: {
    props: ['data'],
    template: '<div data-testid="original-info-data">{{ JSON.stringify(data) }}</div>',
  },
  ImageUploader: {
    template: '<div />',
    methods: {
      async uploadPendingFiles() {
        return true;
      },
    },
  },
  OrderFormFields: {
    props: ['modelValue'],
    template: '<div data-testid="edit-form-state">{{ JSON.stringify(modelValue) }}</div>',
  },
  ConfirmDialog: {
    props: ['modelValue'],
    template:
      '<button v-if="modelValue" data-testid="confirm-save" @click="$emit(\'confirm\', \'reason\')">confirm</button>',
  },
  AppButton: {
    emits: ['click'],
    template: '<button v-bind="$attrs" @click="$emit(\'click\', $event)"><slot /></button>',
  },
  AppCard: {
    template: '<div><slot name="header" /><slot /></div>',
  },
  AppInput: {
    props: ['modelValue', 'disabled', 'type'],
    inheritAttrs: false,
    template: `
      <input
        :value="modelValue"
        :type="type || 'text'"
        :disabled="disabled"
        :data-testid="$attrs['data-testid']"
        @input="$emit('update:modelValue', $event.target.value)"
      />
    `,
  },
  AppIcon: true,
  ...overrides,
});

const mountModal = (order = baseOrder, stubs = {}, props = {}) =>
  mount(OrderEditModal, {
    props: {
      order,
      submitting: false,
      mode: 'admin',
      salespersons: [{ id: 'sp-1', name: 'Alice', store: 'Main' }],
      ...props,
    },
    global: {
      stubs: buildStubs(stubs),
    },
  });

const findSaveButton = (wrapper) =>
  wrapper
    .findAll('button')
    .find((btn) => btn.text().includes('common.save') || btn.text().includes('保存'));

describe('OrderEditModal real multiline editing interactions', () => {
  it('mounts real OrderLinesEditor and supports add, copy, unbind, edit, and remove line actions', async () => {
    const wrapper = mountModal();

    expect(wrapper.findComponent(OrderLinesEditor).exists()).toBe(true);
    expect(wrapper.findAllComponents(OrderLineEditor)).toHaveLength(2);
    // 默认不硬编码 zIndex: 100，交给 Modal 栈托管
    expect(wrapper.get('[data-z-index]').attributes('data-z-index')).toBe('auto');

    // 1. 初始已绑定行名称输入框处于锁定态
    expect(wrapper.get('[data-testid="order-line-name-0"]').attributes('disabled')).toBeDefined();

    // 2. 解绑第 1 行后可修改名称并修改第 2 行数量
    const unbindButtons = wrapper.findAll('[data-testid="line-unbind-btn"]');
    await unbindButtons[0].trigger('click');
    expect(wrapper.get('[data-testid="order-line-name-0"]').attributes('disabled')).toBeUndefined();
    await wrapper.get('[data-testid="order-line-name-0"]').setValue('Desk Pro');
    await wrapper.get('[data-testid="order-line-quantity-1"]').setValue('4');

    // 3. 复制第 1 行（数量应重置为 1）
    await wrapper.get('[data-testid="copy-order-line-0"]').trigger('click');
    expect(wrapper.findAllComponents(OrderLineEditor)).toHaveLength(3);
    expect(wrapper.get('[data-testid="order-line-quantity-1"]').element.value).toBe('1');

    // 4. 新增一条空白明细并填写名称、数量、单价
    await wrapper.get('[data-testid="add-order-line"]').trigger('click');
    expect(wrapper.findAllComponents(OrderLineEditor)).toHaveLength(4);
    await wrapper.get('[data-testid="order-line-name-3"]').setValue('Lamp');
    await wrapper.get('[data-testid="order-line-quantity-3"]').setValue('2');
    await wrapper.get('[data-testid="order-line-unit-price-3"]').setValue('199.5');

    // 5. 移除刚复制的中间行（index = 1）
    const removeButtons = wrapper.findAll('[data-testid="remove-order-line"]');
    await removeButtons[1].trigger('click');
    expect(wrapper.findAllComponents(OrderLineEditor)).toHaveLength(3);

    // 6. 保存并核验提交载荷（含乐观锁 expectedUpdatedAt）
    const saveBtn = findSaveButton(wrapper);
    expect(saveBtn).toBeTruthy();
    await saveBtn.trigger('click');
    await wrapper.get('[data-testid="confirm-save"]').trigger('click');

    const payload = wrapper.emitted('submit')?.[0]?.[0];
    expect(payload).toMatchObject({
      expectedUpdatedAt: 1710009999000,
      updates: {
        name: 'Desk Pro',
        quantity: 8,
        lines: [
          expect.objectContaining({
            name: 'Desk Pro',
            quantity: 2,
            productId: null,
            variantId: null,
          }),
          expect.objectContaining({
            name: 'Chair',
            quantity: 4,
            productId: 'product-2',
            variantId: 'variant-2',
          }),
          expect.objectContaining({
            name: 'Lamp',
            quantity: 2,
            unitPrice: 199.5,
            productId: null,
            variantId: null,
          }),
        ],
      },
    });
  });

  it('reads order.originalData strictly for OrderOriginalInfo instead of leaking currentData', () => {
    const wrapper = mountModal();
    const originalPayload = JSON.parse(wrapper.get('[data-testid="original-info-data"]').text());

    expect(originalPayload).toMatchObject({
      name: 'Original Desk',
      brand: 'Original Brand',
      remark: 'original remark',
    });
    expect(originalPayload.name).not.toBe('Edited Desk');
    expect(originalPayload.remark).not.toBe('keep');
  });

  it('passes disabled and locked state to ProductBindingSection when order status forbids binding edits', () => {
    const wrapper = mountModal({
      ...singleLineManualOrder,
      status: 'confirmed',
    });

    const bindingStub = wrapper.get('[data-testid="product-binding-stub"]');
    expect(bindingStub.attributes('data-disabled')).toBe('true');
    expect(bindingStub.attributes('data-locked')).toBe('true');
  });

  it('does not expose multiline editing controls in sales mode even for multiline orders', () => {
    const wrapper = mountModal(baseOrder, {}, { mode: 'sales' });

    expect(wrapper.findComponent(OrderLinesEditor).exists()).toBe(false);
    const buttonTexts = wrapper.findAll('button').map((btn) => btn.text());
    expect(buttonTexts).not.toContain('切回单行');
    expect(buttonTexts).not.toContain('启用多行');
  });

  it('does not render product binding controls for sales multiline orders', () => {
    const wrapper = mountModal(
      baseOrder,
      {
        ProductBindingSection: {
          template: '<div data-testid="binding-section" />',
        },
      },
      { mode: 'sales' }
    );

    expect(wrapper.find('[data-testid="binding-section"]').exists()).toBe(false);
  });

  it('passes sales mode through to product binding section without legacy url token', () => {
    const wrapper = mountModal(
      singleLineManualOrder,
      {
        ProductBindingSection: {
          props: ['mode'],
          template: '<div data-testid="binding-props">{{ mode }}</div>',
        },
      },
      { mode: 'sales' }
    );

    expect(wrapper.get('[data-testid="binding-props"]').text()).toBe('sales');
  });

  it('does not submit unchanged multiline lines when only remark changes', async () => {
    const wrapper = mountModal(baseOrder, {
      OrderFormFields: {
        props: ['modelValue'],
        template: `
          <div>
            <div data-testid="edit-form-remark">{{ modelValue.remark }}</div>
            <button
              data-testid="change-remark"
              @click="$emit('update:modelValue', { ...modelValue, remark: 'updated remark' })"
            >
              change remark
            </button>
          </div>
        `,
      },
    });

    await wrapper.get('[data-testid="change-remark"]').trigger('click');

    const saveBtn = findSaveButton(wrapper);
    expect(saveBtn).toBeTruthy();
    await saveBtn.trigger('click');
    await wrapper.get('[data-testid="confirm-save"]').trigger('click');

    const payload = wrapper.emitted('submit')?.[0]?.[0];
    expect(payload?.updates).toMatchObject({
      remark: 'updated remark',
    });
    expect(payload?.updates?.lines).toBeUndefined();
  });

  it('submits explicit single bound line when collapsing a multiline order through product binding', async () => {
    const wrapper = mountModal(baseOrder, {
      ProductBindingSection: {
        template:
          '<button data-testid="select-product" @click="$emit(\'select\', selectedProduct)">select</button>',
        data() {
          return { selectedProduct };
        },
      },
    });

    await wrapper.get('[data-testid="select-product"]').trigger('click');

    const saveBtn = findSaveButton(wrapper);
    expect(saveBtn).toBeTruthy();
    await saveBtn.trigger('click');
    await wrapper.get('[data-testid="confirm-save"]').trigger('click');

    const payload = wrapper.emitted('submit')?.[0]?.[0];
    expect(payload).toMatchObject({
      productId: 'product-9',
      variantId: 'variant-9',
      updates: {
        name: 'Bound Coat',
        brand: 'KK',
        series: 'Winter',
        sku: 'SKU-BOUND',
        quantity: 5,
        lines: [
          expect.objectContaining({
            name: 'Bound Coat',
            brand: 'KK',
            series: 'Winter',
            sku: 'SKU-BOUND',
            quantity: 5,
            productId: 'product-9',
            variantId: 'variant-9',
          }),
        ],
      },
    });
    expect(payload?.updates?.lines).toHaveLength(1);
  });

  it('does not submit generated prefill image ids as persisted fileIds', async () => {
    const wrapper = mountModal(singleLineManualOrder, {
      ProductBindingSection: {
        template:
          '<button data-testid="select-product" @click="$emit(\'select\', selectedProduct)">select</button>',
        data() {
          return { selectedProduct };
        },
      },
    });

    await wrapper.get('[data-testid="select-product"]').trigger('click');

    const saveBtn = findSaveButton(wrapper);
    expect(saveBtn).toBeTruthy();
    await saveBtn.trigger('click');
    await wrapper.get('[data-testid="confirm-save"]').trigger('click');

    const payload = wrapper.emitted('submit')?.[0]?.[0];
    expect(payload).toMatchObject({
      productId: 'product-9',
      variantId: 'variant-9',
    });
    expect(payload?.fileIds).toBeUndefined();
  });
});
