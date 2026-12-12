import { describe, it, expect, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import Login from '@/views/Login.vue';
import SalesListView from '@/views/sales/SalesListView.vue';

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({ t: (key) => key }),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ addToast: vi.fn() }),
}));

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn(), currentRoute: { value: { query: {} } } }),
  useRoute: () => ({ params: { token: 'sales-token' }, path: '/sales' }),
}));

describe('sales a11y', () => {
  const mockObserver = {
    observe: vi.fn(),
    unobserve: vi.fn(),
    disconnect: vi.fn(),
  };

  vi.stubGlobal(
    'IntersectionObserver',
    vi.fn(() => mockObserver)
  );

  it('unified login error uses aria-live alert region', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: { enabled: false } }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: async () => ({ success: false, error: 'invalid password' }),
      });
    vi.stubGlobal('fetch', fetchMock);

    const wrapper = mount(Login, {
      global: {
        stubs: { AppIcon: true, BrandLogo: true },
      },
    });
    await flushPromises();

    const inputs = wrapper.findAll('input');
    await inputs[0].setValue('sales1');
    await inputs[1].setValue('wrong');
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();

    const alert = wrapper.find('[data-testid="login-error"]');
    expect(alert.exists()).toBe(true);
    expect(alert.attributes('role')).toBe('alert');
    expect(alert.attributes('aria-live')).toBe('assertive');

    wrapper.unmount();
    vi.unstubAllGlobals();
    vi.stubGlobal(
      'IntersectionObserver',
      vi.fn(() => mockObserver)
    );
  });

  it('primary touch targets are >= 44px in sales flow', async () => {
    const searchQuery = ref('abc');
    const wrapper = mount(SalesListView, {
      global: {
        provide: {
          salesContext: {
            orders: ref([]),
            loading: ref(false),
            loadOrders: vi.fn(),
            pagination: { page: 1, totalPages: 1, total: 0 },
            searchQuery,
            salesOrderMode: ref('refactor'),
            salesOrderStateMachine: { error: ref('') },
          },
        },
        stubs: {
          OrderList: true,
          AppIcon: true,
        },
      },
    });

    await wrapper.vm.$nextTick();
    const clearBtn = wrapper.find('button');

    expect(clearBtn.exists()).toBe(true);
    expect(clearBtn.classes()).toContain('min-h-11');
  });
});
