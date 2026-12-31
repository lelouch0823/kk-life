import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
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
    {
      variantId: 'var-1',
      sku: 'JKT-001-S',
      options: { size: 'S' },
      moq: 2,
      orderStep: 1,
      packSize: 1,
    },
    {
      variantId: 'var-2',
      sku: 'JKT-001-M',
      options: { size: 'M' },
      moq: 2,
      orderStep: 1,
      packSize: 1,
    },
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

const mountedWrappers = [];
const trackWrapper = (wrapper) => {
  mountedWrappers.push(wrapper);
  return wrapper;
};

const mountPanel = (props = {}) =>
  trackWrapper(
    mount(OrderPreorderTriagePanel, {
      props: { orderId: 'order-1', canManage: true, ...props },
    })
  );

describe('OrderPreorderTriagePanel', () => {
  beforeEach(() => {
    mocks.requestAuth.mockReset();
    mocks.addToast.mockReset();
  });

  afterEach(() => {
    while (mountedWrappers.length > 0) {
      mountedWrappers.pop().unmount();
    }
    vi.useRealTimers();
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
      ([url, opts]) =>
        url === API.MANAGE_PREORDER_TRIAGE_CONFIRM('res-1') && opts?.method === 'POST'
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

    const writeCall = mocks.requestAuth.mock.calls.find(([, opts]) => opts?.method === 'POST');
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
      mocks.requestAuth.mock.calls.some(
        ([url]) => url === API.MANAGE_PREORDER_TRIAGE_SOURCING('res-1')
      )
    ).toBe(true);

    await wrapper.get('[data-testid="triage-rerun-res-1"]').trigger('click');
    await flushPromises();
    expect(
      mocks.requestAuth.mock.calls.some(
        ([url]) => url === API.MANAGE_PREORDER_TRIAGE_RERUN('res-1')
      )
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
      mocks.requestAuth.mock.calls.some(
        ([url, opts]) =>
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
    expect(
      wrapper.get('[data-testid="triage-link-res-1-prod-1"]').attributes('disabled')
    ).toBeUndefined();
  });

  it('offers sourcing action for high and medium ready items as surface variant', async () => {
    const items = [
      makeItem({ id: 'r-high', confidenceTier: 'high' }),
      makeItem({
        id: 'r-medium',
        confidenceTier: 'medium',
        candidates: [makeCandidate({ productId: 'p-med' })],
      }),
    ];
    mocks.requestAuth.mockResolvedValue(jsonResponse(makePrecheckData(items)));
    const wrapper = mountPanel();
    await flushPromises();

    expect(wrapper.find('[data-testid="triage-sourcing-r-high"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="triage-sourcing-r-medium"]').exists()).toBe(true);
  });

  it('switches active candidate variant clues, sku and available qty before confirming link', async () => {
    const candidate = makeCandidate({
      sku: 'TOP-SKU',
      variants: [
        {
          variantId: 'var-1',
          sku: 'SKU-S',
          options: { size: 'S' },
          availableQuantity: 4,
          clues: { purchase: { lastPurchasePrice: 111, minPurchasePrice: 100, currency: 'CNY' } },
        },
        {
          variantId: 'var-2',
          sku: 'SKU-M',
          options: { size: 'M' },
          availableQuantity: 22,
          clues: { purchase: { lastPurchasePrice: 222, minPurchasePrice: 200, currency: 'CNY' } },
        },
      ],
    });
    mocks.requestAuth.mockResolvedValue(
      jsonResponse(makePrecheckData([makeItem({ candidates: [candidate] })]))
    );
    const wrapper = mountPanel();
    await flushPromises();

    const card = wrapper.get('[data-testid="triage-candidate-res-1-prod-1"]');
    expect(card.text()).toContain('SKU-S');
    expect(card.text()).toContain('最近采购价 CNY 111');
    expect(card.text()).toContain('当前规格现货 4');
    expect(card.text()).not.toContain('最近采购价 CNY 320');

    await wrapper.findComponent(Select).vm.$emit('update:modelValue', 'var-2');
    await wrapper.vm.$nextTick();

    expect(card.text()).toContain('SKU-M');
    expect(card.text()).toContain('最近采购价 CNY 222');
    expect(card.text()).toContain('当前规格现货 22');
    expect(card.text()).not.toContain('最近采购价 CNY 111');

    await wrapper.get('[data-testid="triage-link-res-1-prod-1"]').trigger('click');
    await flushPromises();
    const writeCall = mocks.requestAuth.mock.calls.find(([, opts]) => opts?.method === 'POST');
    expect(JSON.parse(writeCall[1].body)).toEqual({ productId: 'prod-1', variantId: 'var-2' });
  });

  it('falls back to generic unavailable copy for unknown or empty errorMessage codes', async () => {
    const item = makeItem({
      confidenceTier: 'low',
      candidates: [],
      errorMessage: 'SOME_UNKNOWN_VECTOR_CODE',
    });
    mocks.requestAuth.mockResolvedValue(jsonResponse(makePrecheckData([item])));
    const wrapper = mountPanel();
    await flushPromises();
    const reason = wrapper.get('[data-testid="triage-error-reason-res-1"]').text();
    expect(reason).toContain('视觉检索暂不可用');
    expect(reason).not.toContain('SOME_UNKNOWN_VECTOR_CODE');
  });

  it('renders same-image clue summary with up to 3 order numbers', async () => {
    const item = makeItem({
      clues: {
        sameImageOrderCount: 5,
        sameImageOrders: [
          { orderId: 'o1', orderNo: 'PO-A' },
          { orderId: 'o2', orderNo: 'PO-B' },
          { orderId: 'o3', orderNo: 'PO-C' },
          { orderId: 'o4', orderNo: 'PO-D' },
        ],
      },
    });
    mocks.requestAuth.mockResolvedValue(jsonResponse(makePrecheckData([item])));
    const wrapper = mountPanel();
    await flushPromises();
    const banner = wrapper.get('[data-testid="triage-same-image-res-1"]').text();
    expect(banner).toContain('同图预订单共 5 笔');
    expect(banner).toContain('PO-A');
    expect(banner).toContain('PO-C');
    expect(banner).not.toContain('PO-D');
  });

  it('queue mode loads /preorder-triage list with filters, renders orderNo and tolerates null line', async () => {
    const queueItem = makeItem({
      id: 'q-1',
      orderId: 'order-99',
      orderNo: 'SO-2026-099',
      storeName: '上海静安店',
      line: null,
      confidenceTier: 'low',
      candidates: [],
    });
    mocks.requestAuth.mockImplementation(async (url, options) => {
      if (!options || options.method === 'GET') {
        expect(url).toContain(`${API.MANAGE_PREORDER_TRIAGE}?`);
        expect(url).not.toContain('/precheck');
        return jsonResponse({ items: [queueItem], total: 1, page: 1, limit: 20 });
      }
      return jsonResponse({ resultId: 'q-1', status: 'linked' });
    });

    const wrapper = mountPanel({ orderId: '', canManage: false });
    await flushPromises();

    const firstUrl = new URL(mocks.requestAuth.mock.calls[0][0], 'http://localhost');
    expect(firstUrl.pathname).toBe(API.MANAGE_PREORDER_TRIAGE);
    expect(firstUrl.searchParams.get('page')).toBe('1');
    expect(firstUrl.searchParams.get('limit')).toBe('20');

    expect(wrapper.get('[data-testid="triage-order-ref-q-1"]').text()).toContain('SO-2026-099');
    expect(wrapper.get('[data-testid="triage-order-ref-q-1"]').text()).toContain('上海静安店');
    expect(wrapper.find('[data-testid="triage-item-q-1"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="preorder-rule-precheck"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="triage-queue-total"]').text()).toContain('1');

    // buyer 无 orders:manage 也能在队列模式发起确认（后端二次鉴权）
    await wrapper.get('[data-testid="triage-sourcing-q-1"]').trigger('click');
    await flushPromises();
    expect(
      mocks.requestAuth.mock.calls.some(
        ([url, opts]) =>
          url === API.MANAGE_PREORDER_TRIAGE_SOURCING('q-1') && opts?.method === 'POST'
      )
    ).toBe(true);
    const getCallsAfterWrite = mocks.requestAuth.mock.calls.filter(
      ([, opts]) => !opts || opts.method === 'GET'
    );
    expect(getCallsAfterWrite.length).toBeGreaterThanOrEqual(2);
    expect(wrapper.emitted('refresh-order')).toBeFalsy();
  });

  it('queue mode shows empty state and reloads with selected status filter', async () => {
    mocks.requestAuth.mockResolvedValue(jsonResponse({ items: [], total: 0, page: 1, limit: 20 }));
    const wrapper = mountPanel({ orderId: '' });
    await flushPromises();

    expect(wrapper.find('[data-testid="triage-queue-empty"]').exists()).toBe(true);

    const filterSelect = wrapper
      .get('[data-testid="triage-queue-status-filter"]')
      .findComponent(Select);
    filterSelect.vm.$emit('update:modelValue', 'pending');
    await flushPromises();

    const lastGet = [...mocks.requestAuth.mock.calls]
      .reverse()
      .find(([, opts]) => !opts || opts.method === 'GET');
    const url = new URL(lastGet[0], 'http://localhost');
    expect(url.searchParams.get('status')).toBe('pending');
    expect(url.searchParams.get('page')).toBe('1');
  });

  it('queue mode confirm link posts productId/variantId and silently reloads without refresh-order', async () => {
    const queueItem = makeItem({ id: 'q-link', orderNo: 'SO-1' });
    mocks.requestAuth.mockImplementation(async (_url, options) => {
      if (!options || options.method === 'GET') {
        return jsonResponse({ items: [queueItem], total: 1, page: 1, limit: 20 });
      }
      return jsonResponse({ ok: true });
    });
    const wrapper = mountPanel({ orderId: '' });
    await flushPromises();

    await wrapper.get('[data-testid="triage-link-q-link-prod-1"]').trigger('click');
    await flushPromises();

    const postCall = mocks.requestAuth.mock.calls.find(([, opts]) => opts?.method === 'POST');
    expect(postCall[0]).toBe(API.MANAGE_PREORDER_TRIAGE_CONFIRM('q-link'));
    expect(JSON.parse(postCall[1].body)).toEqual({ productId: 'prod-1', variantId: 'var-1' });
    expect(wrapper.emitted('refresh-order')).toBeFalsy();
  });

  it('polls silently every 5s while items are pending and stops once settled or unmounted', async () => {
    vi.useFakeTimers();
    let currentData = makePrecheckData([makeItem({ status: 'pending', candidates: [] })]);
    mocks.requestAuth.mockImplementation(async () => jsonResponse(currentData));

    const wrapper = mountPanel();
    await vi.advanceTimersByTimeAsync(0);

    const initialCalls = mocks.requestAuth.mock.calls.length;
    expect(initialCalls).toBe(1);

    await vi.advanceTimersByTimeAsync(5000);
    expect(mocks.requestAuth.mock.calls.length).toBe(2);
    // 静默轮询不触发骨架闪烁
    expect(wrapper.find('[data-testid="order-preorder-triage-panel"]').exists()).toBe(true);

    currentData = makePrecheckData([makeItem({ status: 'linked', candidates: [] })]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(mocks.requestAuth.mock.calls.length).toBe(3);

    // 已非 pending：不再继续轮询
    await vi.advanceTimersByTimeAsync(10000);
    expect(mocks.requestAuth.mock.calls.length).toBe(3);

    wrapper.unmount();
    await vi.advanceTimersByTimeAsync(10000);
    expect(mocks.requestAuth.mock.calls.length).toBe(3);
  });

  it('stops polling and aborts in-flight request when deactivated in keep-alive, and resumes on activated', async () => {
    vi.useFakeTimers();
    const { defineComponent, ref, KeepAlive } = await import('vue');
    const Host = defineComponent({
      components: { OrderPreorderTriagePanel, KeepAlive },
      setup() {
        const show = ref(true);
        return { show };
      },
      template: '<KeepAlive><OrderPreorderTriagePanel v-if="show" order-id="order-1" can-manage /></KeepAlive>',
    });

    let pendingSignal = null;
    mocks.requestAuth.mockImplementation(
      (_url, options) =>
        new Promise((_resolve, reject) => {
          pendingSignal = options?.signal || null;
          options?.signal?.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        })
    );

    const host = trackWrapper(mount(Host));
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.requestAuth).toHaveBeenCalledTimes(1);
    expect(pendingSignal).not.toBeNull();

    // 切离路由：仅 deactivated，不 unmount；在途请求被 abort 且后台不再打接口
    host.vm.show = false;
    await host.vm.$nextTick();
    expect(pendingSignal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(30000);
    expect(mocks.requestAuth).toHaveBeenCalledTimes(1);

    // 切回路由：恢复并刷新一次，之后继续每 5s 轮询
    mocks.requestAuth.mockImplementation(async () =>
      jsonResponse(makePrecheckData([makeItem({ status: 'pending', candidates: [] })]))
    );
    host.vm.show = true;
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.requestAuth.mock.calls.length).toBe(2);

    await vi.advanceTimersByTimeAsync(5000);
    expect(mocks.requestAuth.mock.calls.length).toBe(3);
  });

  it('backs off consecutive silent poll failures (5s -> 10s -> 20s) and resets to 5s after success', async () => {
    vi.useFakeTimers();
    const pendingData = makePrecheckData([makeItem({ status: 'pending', candidates: [] })]);
    let shouldFail = false;
    mocks.requestAuth.mockImplementation(async () => {
      if (shouldFail) throw new Error('network down');
      return jsonResponse(pendingData);
    });

    const wrapper = mountPanel();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.requestAuth).toHaveBeenCalledTimes(1);

    // 第一次 5s 正常触发，但失败 → 下次间隔退避为 10s
    shouldFail = true;
    await vi.advanceTimersByTimeAsync(5000);
    expect(mocks.requestAuth).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(5000);
    expect(mocks.requestAuth).toHaveBeenCalledTimes(2); // 5s 时还未到 10s 退避点
    await vi.advanceTimersByTimeAsync(5000);
    expect(mocks.requestAuth).toHaveBeenCalledTimes(3); // 第 10s 第二次失败

    // 再退避到 20s
    await vi.advanceTimersByTimeAsync(10000);
    expect(mocks.requestAuth).toHaveBeenCalledTimes(3);
    shouldFail = false;
    await vi.advanceTimersByTimeAsync(10000);
    expect(mocks.requestAuth).toHaveBeenCalledTimes(4); // 第 20s 成功，重置退避

    // 成功后恢复正常 5s 轮询
    await vi.advanceTimersByTimeAsync(5000);
    expect(mocks.requestAuth).toHaveBeenCalledTimes(5);
    wrapper.unmount();
  });

  it('does not let scheduled poll preempt an in-flight non-silent load and releases loading afterwards', async () => {
    vi.useFakeTimers();
    let resolveNextPage = null;
    let nextPageStarted = 0;
    mocks.requestAuth.mockImplementation((url) => {
      const parsed = new URL(url, 'http://localhost');
      if (parsed.searchParams.get('page') === '2') {
        nextPageStarted += 1;
        return new Promise((resolve) => {
          resolveNextPage = resolve;
        });
      }
      return Promise.resolve(jsonResponse({ items: [makeItem({ status: 'pending', candidates: [] })], total: 50 }));
    });

    const wrapper = mountPanel({ orderId: '' });
    await vi.advanceTimersByTimeAsync(0);

    // 翻到第 2 页（非静默加载，挂起不返回）
    await wrapper.get('[data-testid="triage-queue-next"]').trigger('click');
    await vi.advanceTimersByTimeAsync(0);
    expect(nextPageStarted).toBe(1);
    expect(wrapper.get('[data-testid="triage-queue-next"]').attributes('disabled')).toBeDefined();

    // 5s 定时器触发时 loading=true，不发起抢占的静默轮询
    await vi.advanceTimersByTimeAsync(5000);
    expect(mocks.requestAuth.mock.calls.length).toBe(2);

    // 非静默请求返回后 loading 释放，分页恢复可用
    resolveNextPage(jsonResponse({ items: [makeItem({ status: 'pending', candidates: [] })], total: 50 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(wrapper.get('[data-testid="triage-queue-next"]').attributes('disabled')).toBeUndefined();
  });

  it('clears loading even when a programmatic silent load preempts an in-flight non-silent load', async () => {
    const resolvers = [];
    mocks.requestAuth.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        })
    );

    const wrapper = mountPanel();
    await flushPromises();
    expect(mocks.requestAuth).toHaveBeenCalledTimes(1);
    expect(wrapper.get('[data-testid="order-preorder-triage-panel-loading"]').exists()).toBe(true);

    // 首次 load 尚未返回时通过 vm 触发静默加载抢占（模拟内部并发调用）
    const silentPromise = wrapper.vm.load({ silent: true });
    expect(mocks.requestAuth).toHaveBeenCalledTimes(2);

    // 先让被抢占的旧请求晚返回（忽略），再让最新静默请求返回
    resolvers[0](jsonResponse(makePrecheckData([makeItem()])));
    resolvers[1](jsonResponse(makePrecheckData([makeItem()])));
    await silentPromise;
    await flushPromises();

    expect(wrapper.vm.loading).toBe(false);
    expect(wrapper.find('[data-testid="order-preorder-triage-panel"]').exists()).toBe(true);
    expect(wrapper.get('[aria-label="刷新预审"]').attributes('aria-busy')).toBeUndefined();
  });

  it('clears stale context data and selected variants when orderId changes', async () => {
    mocks.requestAuth.mockImplementation(async (url) => {
      if (String(url).includes('order-1')) {
        return jsonResponse(makePrecheckData([makeItem({ id: 'order-a-item' })]));
      }
      return new Promise(() => {});
    });

    const wrapper = mountPanel({ orderId: 'order-1' });
    await flushPromises();
    expect(wrapper.find('[data-testid="triage-item-order-a-item"]').exists()).toBe(true);

    await wrapper.setProps({ orderId: 'order-2' });
    await wrapper.vm.$nextTick();

    expect(wrapper.find('[data-testid="triage-item-order-a-item"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="triage-variant-select-order-a-item-prod-1"]').exists()).toBe(
      false
    );
  });

  it('reuses Idempotency-Key across retries on network/5xx failure and rotates after success', async () => {
    const postKeys = [];
    let failCount = 0;
    mocks.requestAuth.mockImplementation(async (url, options) => {
      if (options?.method === 'POST') {
        postKeys.push(options.headers['Idempotency-Key']);
        failCount += 1;
        if (failCount <= 2) {
          const err = new Error('server error');
          err.status = 500;
          throw err;
        }
        return jsonResponse({ resultId: 'res-1', status: 'linked' });
      }
      return jsonResponse(makePrecheckData([makeItem()]));
    });

    const wrapper = mountPanel();
    await flushPromises();

    // 连续两次网络失败：幂等键保持一致
    await wrapper.get('[data-testid="triage-sourcing-res-1"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-testid="triage-sourcing-res-1"]').trigger('click');
    await flushPromises();
    expect(postKeys).toHaveLength(2);
    expect(postKeys[0]).toBeTruthy();
    expect(postKeys[1]).toBe(postKeys[0]);

    // 第三次成功（仍复用本次操作键）→ 成功后再发起相同动作必须生成新 key
    await wrapper.get('[data-testid="triage-sourcing-res-1"]').trigger('click');
    await flushPromises();
    expect(postKeys[2]).toBe(postKeys[0]);

    await wrapper.get('[data-testid="triage-sourcing-res-1"]').trigger('click');
    await flushPromises();
    expect(postKeys[3]).toBeTruthy();
    expect(postKeys[3]).not.toBe(postKeys[0]);
  });

  it('resumes loading and polling on first reactivation for a dynamically v-if mounted panel inside KeepAlive', async () => {
    vi.useFakeTimers();
    const { defineComponent, ref, KeepAlive } = await import('vue');

    const InnerPage = defineComponent({
      components: { OrderPreorderTriagePanel },
      props: { ready: { type: Boolean, default: false } },
      template:
        '<div><OrderPreorderTriagePanel v-if="ready" order-id="order-1" can-manage /></div>',
    });

    const Host = defineComponent({
      components: { InnerPage, KeepAlive },
      setup() {
        const active = ref(true);
        const ready = ref(false);
        return { active, ready };
      },
      template: '<KeepAlive><InnerPage v-if="active" :ready="ready" /></KeepAlive>',
    });

    mocks.requestAuth.mockImplementation(async () =>
      jsonResponse(makePrecheckData([makeItem({ status: 'pending', candidates: [] })]))
    );

    const host = trackWrapper(mount(Host));
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.requestAuth).toHaveBeenCalledTimes(0);

    // 父页处于激活态后通过 v-if 动态挂载面板（仅触发 onMounted，不会触发首次 onActivated）
    host.vm.ready = true;
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.requestAuth).toHaveBeenCalledTimes(1);

    // 切离缓存：停用并停止轮询
    host.vm.active = false;
    await host.vm.$nextTick();
    await vi.advanceTimersByTimeAsync(30000);
    expect(mocks.requestAuth).toHaveBeenCalledTimes(1);

    // 首次切回激活：不能吞掉，必须立即恢复拉取并恢复 5s 轮询
    host.vm.active = true;
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.requestAuth).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(5000);
    expect(mocks.requestAuth).toHaveBeenCalledTimes(3);
  });

  it('rotates Idempotency-Key when requestAuth throws a 409 AppError', async () => {
    const postKeys = [];
    let attempt = 0;
    mocks.requestAuth.mockImplementation(async (_url, options) => {
      if (options?.method === 'POST') {
        postKeys.push(options.headers['Idempotency-Key']);
        attempt += 1;
        if (attempt === 1) {
          const err = new Error('状态冲突');
          err.status = 409;
          throw err;
        }
        if (attempt === 2) {
          const err = new Error('参数错误');
          err.response = { status: 400 };
          throw err;
        }
        return jsonResponse({ resultId: 'res-1', status: 'sourcing_confirmed' });
      }
      return jsonResponse(makePrecheckData([makeItem()]));
    });

    const wrapper = mountPanel();
    await flushPromises();

    await wrapper.get('[data-testid="triage-sourcing-res-1"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-testid="triage-sourcing-res-1"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-testid="triage-sourcing-res-1"]').trigger('click');
    await flushPromises();

    expect(postKeys).toHaveLength(3);
    expect(postKeys[0]).toBeTruthy();
    expect(postKeys[1]).toBeTruthy();
    expect(postKeys[2]).toBeTruthy();
    expect(postKeys[1]).not.toBe(postKeys[0]);
    expect(postKeys[2]).not.toBe(postKeys[1]);
  });

  it('keeps pending polling chain alive with backoff after a manual refresh fails and clears error on orderId switch', async () => {
    vi.useFakeTimers();
    const pendingData = makePrecheckData([makeItem({ status: 'pending', candidates: [] })]);
    let failNext = false;
    mocks.requestAuth.mockImplementation(async () => {
      if (failNext) {
        failNext = false;
        throw new Error('manual refresh failed');
      }
      return jsonResponse(pendingData);
    });

    const wrapper = mountPanel({ orderId: 'order-1' });
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.requestAuth).toHaveBeenCalledTimes(1);

    // 在 5s 定时器触发前手动点击刷新且失败：不应中断 pending 轮询链
    await vi.advanceTimersByTimeAsync(2000);
    failNext = true;
    await wrapper.get('[aria-label="刷新预审"]').trigger('click');
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.requestAuth).toHaveBeenCalledTimes(2);
    expect(wrapper.get('[data-testid="triage-inline-error"]').text()).toContain(
      'manual refresh failed'
    );

    // 首次失败退避至 10s：5s 时不触发，10s 时自动恢复静默轮询
    await vi.advanceTimersByTimeAsync(5000);
    expect(mocks.requestAuth).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5000);
    expect(mocks.requestAuth).toHaveBeenCalledTimes(3);

    // 恢复成功后回到正常 5s 周期
    await vi.advanceTimersByTimeAsync(5000);
    expect(mocks.requestAuth).toHaveBeenCalledTimes(4);

    // 再触发一次失败产生错误，然后切换 orderId，确认旧错误被立即清空
    failNext = true;
    await wrapper.get('[aria-label="刷新预审"]').trigger('click');
    await vi.advanceTimersByTimeAsync(0);
    expect(wrapper.find('[data-testid="triage-inline-error"]').exists()).toBe(true);

    mocks.requestAuth.mockImplementation(() => new Promise(() => {}));
    await wrapper.setProps({ orderId: 'order-2' });
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[data-testid="order-preorder-triage-panel-error"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="order-preorder-triage-panel-loading"]').exists()).toBe(true);
  });
});
