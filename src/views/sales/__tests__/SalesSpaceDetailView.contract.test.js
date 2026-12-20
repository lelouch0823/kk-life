import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import SalesSpaceDetailView from '../SalesSpaceDetailView.vue';

const mocks = vi.hoisted(() => ({
  requestSales: vi.fn(),
  copyTextToClipboard: vi.fn(),
  addToast: vi.fn(),
}));

vi.mock('vue-router', () => ({
  useRoute: () => ({
    params: {
      id: 'space-1',
    },
  }),
}));

vi.mock('@/utils/clipboard', () => ({
  copyTextToClipboard: mocks.copyTextToClipboard,
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ addToast: mocks.addToast }),
}));

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({ t: (key) => key }),
}));

vi.mock('@/composables/useRequestAdapters', () => ({
  useRequestAdapters: () => ({
    requestSales: mocks.requestSales,
  }),
}));

describe('SalesSpaceDetailView contract', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('loads detail through the authenticated sales space api', async () => {
    mocks.requestSales.mockResolvedValue({
      json: async () => ({
        success: true,
        data: {
          id: 'space-1',
          name: '销售商品空间',
          template: 'product',
          template_data: '{}',
          files: [],
        },
      }),
    });

    mount(SalesSpaceDetailView, {
      global: {
        provide: {
          salesContext: {
            salesperson: ref({ id: 'sp-1', name: 'Alice' }),
          },
        },
        stubs: {
          AppIcon: true,
          AppImage: true,
          Skeleton: true,
          EmptyState: true,
        },
      },
    });

    await flushPromises();

    expect(mocks.requestSales).toHaveBeenCalledWith('/api/sales/spaces/space-1', {
      signal: expect.any(AbortSignal),
    });
  });

  it('surfaces real 403/404 server error message instead of generic fallback', async () => {
    mocks.requestSales.mockRejectedValueOnce(new Error('您无权访问此空间'));

    const wrapper = mount(SalesSpaceDetailView, {
      global: {
        provide: {
          salesContext: {
            salesperson: ref({ id: 'sp-1', name: 'Alice' }),
          },
        },
        stubs: {
          AppIcon: true,
          AppImage: true,
          Skeleton: true,
          EmptyState: true,
        },
      },
    });

    await flushPromises();
    expect(wrapper.text()).toContain('您无权访问此空间');
  });

  it('renders document spaces through a dedicated document template', async () => {
    mocks.requestSales.mockResolvedValue({
      json: async () => ({
        success: true,
        data: {
          id: 'space-1',
          name: '销售文档空间',
          template: 'document',
          template_data: '{}',
          files: [
            { id: 'file-1', name: '报价单.pdf', url: '/file/file-1', mimeType: 'application/pdf' },
          ],
        },
      }),
    });

    const wrapper = mount(SalesSpaceDetailView, {
      global: {
        provide: {
          salesContext: {
            salesperson: ref({ id: 'sp-1', name: 'Alice' }),
          },
        },
        stubs: {
          AppIcon: true,
          AppImage: true,
          Skeleton: true,
          EmptyState: true,
        },
      },
    });

    await flushPromises();
    await flushPromises();

    expect(wrapper.vm.spaceComponentKey).toBe('document');
  });

  it('renders client public share bar with password badge and copies /space/:token link for public spaces only', async () => {
    mocks.copyTextToClipboard.mockResolvedValueOnce(true);
    mocks.requestSales.mockResolvedValueOnce({
      json: async () => ({
        success: true,
        data: {
          id: 'space-1',
          name: '当季茶器画册',
          template: 'gallery',
          is_public: 1,
          hasPassword: true,
          share_token: 'pub-tok-88',
          template_data: '{}',
          files: [],
        },
      }),
    });

    const wrapper = mount(SalesSpaceDetailView, {
      global: {
        provide: {
          salesContext: {
            salesperson: ref({ id: 'sp-1', name: 'Alice' }),
          },
        },
        stubs: {
          AppIcon: true,
          AppImage: true,
          Skeleton: true,
          EmptyState: true,
        },
      },
    });

    await flushPromises();
    expect(wrapper.find('[data-testid="sales-space-share-bar"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="sales-space-password-badge"]').exists()).toBe(true);

    await wrapper.get('[data-testid="sales-space-copy-share-link"]').trigger('click');
    await flushPromises();

    expect(mocks.copyTextToClipboard).toHaveBeenCalledWith(
      expect.stringMatching(/\/space\/pub-tok-88$/)
    );
    expect(mocks.addToast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'success' })
    );
  });
});
