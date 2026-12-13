import { describe, it, expect, vi, beforeEach } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import ProductWorkflowModal from '../ProductWorkflowModal.vue';

const mocks = vi.hoisted(() => ({
  loadProduct: vi.fn(),
  createProductWithMeta: vi.fn(),
  updateProductWithMeta: vi.fn(),
  addToast: vi.fn(),
}));

vi.mock('@/composables/useProducts', () => ({
  useProducts: () => ({
    loadProduct: mocks.loadProduct,
    createProductWithMeta: mocks.createProductWithMeta,
    updateProductWithMeta: mocks.updateProductWithMeta,
    createProduct: vi.fn(),
    updateProduct: vi.fn(),
    clearCache: vi.fn(),
    addVariantImage: vi.fn(),
    sortVariantImages: vi.fn(),
    setVariantPrimaryImage: vi.fn(),
    removeVariantImage: vi.fn(),
    createDimension: vi.fn(),
    archiveDimension: vi.fn(),
    previewDimensionImpact: vi.fn(),
    addDimensionValue: vi.fn(),
    archiveDimensionValue: vi.fn(),
    restoreDimensionValue: vi.fn(),
  }),
}));

vi.mock('@/composables/useCategories', () => ({
  useCategories: () => ({
    tree: { value: [] },
    categoryOptions: { value: [] },
    loadTree: vi.fn(),
  }),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ addToast: mocks.addToast }),
}));

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({ t: (_k, fallback) => fallback || _k }),
}));

describe('ProductWorkflowModal embedded dirty-close guard', () => {
  const fullProduct = {
    id: 'prod-embed-1',
    name: '骨瓷马克杯',
    spu: 'SPU-CUP-1',
    currency: 'CNY',
    status: 'active',
    variants: [
      {
        id: 'var-1',
        sku: 'CUP-WHITE',
        price: 88,
        cost_price: 40,
        stock_quantity: 12,
        alert_threshold: 3,
        status: 'active',
        options_values: { 颜色: '白' },
      },
    ],
    dimensions: [{ id: 'dim-1', name: '颜色', values: [{ id: 'v1', value: '白' }] }],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadProduct.mockResolvedValue(fullProduct);
  });

  it('opens ConfirmDialog instead of deadlocking when cancelling or returning to detail with dirty edits', async () => {
    const wrapper = mount(ProductWorkflowModal, {
      props: {
        show: true,
        product: fullProduct,
      },
      global: {
        stubs: {
          Teleport: true,
          ImageUploader: true,
          VariantImageManagerModal: true,
          VariantBatchBuilderModal: true,
          VariantUpstreamCodesModal: true,
          PriceRuleManager: true,
          ProductDetail: {
            template:
              '<div><button data-testid="enter-edit" @click="$emit(\'edit\', product)">Edit</button></div>',
            props: ['product'],
            emits: ['edit', 'close'],
          },
          ProductDetailModal: {
            template:
              '<div><button data-testid="enter-edit" @click="$emit(\'edit\', product)">Edit</button></div>',
            props: ['product'],
            emits: ['edit', 'close'],
          },
        },
      },
    });

    await flushPromises();

    // 进入嵌入式编辑模式
    await wrapper.get('[data-testid="enter-edit"]').trigger('click');
    await flushPromises();

    // 修改商品名称使嵌入式编辑表单变脏
    const nameInput = wrapper.get('[data-testid="product-form-name"]');
    await nameInput.setValue('骨瓷马克杯（已修改）');
    await flushPromises();

    // 点击顶栏「返回详情」：必须弹出未保存确认框，不直接切回详情丢草稿
    await wrapper.get('[data-testid="workflow-back-to-detail"]').trigger('click');
    await flushPromises();

    const confirmDialogs = wrapper.findAllComponents({ name: 'ConfirmDialog' });
    const openDialog = confirmDialogs.find((dlg) => dlg.props('modelValue') === true);
    expect(openDialog).toBeTruthy();
    // 仍在编辑态（未丢失用户输入）
    expect(wrapper.find('[data-testid="product-form-name"]').exists()).toBe(true);

    // 确认放弃更改后返回详情态
    await openDialog.vm.$emit('confirm');
    await flushPromises();
    expect(wrapper.find('[data-testid="enter-edit"]').exists()).toBe(true);
  });
});
