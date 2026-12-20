import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import Customers from '@/views/Customers.vue';
import CustomerDetailContent from '@/components/customer/CustomerDetailContent.vue';
import CustomerImportModal from '@/components/customer/CustomerImportModal.vue';
import { parseSpreadsheetFile } from '@/utils/spreadsheet';

const mocks = vi.hoisted(() => ({
  authFetch: vi.fn(),
  addToast: vi.fn(),
  setContext: vi.fn(),
  subscribeModule: vi.fn(() => vi.fn()),
  publishDomainRefresh: vi.fn(),
  getTopicVersion: vi.fn(() => 0),
  route: null,
  routerReplace: vi.fn(),
}));

vi.mock('vue-router', async () => {
  const { reactive } = await import('vue');
  const route = reactive({ path: '/admin/customers', query: {} });
  mocks.route = route;
  return {
    useRoute: () => route,
    useRouter: () => ({ push: vi.fn(), replace: mocks.routerReplace }),
  };
});

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({ t: (_k, fallback) => fallback || _k }),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ addToast: mocks.addToast }),
}));

vi.mock('@/composables/useAuth', () => ({
  useAuth: () => ({ authFetch: mocks.authFetch }),
}));

vi.mock('@/composables/useAI', () => ({
  useAI: () => ({ setContext: mocks.setContext }),
}));

vi.mock('@/composables/useAppRefreshBus', () => ({
  useAppRefreshBus: () => ({
    subscribeModule: mocks.subscribeModule,
    publishDomainRefresh: mocks.publishDomainRefresh,
    getTopicVersion: mocks.getTopicVersion,
  }),
}));

vi.mock('@/utils/spreadsheet', () => ({
  parseSpreadsheetFile: vi.fn(),
}));

function jsonResponse(payload) {
  return { json: async () => payload };
}

describe('Customers SOTA fixes (single-instance detail, parallel overview orders, import header matching)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.route.path = '/admin/customers';
    mocks.route.query = {};
    mocks.authFetch.mockResolvedValue(
      jsonResponse({
        success: true,
        data: [
          { id: 'cus-1', name: 'Alice' },
          { id: 'cus-2', name: 'Bob' },
        ],
        pagination: { page: 1, limit: 20, total: 2, totalPages: 2 },
      })
    );
  });

  it('mounts only desktop CustomerDetailContent (and never mobile CustomerDetailPanel) on desktop viewport', async () => {
    const wrapper = mount(Customers, {
      global: {
        stubs: {
          PermissionDeniedState: { template: '<div />' },
          SearchInput: { template: '<input />' },
          AppButton: { template: '<button><slot name="icon-left" /><slot /></button>' },
          AppIcon: { template: '<i />' },
          AppTable: { template: '<div />' },
          Pagination: { template: '<div />' },
          Modal: { props: ['modelValue'], template: '<div v-if="modelValue"><slot /></div>' },
          CustomerForm: { template: '<div />' },
          CustomerCards: { template: '<div />' },
          CustomerImportModal: { template: '<div />' },
          StatusBadge: { template: '<span><slot /></span>' },
          CustomerDetailContent: {
            props: ['customer'],
            template: '<div data-testid="desktop-detail">{{ customer?.name }}</div>',
          },
          CustomerDetailPanel: {
            props: ['modelValue', 'customer'],
            template: '<div data-testid="mobile-detail-modal" />',
          },
        },
      },
    });
    await flushPromises();

    wrapper.vm.openDetail({ id: 'cus-1', name: 'Alice' });
    await flushPromises();

    expect(wrapper.findAll('[data-testid="desktop-detail"]')).toHaveLength(1);
    expect(wrapper.find('[data-testid="mobile-detail-modal"]').exists()).toBe(false);

    // 翻页清空已选 ID，防跨页误全选
    wrapper.vm.toggleSelect('cus-1');
    expect(wrapper.vm.selectedIds).toEqual(['cus-1']);
    wrapper.vm.changePage(2);
    expect(wrapper.vm.selectedIds).toEqual([]);
  });

  it('opens customer detail immediately when route.query.id is present on initial mount', async () => {
    mocks.route.query = { id: 'cus-deep' };
    mocks.authFetch.mockImplementation((url) => {
      if (String(url).includes('/cus-deep')) {
        return Promise.resolve(jsonResponse({ success: true, data: { id: 'cus-deep', name: 'Deep Link' } }));
      }
      return Promise.resolve(
        jsonResponse({ success: true, data: [], pagination: { page: 1, limit: 20, total: 0, totalPages: 1 } })
      );
    });

    const wrapper = mount(Customers, {
      global: {
        stubs: {
          PermissionDeniedState: { template: '<div />' },
          SearchInput: { template: '<input />' },
          AppButton: { template: '<button><slot /></button>' },
          AppIcon: { template: '<i />' },
          AppTable: { template: '<div />' },
          Pagination: { template: '<div />' },
          Modal: { template: '<div />' },
          CustomerForm: { template: '<div />' },
          CustomerCards: { template: '<div />' },
          CustomerImportModal: { template: '<div />' },
          StatusBadge: { template: '<span />' },
          CustomerDetailContent: {
            props: ['customer'],
            template: '<div data-testid="desktop-detail">{{ customer?.name }}</div>',
          },
          CustomerDetailPanel: { template: '<div />' },
        },
      },
    });
    await flushPromises();

    expect(wrapper.vm.showDetailPanel).toBe(true);
    expect(wrapper.vm.viewingCustomer?.id).toBe('cus-deep');
  });

  it('ignores ?id= query changes when Keep-Alive route leaves /admin/customers', async () => {
    const wrapper = mount(Customers, {
      global: {
        stubs: {
          PermissionDeniedState: { template: '<div />' },
          SearchInput: { template: '<input />' },
          AppButton: { template: '<button><slot /></button>' },
          AppIcon: { template: '<i />' },
          AppTable: { template: '<div />' },
          Pagination: { template: '<div />' },
          Modal: { template: '<div />' },
          CustomerForm: { template: '<div />' },
          CustomerCards: { template: '<div />' },
          CustomerImportModal: { template: '<div />' },
          StatusBadge: { template: '<span />' },
          CustomerDetailContent: { template: '<div />' },
          CustomerDetailPanel: { template: '<div />' },
        },
      },
    });
    await flushPromises();
    mocks.authFetch.mockClear();

    mocks.route.path = '/admin/orders';
    mocks.route.query = { id: 'ord-404' };
    await flushPromises();

    expect(mocks.authFetch).not.toHaveBeenCalled();
    expect(wrapper.vm.showDetailPanel).toBe(false);
  });

  it('loads stats and recent orders in parallel when CustomerDetailContent opens on overview tab', async () => {
    mocks.authFetch.mockImplementation((url) => {
      if (String(url).includes('/stats')) {
        return Promise.resolve(jsonResponse({ success: true, data: { orderCount: 2, segment: 'active' } }));
      }
      if (String(url).includes('/orders')) {
        return Promise.resolve(
          jsonResponse({
            success: true,
            data: [{ id: 'o-1', orderNo: 'SO-99', productName: 'Desk Lamp', status: 'confirmed' }],
          })
        );
      }
      return Promise.resolve(jsonResponse({ success: true, data: [] }));
    });

    const wrapper = mount(CustomerDetailContent, {
      props: { customer: { id: 'cus-1', name: 'Alice' } },
      global: {
        stubs: {
          ActionBar: { template: '<div><slot /></div>' },
          AppButton: { template: '<button><slot /></button>' },
          AppCard: { template: '<div><slot name="header" /><slot /></div>' },
          AppIcon: true,
          AppImage: true,
          EmptyState: { template: '<div data-testid="empty" />' },
          StatusBadge: { template: '<span />' },
          ConfirmDialog: { template: '<div />' },
          DestructiveConfirmModal: { template: '<div />' },
          MetricTile: { template: '<div />' },
        },
      },
    });
    await flushPromises();

    expect(mocks.authFetch).toHaveBeenCalledWith('/api/manage/customers/cus-1/stats');
    expect(mocks.authFetch).toHaveBeenCalledWith('/api/manage/customers/cus-1/orders');
    expect(wrapper.text()).toContain('Desk Lamp');
  });

  it('does not let company_name hijack customer name column in CustomerImportModal', async () => {
    parseSpreadsheetFile.mockResolvedValue([
      ['company_name', 'customer_name', 'phone'],
      ['ACME Corp', 'Alice Chen', '13800138000'],
    ]);

    const wrapper = mount(CustomerImportModal, {
      props: { modelValue: true },
      global: {
        stubs: {
          Modal: {
            props: ['modelValue', 'closable', 'closeOnBackdrop'],
            template: '<div v-if="modelValue"><slot /><slot name="footer" /></div>',
          },
          AppButton: { template: '<button><slot /></button>' },
          AppIcon: true,
        },
      },
    });

    await wrapper.vm.parseFile({ name: 'customers.xlsx' });
    await flushPromises();

    expect(wrapper.vm.parsedRows).toHaveLength(1);
    expect(wrapper.vm.parsedRows[0].company).toBe('ACME Corp');
    expect(wrapper.vm.parsedRows[0].name).toBe('Alice Chen');
  });
});
