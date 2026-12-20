import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { ref, reactive } from 'vue';
import ProductManager from '../ProductManager.vue';
import AppIcon from '@/components/ui/AppIcon.vue';

const mocks = vi.hoisted(() => ({
  availableFilters: { value: { brands: [], categories: [] } },
  loadProduct: vi.fn(),
  loadProducts: vi.fn(),
  deleteProduct: vi.fn(),
  getVisualSearchStatus: vi.fn(),
  loadTree: vi.fn(),
  addToast: vi.fn(),
  route: null,
  routerReplace: vi.fn(),
  routerPush: vi.fn(),
  hasPermission: vi.fn(),
  loadPermissions: vi.fn(),
}));

vi.mock('@/composables/useProducts', () => ({
  useProducts: () => ({
    products: ref([]),
    availableFilters: mocks.availableFilters,
    loading: ref(false),
    error: ref(''),
    pagination: reactive({ page: 1, totalPages: 1 }),
    loadProducts: mocks.loadProducts,
    loadProduct: mocks.loadProduct,
    deleteProduct: mocks.deleteProduct,
    getVisualSearchStatus: mocks.getVisualSearchStatus,
  }),
}));

vi.mock('@/composables/useCategories', () => ({
  useCategories: () => ({
    tree: ref([]),
    categoryOptions: ref([]),
    error: ref(''),
    loadTree: mocks.loadTree,
    createCategory: vi.fn(),
    updateCategory: vi.fn(),
    deleteCategory: vi.fn(),
  }),
}));

vi.mock('@/composables/useAccessControl', () => ({
  useAccessControl: () => ({
    hasPermission: mocks.hasPermission,
    loadPermissions: mocks.loadPermissions,
  }),
}));

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({ t: (_k, fallback) => fallback || '' }),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ addToast: mocks.addToast }),
}));

vi.mock('vue-router', async () => {
  const { reactive: vueReactive } = await import('vue');
  const route = vueReactive({ path: '/admin/products', query: {} });
  mocks.route = route;
  return {
    useRoute: () => route,
    useRouter: () => ({ replace: mocks.routerReplace, push: mocks.routerPush }),
  };
});

describe('ProductManager variant hydration', () => {
  const mountedWrappers = [];

  afterEach(() => {
    while (mountedWrappers.length > 0) {
      mountedWrappers.pop().unmount();
    }
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.availableFilters.value = { brands: [], categories: [] };
    mocks.route.path = '/admin/products';
    mocks.route.query = {};
    mocks.loadProducts.mockResolvedValue();
    mocks.deleteProduct.mockResolvedValue(true);
    mocks.getVisualSearchStatus.mockResolvedValue({ enabled: false });
    mocks.loadTree.mockResolvedValue([]);
    mocks.loadPermissions.mockResolvedValue([]);
    mocks.hasPermission.mockImplementation((perm) =>
      ['products:read', 'products:manage', 'spaces:manage'].includes(perm)
    );
  });

  function createWrapper() {
    const wrapper = mount(ProductManager, {
      global: {
        stubs: {
          ManagementListShell: {
            template:
              '<div><slot name="actions" /><slot name="filters" /><slot name="content" /><slot /></div>',
          },
          ProductStats: { template: '<div />' },
          ProductFilters: { template: '<div />' },
          ProductTable: { template: '<div />' },
          ProductCreateModal: {
            template: '<div v-if="modelValue" data-testid="product-create-modal" />',
            props: ['modelValue'],
          },
          ProductWorkflowModal: {
            template: '<div data-testid="workflow-modal" />',
            props: ['show', 'product'],
          },
          ProductImportModal: { template: '<div />' },
          ProductExportModal: { template: '<div />' },
          ProductGrid: { template: '<div />' },
          SpaceCreateModal: { template: '<div />' },
          Pagination: { template: '<div />' },
          EmptyState: { template: '<div><slot name="action" /></div>' },
          Modal: { template: '<div><slot /></div>' },
        },
      },
    });
    mountedWrappers.push(wrapper);
    return wrapper;
  }

  it('handleShare should hydrate product and attach selectedVariant', async () => {
    mocks.loadProduct.mockResolvedValue({
      id: 'p-1',
      name: 'Hydrated',
      images: ['img-1'],
      variants: [{ id: 'v-1', sku: 'SKU-1', status: 'active', image_id: 'img-v1' }],
    });

    const wrapper = createWrapper();
    await wrapper.vm.handleShare({ id: 'p-1', name: 'Lite' });

    expect(mocks.loadProduct).toHaveBeenCalledWith('p-1');
    expect(wrapper.vm.showShareModal).toBe(true);
    expect(wrapper.vm.sharingProduct.selectedVariant.id).toBe('v-1');
  });

  it('does not auto-select archived variants when share hydration only returns archived variants', async () => {
    mocks.loadProduct.mockResolvedValue({
      id: 'p-archived',
      name: 'Archived Variant Product',
      variants: [
        { id: 'v-archived', sku: 'SKU-ARCHIVED', status: 'archived', image_id: 'img-archived' },
      ],
    });

    const wrapper = createWrapper();
    await wrapper.vm.handleShare({ id: 'p-archived', name: 'Lite Archived' });

    expect(wrapper.vm.showShareModal).toBe(true);
    expect(wrapper.vm.sharingProduct.selectedVariant).toBeUndefined();
    expect(wrapper.vm.sharingProduct.mainImage).toBe(null);
  });

  it('keeps share modal closed and surfaces errors when share hydration fails', async () => {
    mocks.loadProduct.mockRejectedValueOnce(new Error('share hydrate failed'));

    const wrapper = createWrapper();
    await wrapper.vm.handleShare({ id: 'p-1', name: 'Lite' });

    expect(wrapper.vm.showShareModal).toBe(false);
    expect(wrapper.vm.sharingProduct).toBe(null);
    expect(mocks.addToast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', message: 'share hydrate failed' })
    );
  });

  it('keeps the latest share hydration result when multiple shares race', async () => {
    let resolveFirst;
    let resolveSecond;
    mocks.loadProduct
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
    const first = wrapper.vm.handleShare({ id: 'p-1', name: 'First Lite' });
    const second = wrapper.vm.handleShare({ id: 'p-2', name: 'Second Lite' });

    resolveSecond({
      id: 'p-2',
      name: 'Second Product',
      variants: [{ id: 'v-2', sku: 'SKU-2', status: 'active' }],
    });
    await second;

    resolveFirst({
      id: 'p-1',
      name: 'Stale Product',
      variants: [{ id: 'v-1', sku: 'SKU-1', status: 'active' }],
    });
    await first;

    expect(wrapper.vm.sharingProduct.id).toBe('p-2');
    expect(wrapper.vm.sharingProduct.name).toBe('Second Product');
  });

  it('handleEditWithHydration should use hydration path', async () => {
    mocks.loadProduct.mockResolvedValue({
      id: 'p-2',
      name: 'Hydrated 2',
      variants: [{ id: 'v-2', sku: 'SKU-2', status: 'active' }],
    });

    const wrapper = createWrapper();
    await wrapper.vm.handleEditWithHydration({ id: 'p-2', name: 'Lite 2' });

    expect(mocks.loadProduct).toHaveBeenCalledWith('p-2');
    expect(wrapper.vm.isEditMode).toBe(true);
    expect(wrapper.vm.showCreateModal).toBe(true);
    expect(wrapper.vm.editingProduct.id).toBe('p-2');
  });

  it('keeps edit modal closed and surfaces errors when edit hydration fails', async () => {
    mocks.loadProduct.mockRejectedValueOnce(new Error('edit hydrate failed'));

    const wrapper = createWrapper();
    await wrapper.vm.handleEditWithHydration({ id: 'p-2', name: 'Lite 2' });

    expect(wrapper.vm.showCreateModal).toBe(false);
    expect(wrapper.vm.editingProduct).toBe(null);
    expect(wrapper.vm.isEditMode).toBe(false);
    expect(mocks.addToast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', message: 'edit hydrate failed' })
    );
  });

  it('keeps the latest edit hydration result when multiple edits race', async () => {
    let resolveFirst;
    let resolveSecond;
    mocks.loadProduct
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
    const first = wrapper.vm.handleEditWithHydration({ id: 'p-1', name: 'First Lite' });
    const second = wrapper.vm.handleEditWithHydration({ id: 'p-2', name: 'Second Lite' });

    resolveSecond({
      id: 'p-2',
      name: 'Second Product',
      variants: [{ id: 'v-2', sku: 'SKU-2', status: 'active' }],
    });
    await second;

    resolveFirst({
      id: 'p-1',
      name: 'Stale Product',
      variants: [{ id: 'v-1', sku: 'SKU-1', status: 'active' }],
    });
    await first;

    expect(wrapper.vm.editingProduct.id).toBe('p-2');
    expect(wrapper.vm.editingProduct.name).toBe('Second Product');
  });

  it('lazily mounts product workflow modal on demand instead of eagerly rendering detail modal', async () => {
    const wrapper = createWrapper();

    // 未打开详情前不挂载异步工作流弹窗，首屏零额外 chunk 下载
    expect(wrapper.find('[data-testid="workflow-modal"]').exists()).toBe(false);

    wrapper.vm.handleView({ id: 'p-1', name: 'Demo Product' });
    await wrapper.vm.$nextTick();

    expect(wrapper.find('[data-testid="workflow-modal"]').exists()).toBe(true);
    expect(wrapper.html()).not.toContain('header-actions');
  });

  it('opens workflow detail immediately without pre-hydrating product detail', async () => {
    let resolveLoad;
    mocks.loadProduct.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveLoad = resolve;
        })
    );

    const wrapper = createWrapper();
    const pending = wrapper.vm.handleView({ id: 'p-9', name: 'Quick View' });

    expect(wrapper.vm.showDetailModal).toBe(true);
    expect(wrapper.vm.viewingProduct).toEqual({ id: 'p-9', name: 'Quick View', mainImage: null });
    expect(mocks.loadProduct).not.toHaveBeenCalled();

    resolveLoad?.({
      id: 'p-9',
      name: 'Hydrated View',
      variants: [{ id: 'v-9', sku: 'SKU-9', status: 'active' }],
    });
    await pending;
  });

  it('renders header action icons for create/import/export/stats', () => {
    const wrapper = createWrapper();
    const iconNames = wrapper.findAllComponents(AppIcon).map((icon) => icon.props('name'));

    expect(iconNames).toEqual(
      expect.arrayContaining(['plus', 'arrow-up-tray', 'arrow-down-tray', 'chart-bar'])
    );
  });

  it('handleModalSuccess refreshes with current filters and bypasses cache', async () => {
    const wrapper = createWrapper();
    wrapper.vm.filters.search = 'sneaker';
    wrapper.vm.filters.status = 'active';
    wrapper.vm.pagination.page = 2;

    await wrapper.vm.handleModalSuccess();

    expect(mocks.loadProducts).toHaveBeenLastCalledWith(
      { page: 2, status: 'active', search: 'sneaker' },
      true
    );
  });

  it('preserves query.edit when edit hydration fails during auto-open', async () => {
    mocks.route.query = { edit: 'p-404' };
    mocks.loadProduct.mockResolvedValue(null);

    createWrapper();
    await vi.waitFor(() => {
      expect(mocks.loadProduct).toHaveBeenCalledWith('p-404');
    });

    expect(mocks.routerReplace).not.toHaveBeenCalled();
  });

  it('opens edit modal immediately while query.edit hydration is still pending', async () => {
    mocks.route.query = { edit: 'p-pending' };
    let resolveProduct;
    mocks.loadProduct.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveProduct = resolve;
        })
    );

    const wrapper = createWrapper();
    await wrapper.vm.$nextTick();

    expect(wrapper.vm.showCreateModal).toBe(true);
    expect(wrapper.vm.isEditMode).toBe(true);

    resolveProduct({ id: 'p-pending', name: 'Hydrated Pending Product' });
    await vi.waitFor(() => {
      expect(mocks.routerReplace).toHaveBeenCalledWith({
        path: '/admin/products',
        query: {},
      });
    });
  });

  it('does not reopen query.edit modal after user closes it during pending hydration', async () => {
    mocks.route.query = { edit: 'p-close-race' };
    let resolveProduct;
    mocks.loadProduct.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveProduct = resolve;
        })
    );

    const wrapper = createWrapper();
    await wrapper.vm.$nextTick();

    expect(wrapper.vm.showCreateModal).toBe(true);

    wrapper.vm.showCreateModal = false;
    await wrapper.vm.$nextTick();

    resolveProduct({ id: 'p-close-race', name: 'Late Product' });
    await Promise.resolve();
    await Promise.resolve();

    expect(wrapper.vm.showCreateModal).toBe(false);
  });

  it('opens create modal when clicking create button', async () => {
    const wrapper = createWrapper();

    wrapper.vm.handleCreate();
    await wrapper.vm.$nextTick();

    expect(wrapper.vm.showCreateModal).toBe(true);
    expect(wrapper.find('[data-testid="product-create-modal"]').exists()).toBe(true);
  });

  it('enforces read-only products:read mode by hiding write actions, skipping manage endpoints, and ignoring ?edit=', async () => {
    mocks.hasPermission.mockImplementation((perm) => perm === 'products:read');
    mocks.route.query = { edit: 'p-forbidden-edit' };

    const wrapper = createWrapper();
    await Promise.resolve();
    await Promise.resolve();

    const iconNames = wrapper.findAllComponents(AppIcon).map((icon) => icon.props('name'));
    expect(iconNames).not.toContain('plus');
    expect(iconNames).not.toContain('arrow-up-tray');
    expect(iconNames).not.toContain('arrow-down-tray');
    expect(mocks.loadTree).not.toHaveBeenCalled();
    expect(mocks.getVisualSearchStatus).not.toHaveBeenCalled();
    expect(mocks.loadProduct).not.toHaveBeenCalled();
    expect(wrapper.vm.showCreateModal).toBe(false);

    wrapper.vm.handleCreate();
    wrapper.vm.handleDelete({ id: 'p-1', name: 'Demo' });
    expect(wrapper.vm.showCreateModal).toBe(false);
    expect(wrapper.vm.showDeleteModal).toBe(false);
  });

  it('isolates ?id= and ?edit= query watchers when Keep-Alive route leaves /admin/products', async () => {
    const wrapper = createWrapper();
    await Promise.resolve();
    mocks.loadProduct.mockClear();
    mocks.routerReplace.mockClear();

    // 离开 /admin/products 后其他页面的 ?id= / ?edit= 绝不应触发商品页请求或僵尸弹窗
    mocks.route.path = '/admin/orders';
    mocks.route.query = { id: 'ord-999', edit: 'ord-888' };
    await wrapper.vm.$nextTick();
    await Promise.resolve();

    expect(mocks.loadProduct).not.toHaveBeenCalled();
    expect(wrapper.vm.showDetailModal).toBe(false);
    expect(wrapper.vm.showCreateModal).toBe(false);
    expect(mocks.routerReplace).not.toHaveBeenCalled();
  });
});
