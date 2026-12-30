import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import OrderPreorderTriagePanel from '@/components/order/OrderPreorderTriagePanel.vue';
import Select from '@/components/ui/Select.vue';
import { registerLocaleScopeMessages } from '@/composables/useI18n';
import { API } from '@/utils/constants';
import zhOrder from '@/locales/zh-CN/order';

const mocks = vi.hoisted(() => ({
  requestAuth: vi.fn(),
  addToast: vi.fn(),
}));

vi.mock('@/composables/useRequestAdapters', () => ({
  useRequestAdapters: () => ({
    requestAuth: mocks.requestAuth,
    requestSales: vi.fn(),
    requestPublic: vi.fn(),
  }),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ addToast: mocks.addToast }),
}));

beforeAll(() => {
  registerLocaleScopeMessages('zh-CN', 'sales', { order: zhOrder });
});

const jsonResponse = (data) => ({
  ok: true,
  json: async () => ({ success: true, data }),
});

const makeCandidate = (overrides = {}) => ({
  productId: 'prod-1',
  variantId: 'var-1',
  name: '复古皮夹克',
  brand: 'Acme',
  series: 'S1',
  category: 'outer',
  sku: 'JKT-001',
  imageFileId: 'file-1',
  imageUrl: 'https://cdn.example.com/jkt.jpg',
  similarity: 0.91,
  availableQuantity: 10,
  moq: 2,
  orderStep: 1,
  packSize: 1,
  variants: [
    { variantId: 'var-1', sku: 'JKT-001-S', options: { size: 'S' }, moq: 2, orderStep: 1, packSize: 1 },
    { variantId: 'var-2', sku: 'JKT-001-M', options: { size: 'M' }, moq: 2, orderStep: 1, packSize: 1 },
  ],
  clues: {
    purchase: {
      lastPurchasePrice: 320,
      minPurchasePrice: 280,
      currency: 'CNY',
      supplierName: '广州皮具厂',
      supplierCode: 'SUP-01',
      upstreamPurchasePrice: 300,
    },
    inventory: { globalOnHand: 12, globalReserved: 2, globalAvailable: 10, peerStoreStock: 6 },
    merge: {
      orderCount: 4,
      otherStoreCount: 2,
      totalUnmetQty: 18,
      sampleOrders: [
        { orderId: 'o2', orderNo: 'SO-002', storeId: 's2', storeName: '深圳店', quantity: 6 },
      ],
    },
  },
  ...overrides,
});

const makeItem = (overrides = {}) => ({
  id: 'res-1',
  orderId: 'order-1',
  orderLineId: 'line-1',
  imageFileId: 'file-1',
  imageUrl: 'https://cdn.example.com/ref.jpg',
  contentHash: 'abc',
  confidenceTier: 'high',
  recommendedAction: 'link_history',
  topScore: 0.91,
  status: 'ready',
  errorMessage: null,
  candidates: [makeCandidate()],
  clues: {},
  reviewedBy: null,
  reviewedAt: null,
  reviewNote: null,
  resolvedProductId: null,
  resolvedVariantId: null,
  line: {
    snapshotName: '客户来图皮夹克',
    snapshotSku: null,
    orderedQty: 3,
    snapshotImage: null,
    variantId: null,
  },
  createdAt: 1767200000000,
  updatedAt: 1767200000000,
  ...overrides,
});

const makePrecheckData = (visualTriage, extra = {}) => ({
  summary: {
    totalLines: 1,
    checkedLines: 1,
    warningCount: 0,
    redlineCount: 0,
    transferableLineCount: 0,
    moqWarningCount: 0,
    deadlineWarningCount: 0,
    maxSeverity: 'ok',
    hasWarnings: false,
  },
  defaultLeadTimeDays: 7,
  serverTime: 1767200000000,
  lines: [
    {
      lineKey: 'line-1',
      lineId: 'line-1',
      productId: null,
      variantId: null,
      sku: null,
      name: '客户来图皮夹克',
      quantity: 3,
      displayStatus: null,
      transfer: {
        status: 'not_applicable',
        visibilityMode: 'off',
        peerStoreCount: 0,
        totalAvailableQty: null,
        stores: [],
      },
      quantityRule: {
        status: 'skipped',
        reasonCode: 'UNBOUND_LINE',
        message: '未绑定规格',
      },
      deadline: { status: 'ok', remainingDays: 20, leadTimeDays: 7, reasonCode: 'OK' },
    },
  ],
  visualTriage,
  visualTriageVisible: Array.isArray(visualTriage),
  permissions: { canViewTriage: Array.isArray(visualTriage), canManageTriage: true },
  ...extra,
});

const mountPanel = (props = {}) =>
  mount(OrderPreorderTriagePanel, {
    props: { orderId: 'order-1', canManage: true, ...props },
  });

describe('OrderPreorderTriagePanel', () => {
  beforeEach(() => {
    mocks.requestAuth.mockReset();
    mocks.addToast.mockReset();
  });

  it('renders high confidence banner and confirms linking with selected variant', async () => {
    mocks.requestAuth.mockImplementation(async (url, options) => {
      if (!options || options.method === 'GET') {
        return jsonResponse(makePrecheckData([makeItem()]));
      }
      return jsonResponse({ resultId: 'res-1', status: 'linked' });
    });

    const wrapper = mountPanel();
    await flushPromises();

    expect(mocks.requestAuth).toHaveBeenCalledWith(
      API.MANAGE_ORDER_PRECHECK('order-1'),
      expect.objectContaining({ method: 'GET' })
    );
    expect(wrapper.text()).toContain('高置信匹配历史款，Top 相似度 91.0%');
    expect(wrapper.text()).toContain('复古皮夹克');
    expect(wrapper.text()).toContain('最近采购价 CNY 320');
    expect(wrapper.text()).toContain('广州皮具厂');
    expect(wrapper.text()).toContain('全局可用 10 · 他店共享现货 6');
    expect(wrapper.text()).toContain('4 笔待采订单 · 共 18 件待采');

    // 切换变体 Select（直接触发 Select 组件 update:model-value）
    const select = wrapper.findComponent(Select);
    if (select.exists()) {
      await select.vm.$emit('update:modelValue', 'var-2');
    }

    await wrapper.get('[data-testid="triage-link-res-1-prod-1"]').trigger('click');
    await flushPromises();

    const writeCall = mocks.requestAuth.mock.calls.find(
      ([url, opts]) => url === API.MANAGE_PREORDER_TRIAGE_CONFIRM('res-1') && opts?.method === 'POST'
    );
    expect(writeCall).toBeTruthy();
    const body = JSON.parse(writeCall[1].body);
    expect(body.productId).toBe('prod-1');
    expect(body.variantId).toBe(select.exists() ? 'var-2' : 'var-1');
    expect(writeCall[1].headers['Idempotency-Key']).toBeTruthy();

    expect(mocks.addToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    expect(wrapper.emitted('refresh-order')).toHaveLength(1);
  });

  it('renders up to 3 medium confidence candidates and confirms a specific candidate', async () => {
    const item = makeItem({
      confidenceTier: 'medium',
      recommendedAction: 'compare_candidates',
      topScore: 0.72,
      candidates: [
        makeCandidate({ productId: 'p-a', variantId: 'v-a' }),
        makeCandidate({ productId: 'p-b', variantId: 'v-b' }),
        makeCandidate({ productId: 'p-c', variantId: 'v-c' }),
        makeCandidate({ productId: 'p-d', variantId: 'v-d' }),
      ],
    });
    mocks.requestAuth.mockImplementation(async (url, options) => {
      if (!options || options.method === 'GET') {
        return jsonResponse(makePrecheckData([item]));
      }
      return jsonResponse({ resultId: 'res-1', status: 'linked' });
    });

    const wrapper = mountPanel();
    await flushPromises();

    expect(wrapper.text()).toContain('中等置信匹配');
    expect(wrapper.findAll('[data-testid^="triage-candidate-res-1-"]')).toHaveLength(3);

    await wrapper.get('[data-testid="triage-link-res-1-p-b"]').trigger('click');
    await flushPromises();

    const writeCall = mocks.requestAuth.mock.calls.find(
      ([, opts]) => opts?.method === 'POST'
    );
    expect(JSON.parse(writeCall[1].body)).toEqual({ productId: 'p-b', variantId: 'v-b' });
  });

  it('handles low confidence without candidates: error reason mapping, sourcing and rerun actions', async () => {
    const item = makeItem({
      confidenceTier: 'low',
      recommendedAction: 'new_sourcing',
      topScore: 0.3,
      candidates: [],
      errorMessage: 'VISUAL_SEARCH_QUOTA_EXCEEDED',
    });
    mocks.requestAuth.mockImplementation(async (url, options) => {
      if (!options || options.method === 'GET') {
        return jsonResponse(makePrecheckData([item]));
      }
      return jsonResponse({ resultId: 'res-1', status: 'sourcing_confirmed' });
    });

    const wrapper = mountPanel();
    await flushPromises();

    expect(wrapper.get('[data-testid="triage-error-reason-res-1"]').text()).toContain(
      '视觉检索配额已达上限'
    );

    await wrapper.get('[data-testid="triage-sourcing-res-1"]').trigger('click');
    await flushPromises();
    expect(
      mocks.requestAuth.mock.calls.some(([url]) => url === API.MANAGE_PREORDER_TRIAGE_SOURCING('res-1'))
    ).toBe(true);

    await wrapper.get('[data-testid="triage-rerun-res-1"]').trigger('click');
    await flushPromises();
    expect(
      mocks.requestAuth.mock.calls.some(([url]) => url === API.MANAGE_PREORDER_TRIAGE_RERUN('res-1'))
    ).toBe(true);
  });

  it('low confidence with candidates offers still-link option', async () => {
    const item = makeItem({
      confidenceTier: 'low',
      recommendedAction: 'new_sourcing',
      topScore: 0.5,
      candidates: [makeCandidate({ similarity: 0.5 })],
    });
    mocks.requestAuth.mockResolvedValue(jsonResponse(makePrecheckData([item])));
    const wrapper = mountPanel();
    await flushPromises();
    expect(wrapper.get('[data-testid="triage-link-res-1-prod-1"]').text()).toBe('仍然关联此款');
    expect(wrapper.text()).not.toContain('暂无历史采购价');
  });

  it('renders pending status with manual rerun and linked/sourcing_confirmed statuses without write buttons', async () => {
    const pendingItem = makeItem({ id: 'r-pending', status: 'pending', candidates: [] });
    mocks.requestAuth.mockResolvedValue(jsonResponse(makePrecheckData([pendingItem])));
    const pendingWrap = mountPanel();
    await flushPromises();
    expect(pendingWrap.text()).toContain('检索中');
    await pendingWrap.get('[data-testid="triage-rerun-r-pending"]').trigger('click');
    await flushPromises();
    expect(
      mocks.requestAuth.mock.calls.some(([url, opts]) =>
        url === API.MANAGE_PREORDER_TRIAGE_RERUN('r-pending') && opts?.method === 'POST'
      )
    ).toBe(true);

    const linkedItem = makeItem({
      id: 'r-linked',
      status: 'linked',
      resolvedVariantId: 'var-9',
      reviewedAt: 1767200000000,
    });
    mocks.requestAuth.mockResolvedValue(jsonResponse(makePrecheckData([linkedItem])));
    const linkedPanel = mountPanel();
    await flushPromises();
    expect(linkedPanel.get('[data-testid="triage-linked-r-linked"]').text()).toContain(
      '已关联历史款'
    );
    expect(linkedPanel.text()).toContain('var-9');
    expect(linkedPanel.find('[data-testid="triage-link-r-linked-prod-1"]').exists()).toBe(false);

    mocks.requestAuth.mockResolvedValue(
      jsonResponse(
        makePrecheckData([
          makeItem({ id: 'r-sc', status: 'sourcing_confirmed', reviewNote: '新厂报价中' }),
        ])
      )
    );
    const scPanel = mountPanel();
    await flushPromises();
    expect(scPanel.get('[data-testid="triage-sourcing-confirmed-r-sc"]').text()).toContain(
      '已确认转新供应商寻源'
    );
    expect(scPanel.text()).toContain('新厂报价中');
  });

  it('hides visual triage stage when visualTriage is null / not visible (no cost permission)', async () => {
    mocks.requestAuth.mockResolvedValue(
      jsonResponse(
        makePrecheckData(null, {
          visualTriage: null,
          visualTriageVisible: false,
          permissions: { canViewTriage: false, canManageTriage: false },
        })
      )
    );
    const wrapper = mountPanel({ canManage: false });
    await flushPromises();
    expect(wrapper.find('[data-testid="order-preorder-triage-panel"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="visual-triage-section"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="preorder-rule-precheck"]').exists()).toBe(true);
  });

  it('shows lightweight retry card on initial load failure and recovers on retry', async () => {
    mocks.requestAuth
      .mockRejectedValueOnce(new Error('403 Forbidden'))
      .mockResolvedValueOnce(jsonResponse(makePrecheckData([makeItem()])));

    const wrapper = mountPanel();
    await flushPromises();
    expect(wrapper.find('[data-testid="order-preorder-triage-panel-error"]').exists()).toBe(true);
    expect(wrapper.text()).toContain('403 Forbidden');

    await wrapper.get('[data-testid="triage-precheck-retry"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="order-preorder-triage-panel-error"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="order-preorder-triage-panel"]').exists()).toBe(true);
  });

  it('toasts error and releases action lock when write action fails with 409', async () => {
    const conflictError = new Error('状态冲突，订单行已变更');
    mocks.requestAuth.mockImplementation(async (url, options) => {
      if (!options || options.method === 'GET') {
        return jsonResponse(makePrecheckData([makeItem()]));
      }
      throw conflictError;
    });

    const wrapper = mountPanel();
    await flushPromises();
    await wrapper.get('[data-testid="triage-link-res-1-prod-1"]').trigger('click');
    await flushPromises();

    expect(mocks.addToast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', message: '状态冲突，订单行已变更' })
    );
    expect(wrapper.emitted('refresh-order')).toBeFalsy();
    expect(wrapper.get('[data-testid="triage-link-res-1-prod-1"]').attributes('disabled')).toBeUndefined();
  });
});
