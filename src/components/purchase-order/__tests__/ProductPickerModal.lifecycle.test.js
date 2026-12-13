import { describe, it, expect, vi, beforeEach } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import ProductPickerModal from '../ProductPickerModal.vue';

const mocks = vi.hoisted(() => ({
  loadActiveVariants: vi.fn(),
}));

vi.mock('@/composables/useProducts', () => ({
  useProducts: () => ({
    loadActiveVariants: mocks.loadActiveVariants,
  }),
}));

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    t: (_key, fallback) => fallback || '',
  }),
}));

vi.mock('@vueuse/core', () => ({
  useDebounceFn: (fn) => fn,
}));

describe('ProductPickerModal lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const createWrapper = (props = {}) =>
    mount(ProductPickerModal, {
      props: {
        visible: false,
        existingBrands: [],
        initialSelectedVariantIds: [],
        ...props,
      },
      global: {
        stubs: {
          Teleport: true,
          Modal: { template: '<div><slot name="header" /><slot /><slot name="footer" /></div>' },
          ActionBar: { template: '<div><slot name="leading" /><slot /></div>' },
          StatePanel: { template: '<section><slot /></section>' },
          AppButton: { template: '<button><slot /></button>' },
          AppCheckbox: { template: '<input type="checkbox" />' },
          StatusBadge: { template: '<div><slot /></div>' },
          SearchInput: true,
          AppIcon: true,
          AppImage: true,
        },
      },
    });

  it('keeps the latest search results when earlier searches resolve late', async () => {
    let resolveFirst;
    let resolveSecond;
    mocks.loadActiveVariants
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          })
      );

    const wrapper = createWrapper();
    await wrapper.setProps({ visible: true });
    await wrapper.vm.$nextTick();

    wrapper.vm.searchQuery = 'chair';
    const secondPending = wrapper.vm.loadVariants();
    await Promise.resolve();

    resolveSecond({
      items: [{ variant_id: 'variant-chair', product_name: 'Chair', variant_options: {} }],
      meta: { total: 1, page: 1, limit: 80 },
    });
    await secondPending;

    expect(wrapper.vm.variants).toEqual([expect.objectContaining({ variant_id: 'variant-chair' })]);

    resolveFirst({
      items: [{ variant_id: 'variant-desk', product_name: 'Desk', variant_options: {} }],
      meta: { total: 1, page: 1, limit: 80 },
    });
    await flushPromises();

    expect(wrapper.vm.variants).toEqual([expect.objectContaining({ variant_id: 'variant-chair' })]);
  });

  it('keeps the latest reopen results when an earlier open resolves late', async () => {
    let resolveFirst;
    let resolveSecond;
    mocks.loadActiveVariants
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          })
      );

    const wrapper = createWrapper();
    await wrapper.setProps({ visible: true });
    await wrapper.vm.$nextTick();

    await wrapper.setProps({ visible: false });
    await wrapper.setProps({ visible: true });
    await wrapper.vm.$nextTick();

    resolveSecond({
      items: [{ variant_id: 'variant-new', product_name: 'New', variant_options: {} }],
      meta: { total: 1, page: 1, limit: 80 },
    });
    await flushPromises();

    expect(wrapper.vm.variants).toEqual([expect.objectContaining({ variant_id: 'variant-new' })]);

    resolveFirst({
      items: [{ variant_id: 'variant-old', product_name: 'Old', variant_options: {} }],
      meta: { total: 1, page: 1, limit: 80 },
    });
    await flushPromises();

    expect(wrapper.vm.variants).toEqual([expect.objectContaining({ variant_id: 'variant-new' })]);
  });

  it('preserves selected variant payloads across search result changes before confirm', async () => {
    mocks.loadActiveVariants
      .mockResolvedValueOnce({
        items: [
          {
            variant_id: 'variant-a',
            product_id: 'prod-a',
            product_name: 'Alpha',
            sku: 'SKU-A',
            unit_cost: 10,
            variant_options: {},
          },
        ],
        meta: { total: 2, page: 1, limit: 80 },
      })
      .mockResolvedValueOnce({
        items: [
          {
            variant_id: 'variant-b',
            product_id: 'prod-b',
            product_name: 'Beta',
            sku: 'SKU-B',
            unit_cost: 12,
            variant_options: {},
          },
        ],
        meta: { total: 1, page: 1, limit: 80 },
      });

    const wrapper = createWrapper();
    await wrapper.setProps({ visible: true });
    await flushPromises();

    wrapper.vm.toggleSelect(wrapper.vm.variants[0]);

    wrapper.vm.searchQuery = 'beta';
    await wrapper.vm.loadVariants();
    await flushPromises();

    wrapper.vm.toggleSelect(wrapper.vm.variants[0]);
    wrapper.vm.confirm();

    expect(wrapper.emitted('confirm')).toEqual([
      [
        expect.objectContaining({
          selectedVariantIds: ['variant-a', 'variant-b'],
          selectedVariants: [
            expect.objectContaining({ variant_id: 'variant-a', product_id: 'prod-a' }),
            expect.objectContaining({ variant_id: 'variant-b', product_id: 'prod-b' }),
          ],
        }),
      ],
    ]);
  });

  it('does not falsely warn about unavailable variants during search filtering or truncated pages', async () => {
    mocks.loadActiveVariants
      // 首次全量加载，发现 var-archived 确实不在活跃列表中
      .mockResolvedValueOnce({
        items: [{ variant_id: 'var-active', product_name: 'Active', variant_options: {} }],
        meta: { total: 1, page: 1, limit: 80 },
      })
      // 搜索过滤结果只包含匹配项，不应误报
      .mockResolvedValueOnce({
        items: [{ variant_id: 'var-other', product_name: 'Other', variant_options: {} }],
        meta: { total: 1, page: 1, limit: 80 },
      })
      // 无搜索词但 total > loaded（分页截断），不应误报
      .mockResolvedValueOnce({
        items: [{ variant_id: 'var-active', product_name: 'Active', variant_options: {} }],
        meta: { total: 120, page: 1, limit: 80 },
      });

    const wrapper = createWrapper({
      initialSelectedVariantIds: ['var-active', 'var-archived'],
    });
    await wrapper.setProps({ visible: true });
    await flushPromises();

    expect(wrapper.find('[data-testid="purchase-order-product-picker-unavailable"]').exists()).toBe(
      true
    );

    wrapper.vm.searchQuery = 'other';
    await wrapper.vm.loadVariants();
    await flushPromises();
    expect(wrapper.find('[data-testid="purchase-order-product-picker-unavailable"]').exists()).toBe(
      false
    );

    wrapper.vm.searchQuery = '';
    await wrapper.vm.loadVariants();
    await flushPromises();
    expect(wrapper.find('[data-testid="purchase-order-product-picker-unavailable"]').exists()).toBe(
      false
    );
  });
});
