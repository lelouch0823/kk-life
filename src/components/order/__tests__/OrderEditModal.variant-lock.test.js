import { describe, it, expect, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import OrderEditModal from '@/components/OrderEditModal.vue';

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({ t: (key) => key }),
}));

vi.mock('@/composables/useSalesToken', () => ({
  useSalesToken: () => ({ token: { value: 'sales-token' } }),
}));

const baseOrder = {
  id: 'order-1',
  orderNo: 'SO-1001',
  status: 'pending',
  quantity: 7,
  productId: 'product-1',
  variantId: 'variant-1',
  salespersonId: 'sp-1',
  files: [],
  originalData: {},
  currentData: {
    name: '外套',
    brand: 'KK',
    series: 'Winter',
    sku: 'SKU-1001',
    size: 'L',
    color: '黑色',
    material: '棉',
    quantity: 1,
    remark: '',
    deadline: '',
  },
};

const buildStubs = (overrides = {}) => ({
  Modal: { template: '<div><slot name="header" /><slot /><slot name="footer" /></div>' },
  ProductBindingSection: {
    props: ['variantSelectPolicy'],
    template: '<div data-testid="variant-policy">{{ variantSelectPolicy }}</div>',
  },
  OrderOriginalInfo: true,
  ImageUploader: {
    template: '<div />',
    methods: {
      async uploadPendingFiles() {
        return true;
      },
    },
  },
  ConfirmDialog: true,
  AppIcon: true,
  OrderFormFields: {
    props: ['boundProductVariant', 'modelValue', 'disabledFields', 'statuses'],
    template: `
      <div>
        <div data-testid="bound-variant">{{ JSON.stringify(boundProductVariant) }}</div>
        <div data-testid="form-quantity">{{ modelValue.quantity }}</div>
        <div data-testid="disabled-fields">{{ JSON.stringify(disabledFields) }}</div>
        <div data-testid="status-options">{{ JSON.stringify(statuses) }}</div>
      </div>
    `,
  },
  ...overrides,
});

const mountModal = (order, stubs = {}) =>
  mount(OrderEditModal, {
    props: {
      order,
      submitting: false,
      mode: 'admin',
      salespersons: [{ id: 'sp-1', name: 'Alice', store: 'Main' }],
    },
    global: {
      stubs: buildStubs(stubs),
    },
  });

describe('OrderEditModal variant locking on edit', () => {
  it('uses in_stock_only policy by default for variant selector', () => {
    const wrapper = mountModal(baseOrder);
    expect(wrapper.get('[data-testid="variant-policy"]').text()).toBe('in_stock_only');
  });

  it('keeps bound variant specs in locked mode for existing bound orders', () => {
    const wrapper = mountModal(baseOrder);
    expect(wrapper.get('[data-testid="bound-variant"]').text()).not.toBe('null');
  });

  it('locks all snapshot-controlled spec fields for existing bound orders', () => {
    const wrapper = mountModal(baseOrder);
    const disabledFields = wrapper.get('[data-testid="disabled-fields"]').text();

    expect(disabledFields).toContain('name');
    expect(disabledFields).toContain('brand');
    expect(disabledFields).toContain('series');
    expect(disabledFields).toContain('sku');
    expect(disabledFields).toContain('size');
    expect(disabledFields).toContain('color');
    expect(disabledFields).toContain('material');
  });

  it('keeps unlocked mode when order is not bound to a variant', () => {
    const wrapper = mountModal({
      ...baseOrder,
      productId: null,
      variantId: null,
    });
    expect(wrapper.get('[data-testid="bound-variant"]').text()).toBe('null');
  });

  it('submits explicit null productId and variantId after unbind', async () => {
    const wrapper = mountModal(baseOrder, {
      ProductBindingSection: {
        template: '<button data-testid="unbind" @click="$emit(\'unbind\')">unbind</button>',
      },
      ConfirmDialog: {
        props: ['modelValue'],
        template:
          '<button v-if="modelValue" data-testid="confirm-save" @click="$emit(\'confirm\', \'reason\')">confirm</button>',
      },
    });

    await wrapper.get('[data-testid="unbind"]').trigger('click');

    const saveBtn = wrapper.findAll('button').find((btn) => btn.text().includes('common.save'));
    expect(saveBtn).toBeTruthy();
    await saveBtn.trigger('click');
    await wrapper.get('[data-testid="confirm-save"]').trigger('click');

    const submitPayload = wrapper.emitted('submit')?.[0]?.[0];
    expect(submitPayload).toMatchObject({
      productId: null,
      variantId: null,
    });
  });

  it('ignores unbind attempts for confirmed orders', async () => {
    const wrapper = mountModal(
      {
        ...baseOrder,
        status: 'confirmed',
      },
      {
        ProductBindingSection: {
          template: '<button data-testid="unbind" @click="$emit(\'unbind\')">unbind</button>',
        },
      }
    );

    await wrapper.get('[data-testid="unbind"]').trigger('click');

    expect(wrapper.get('[data-testid="bound-variant"]').text()).not.toBe('null');
  });

  it('locks quantity editing once order is in shipping status', () => {
    const wrapper = mountModal({
      ...baseOrder,
      status: 'shipping',
    });

    expect(wrapper.get('[data-testid="disabled-fields"]').text()).toContain('quantity');
  });

  it('prefers top-level order quantity over stale currentData quantity', () => {
    const wrapper = mountModal(baseOrder);
    expect(wrapper.get('[data-testid="form-quantity"]').text()).toBe('7');
  });

  it('limits edit-modal status options to state-machine legal transitions', () => {
    // 编辑弹窗的状态选择器以订单持久化状态为基准，只提供合法迁移目标
    // （越权/越级迁移走 OrderStatusChanger 的确认通道）——此前全量 8 个
    // 状态平铺可选，选了非法迁移后保存会被后端 400 拒绝
    const pendingWrapper = mountModal(baseOrder);
    const pendingOptions = pendingWrapper.get('[data-testid="status-options"]').text();

    expect(pendingOptions).toContain('pending');
    expect(pendingOptions).toContain('confirmed');
    expect(pendingOptions).toContain('rejected');
    expect(pendingOptions).toContain('void');
    // pending 不能直接跳到 shipping/arrived/fulfilled
    expect(pendingOptions).not.toContain('arrived');
    expect(pendingOptions).not.toContain('fulfilled');
    expect(pendingOptions).not.toContain('production');

    // shipping 订单的合法目标包含 arrived/fulfilled
    const shippingWrapper = mountModal({ ...baseOrder, status: 'shipping' });
    const shippingOptions = shippingWrapper.get('[data-testid="status-options"]').text();
    expect(shippingOptions).toContain('arrived');
    expect(shippingOptions).toContain('fulfilled');
    expect(shippingOptions).not.toContain('rejected');
  });

  it('falls back to line snapshot names when historical bound order lost current and original product names', () => {
    const wrapper = mountModal(
      {
        ...baseOrder,
        originalData: {},
        currentData: {
          ...baseOrder.currentData,
          name: '',
        },
        lines: [{ id: 'line-1', snapshotName: 'Snapshot Chair' }],
      },
      {
        ProductBindingSection: {
          props: ['boundProduct', 'variantSelectPolicy'],
          template:
            '<div><div data-testid="variant-policy">{{ variantSelectPolicy }}</div><div data-testid="bound-product-name">{{ boundProduct?.name || "" }}</div></div>',
        },
        OrderOriginalInfo: {
          props: ['data'],
          template: '<div data-testid="original-product-name">{{ data.name || "" }}</div>',
        },
      }
    );

    expect(wrapper.get('[data-testid="bound-product-name"]').text()).toBe('Snapshot Chair');
    expect(wrapper.get('[data-testid="original-product-name"]').text()).toBe('Snapshot Chair');
  });

  it('falls back to originalData snapshot fields when edit form currentData is sparse', () => {
    const wrapper = mountModal(
      {
        ...baseOrder,
        originalData: {
          brand: 'Archive Brand',
          series: 'Archive Series',
          sku: 'ARCHIVE-SKU',
          size: 'Archive Size',
          color: 'Archive Color',
          material: 'Archive Material',
        },
        currentData: {
          ...baseOrder.currentData,
          brand: '',
          series: '',
          sku: '',
          size: '',
          color: '',
          material: '',
        },
      },
      {
        OrderFormFields: {
          props: ['boundProductVariant', 'modelValue', 'disabledFields'],
          template:
            '<div><div data-testid="bound-variant">{{ JSON.stringify(boundProductVariant) }}</div><div data-testid="form-payload">{{ JSON.stringify(modelValue) }}</div><div data-testid="disabled-fields">{{ JSON.stringify(disabledFields) }}</div></div>',
        },
        OrderOriginalInfo: {
          props: ['data'],
          template: '<div data-testid="original-data">{{ JSON.stringify(data) }}</div>',
        },
      }
    );

    const formPayload = wrapper.get('[data-testid="form-payload"]').text();
    const originalPayload = wrapper.get('[data-testid="original-data"]').text();

    expect(formPayload).toContain('Archive Brand');
    expect(formPayload).toContain('Archive Series');
    expect(formPayload).toContain('ARCHIVE-SKU');
    expect(formPayload).toContain('Archive Size');
    expect(formPayload).toContain('Archive Color');
    expect(formPayload).toContain('Archive Material');
    expect(originalPayload).toContain('Archive Brand');
    expect(originalPayload).toContain('Archive Series');
  });
});
