import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { ref } from 'vue';
import ProductSelect from '../ProductSelect.vue';

const salesProducts = ref([]);
const adminProducts = ref([]);
const adminError = ref('');
const adminErrorCode = ref(null);

const mocks = vi.hoisted(() => ({
  loadSalesProducts: vi.fn(),
  retryLoadSalesProducts: vi.fn(),
  loadProducts: vi.fn(),
}));

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    t: (_key, fallback) => fallback || '',
  }),
}));

vi.mock('@/composables/useProducts', () => ({
  useProducts: () => ({
    products: adminProducts,
    loadProducts: mocks.loadProducts,
    loading: ref(false),
    error: adminError,
    errorCode: adminErrorCode,
  }),
}));

vi.mock('@/composables/useSalesProducts', () => ({
  useSalesProducts: () => ({
    products: salesProducts,
    loadSalesProducts: mocks.loadSalesProducts,
    retryLoadSalesProducts: mocks.retryLoadSalesProducts,
    loading: ref(false),
    error: ref(''),
  }),
}));

vi.mock('@vueuse/core', () => ({
  onClickOutside: vi.fn(),
  useDebounceFn: (fn) => fn,
}));

describe('ProductSelect sales image rendering', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    salesProducts.value = [
      {
        id: 'prod-1',
        name: 'Desk',
        brand: 'ACME',
        series: 'Series A',
        primaryImage: 'https://cdn.example.com/desk.png',
      },
    ];
    adminProducts.value = [];
    adminError.value = '';
    adminErrorCode.value = null;
  });

  it('keeps absolute sales product image urls intact', async () => {
    const wrapper = mount(ProductSelect, {
      props: {
        mode: 'sales',
      },
      global: {
        stubs: {
          AppIcon: { template: '<div />' },
          AppImage: {
            props: ['src'],
            template: '<img :src="src" data-testid="product-image" />',
          },
        },
      },
    });

    await wrapper.find('input').trigger('focus');

    expect(wrapper.find('[data-testid="product-image"]').attributes('src')).toBe(
      'https://cdn.example.com/desk.png'
    );
  });

  it('shows admin load errors locally and retries the current admin search', async () => {
    mocks.loadProducts.mockImplementation(async () => {
      adminError.value = 'Admin load failed';
      return false;
    });

    const wrapper = mount(ProductSelect, {
      props: {
        mode: 'admin',
      },
      global: {
        stubs: {
          AppIcon: { template: '<div />' },
          AppImage: { template: '<img />' },
        },
      },
    });

    const input = wrapper.find('input');
    await input.setValue('desk');
    await input.trigger('focus');
    await wrapper.vm.$nextTick();

    expect(wrapper.text()).toContain('Admin load failed');
    expect(wrapper.emitted('load-error')?.[0]?.[0]).toBe('Admin load failed');

    await wrapper.get('[data-testid="unified-product-retry"]').trigger('click');

    expect(mocks.loadProducts).toHaveBeenCalledTimes(2);
    expect(mocks.loadProducts).toHaveBeenNthCalledWith(1, {
      search: 'desk',
      limit: 10,
      page: 1,
      includeFilters: false,
    });
    expect(mocks.loadProducts).toHaveBeenNthCalledWith(2, {
      search: 'desk',
      limit: 10,
      page: 1,
      includeFilters: false,
    });
  });

  it('renders graceful permission hint when admin role lacks products:manage (403)', async () => {
    mocks.loadProducts.mockImplementation(async () => {
      adminError.value = '权限不足';
      adminErrorCode.value = 'FORBIDDEN';
      return false;
    });

    const wrapper = mount(ProductSelect, {
      props: { mode: 'admin' },
      global: {
        stubs: {
          AppIcon: { template: '<div />' },
          AppImage: { template: '<img />' },
        },
      },
    });

    await wrapper.find('input').trigger('focus');
    await wrapper.vm.$nextTick();

    expect(wrapper.find('[data-testid="unified-product-forbidden"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="unified-product-retry"]').exists()).toBe(false);
  });

  it('loads sales products without url token on focus and search input', async () => {
    const wrapper = mount(ProductSelect, {
      props: {
        mode: 'sales',
      },
      global: {
        stubs: {
          AppIcon: { template: '<div />' },
          AppImage: { template: '<img />' },
        },
      },
    });

    const input = wrapper.find('input');
    await input.trigger('focus');
    expect(mocks.loadSalesProducts).toHaveBeenCalledTimes(1);
    expect(mocks.loadSalesProducts).toHaveBeenLastCalledWith({
      search: '',
      page: 1,
      limit: 12,
    });

    await input.setValue('lamp');

    expect(mocks.loadSalesProducts).toHaveBeenCalledTimes(2);
    expect(mocks.loadSalesProducts).toHaveBeenLastCalledWith({
      search: 'lamp',
      page: 1,
      limit: 12,
    });
  });
});
