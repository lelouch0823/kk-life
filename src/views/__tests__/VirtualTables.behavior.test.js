import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import AuditLogs from '../AuditLogs.vue';
import Members from '../Members.vue';
import GoodsOverview from '../GoodsOverview.vue';
import InventoryDashboard from '../InventoryDashboard.vue';
import StocktakeManager from '../StocktakeManager.vue';

const mocks = vi.hoisted(() => ({
  authFetch: vi.fn(),
  authFetchJson: vi.fn(),
}));

vi.mock('vue-router', () => ({
  useRoute: () => ({ path: '/admin/members', query: {} }),
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
}));

vi.mock('@/composables/useAuth', () => ({
  useAuth: () => ({
    authFetch: mocks.authFetch,
    authFetchJson: mocks.authFetchJson,
    currentUser: ref({ id: 'u-1', role: 'admin', isOwner: true }),
  }),
}));

vi.mock('@/composables/useAccessControl', () => ({
  useAccessControl: () => ({
    hasPermission: () => true,
    loadPermissions: vi.fn(async () => []),
  }),
}));

vi.mock('@/composables/useAI', () => ({
  useAI: () => ({ setContext: vi.fn() }),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ addToast: vi.fn() }),
}));

vi.mock('@/composables/useAppRefreshBus', () => ({
  useAppRefreshBus: () => ({
    subscribeModule: () => vi.fn(),
    getTopicVersion: () => 0,
    publishDomainRefresh: vi.fn(),
  }),
}));

vi.mock('@/composables/useStores', () => ({
  useStores: () => ({
    stores: ref([]),
    loadStores: vi.fn(async () => []),
  }),
}));

vi.mock('@/composables/useMembers', () => ({
  useMembers: () => ({
    members: ref([{ id: 'm-1', name: 'Alice', role: 'admin', status: 'active' }]),
    loading: ref(false),
    error: ref(''),
    errorCode: ref(null),
    roleSummary: ref({}),
    pagination: ref({ page: 1, limit: 50, total: 1, totalPages: 1 }),
    filters: ref({ search: '', role: '', storeId: '', isActive: '' }),
    loadMembers: vi.fn(async () => {}),
    createMember: vi.fn(),
    updateMember: vi.fn(),
    deleteMember: vi.fn(),
    resetPassword: vi.fn(),
    forceLogout: vi.fn(),
    transferOwnership: vi.fn(),
  }),
}));

vi.mock('@/composables/useGoodsOverview', () => ({
  useGoodsOverview: () => ({
    items: ref([{ id: 'g-1', sku: 'SKU-1', name: 'Demo', demand: 2, available: 5 }]),
    summary: ref({ totalItems: 1, totalDemand: 2, shortageCount: 0 }),
    pagination: ref({ page: 1, limit: 20, total: 1, totalPages: 1 }),
    filters: ref({ search: '', status: '', stockFilter: '', category: '', brand: '' }),
    availableFilters: ref({ brands: [], categories: [] }),
    selectedItems: ref([]),
    isAllSelected: ref(false),
    toggleSelect: vi.fn(),
    toggleSelectAll: vi.fn(),
    isSelected: vi.fn(() => false),
    clearSelection: vi.fn(),
    exportCSV: vi.fn(),
    isExportingCSV: ref(false),
    createPOFromSelected: vi.fn(),
    isCreatingPO: ref(false),
    loading: ref(false),
    error: ref(''),
    errorCode: ref(null),
    init: vi.fn(async () => {}),
  }),
}));

vi.mock('@/composables/useInventoryDashboard', () => ({
  useInventoryDashboard: () => ({
    data: ref({
      summary: { totalSkus: 10, lowStockCount: 1, zeroStockCount: 1, totalOnHand: 100 },
      lowStockItems: [{ id: 'ls-1', productName: 'A', sku: 'A-1', onHand: 2, alertThreshold: 5 }],
      zeroStockItems: [{ id: 'zs-1', productName: 'B', sku: 'B-1', onHand: 0 }],
      recentMovements: [{ id: 'mv-1', productName: 'C', sku: 'C-1', delta: -1, type: 'sale' }],
      topMovingItems: [{ id: 'tm-1', productName: 'D', sku: 'D-1', totalOut: 20 }],
    }),
    loading: ref(false),
    error: ref(''),
    errorCode: ref(null),
    init: vi.fn(async () => {}),
    loadDashboard: vi.fn(async () => {}),
  }),
}));

const AppTableSpyStub = {
  name: 'AppTable',
  props: {
    columns: { type: Array, default: () => [] },
    data: { type: Array, default: () => [] },
    loading: { type: Boolean, default: false },
    virtual: { type: Boolean, default: false },
    ariaLabel: { type: String, default: '' },
    virtualHeight: { type: String, default: '' },
  },
  emits: ['row-click'],
  template:
    '<div data-testid="app-table-spy" :data-virtual="String(Boolean(virtual))" :data-aria-label="ariaLabel || \'\'" />',
};

const commonStubs = {
  AppTable: AppTableSpyStub,
  ManagementListShell: {
    template:
      '<div><slot name="actions" /><slot name="filters" /><slot name="content" /><slot /></div>',
  },
  DashboardShell: {
    template:
      '<div><slot name="actions" /><slot name="kpis" /><slot name="main" /><slot name="secondary" /><slot /></div>',
  },
  SummaryStrip: { template: '<div><slot /></div>' },
  StatGroup: { template: '<div><slot /></div>' },
  MetricTile: { template: '<div />' },
  Modal: { template: '<div />' },
  ConfirmDialog: { template: '<div />' },
  Pagination: { template: '<div />' },
  EmptyState: { template: '<div />' },
  PermissionDeniedState: { template: '<div />' },
  StatusBadge: { template: '<span />' },
  AppButton: { template: '<button><slot /></button>' },
  AppIcon: { template: '<i />' },
  AppInput: { template: '<input />' },
  AppSelect: {
    props: ['modelValue', 'options', 'placeholder', 'size'],
    template: '<div />',
  },
  Select: {
    props: ['modelValue', 'options', 'placeholder', 'size'],
    template: '<div />',
  },
  AppCheckbox: { template: '<input type="checkbox" />' },
  Skeleton: { template: '<div />' },
  MemberFormModal: { template: '<div />' },
  MemberPasswordModal: { template: '<div />' },
  MemberTransferOwnershipModal: { template: '<div />' },
};

describe('High-frequency admin tables enable single-table virtual scrolling with semantic aria-label', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authFetch.mockResolvedValue({
      json: async () => ({
        success: true,
        data: [],
        pagination: { page: 1, pageSize: 50, total: 0, totalPages: 1 },
      }),
    });
    mocks.authFetchJson.mockImplementation(async (url) => {
      if (String(url).includes('/stocktakes/st-1')) {
        return {
          success: true,
          data: {
            id: 'st-1',
            code: 'ST-001',
            status: 'in_progress',
            items: [
              {
                id: 'sti-1',
                productName: 'Item 1',
                sku: 'S-1',
                expectedQty: 5,
                actualQty: 4,
                difference: -1,
              },
            ],
          },
        };
      }
      return {
        success: true,
        data: [{ id: 'st-1', code: 'ST-001', status: 'in_progress', itemCount: 1 }],
        pagination: { total: 1 },
      };
    });
  });

  function assertAllTablesVirtualWithAria(wrapper, expectedCount) {
    const tables = wrapper.findAll('[data-testid="app-table-spy"]');
    expect(tables).toHaveLength(expectedCount);
    for (const table of tables) {
      expect(table.attributes('data-virtual')).toBe('true');
      expect(table.attributes('data-aria-label').trim().length).toBeGreaterThan(0);
    }
  }

  it('enables virtual mode and aria-label on AuditLogs, Members, GoodsOverview, InventoryDashboard, and StocktakeManager (list + detail)', async () => {
    const auditWrapper = mount(AuditLogs, { global: { stubs: commonStubs } });
    await flushPromises();
    assertAllTablesVirtualWithAria(auditWrapper, 1);

    const membersWrapper = mount(Members, { global: { stubs: commonStubs } });
    await flushPromises();
    assertAllTablesVirtualWithAria(membersWrapper, 1);

    const goodsWrapper = mount(GoodsOverview, { global: { stubs: commonStubs } });
    await flushPromises();
    assertAllTablesVirtualWithAria(goodsWrapper, 1);

    const invWrapper = mount(InventoryDashboard, { global: { stubs: commonStubs } });
    await flushPromises();
    assertAllTablesVirtualWithAria(invWrapper, 4);

    const stocktakeWrapper = mount(StocktakeManager, { global: { stubs: commonStubs } });
    await flushPromises();
    assertAllTablesVirtualWithAria(stocktakeWrapper, 1);

    // 切入盘点明细视图，同样校验明细表开启 virtual 与语义 aria-label
    stocktakeWrapper.findComponent(AppTableSpyStub).vm.$emit('row-click', { id: 'st-1' });
    await flushPromises();
    assertAllTablesVirtualWithAria(stocktakeWrapper, 1);
  });
});
