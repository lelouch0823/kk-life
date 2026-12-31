import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import Select from '@/components/ui/Select.vue';
import { registerLocaleScopeMessages } from '@/composables/useI18n';
import zhPurchaseOrder from '@/locales/zh-CN/purchaseOrder';
import ProcurementAdviceCard from '../ProcurementAdviceCard.vue';

const { mockRequestAuth, mockOpenInNewTab } = vi.hoisted(() => ({
  mockRequestAuth: vi.fn(),
  mockOpenInNewTab: vi.fn(),
}));

vi.mock('@/composables/useRequestAdapters', () => ({
  useRequestAdapters: () => ({
    requestAuth: mockRequestAuth,
    requestPublic: vi.fn(),
    requestSales: vi.fn(),
  }),
}));

vi.mock('@/utils/browser', () => ({
  openInNewTab: mockOpenInNewTab,
}));

beforeAll(() => {
  registerLocaleScopeMessages('zh-CN', 'admin', { purchaseOrder: zhPurchaseOrder });
});

const buildBaseline = (overrides = {}) => ({
  baselineQty: 20,
  rawBaselineQty: 18,
  safetyStock: 5,
  targetCoverageDays: 26.25,
  baseTargetCoverageDays: 21,
  currentCoverageDays: 12.5,
  leadTimeDays: 7,
  safetyBufferDays: 7,
  dominantDriver: 'velocity',
  onHand: 40,
  reserved: 10,
  available: 30,
  inTransitQty: 8,
  totalDemand: 15,
  grossShortage: 0,
  netShortage: 0,
  shortage: 4,
  effectiveSupply: 38,
  seasonality: {
    month: 12,
    categoryGroup: 'warm_winter',
    label: '冬季保暖季',
    factor: 1.25,
    matchedKeyword: '羊毛',
    source: 'profile',
  },
  sales: {
    sold30dGlobal: 60,
    sold60dGlobal: 100,
    sold30dStore: 20,
    sold60dStore: 30,
    dailySales30Global: 2,
    dailySales60Global: 1.67,
    dailySales30Store: 0.67,
    dailySales60Store: 0.5,
    blendedDailySales: 1.234,
  },
  breakdown: {
    formulaNotes: ['动销补货需求与订单净缺口取大者'],
    components: {
      velocityReplenishmentNeed: 18,
      orderNetGap: 0,
      targetStockQty: 33,
      safetyStock: 5,
      rawBaselineQty: 18,
      suggestedBaselineQty: 20,
      effectiveSupply: 38,
    },
    constraints: { moq: 2, orderStep: 2, packSize: 5 },
    blendWeights: { weightGlobal: 0.4, weightStore: 0.6 },
  },
  ...overrides,
});

const buildIntel = (overrides = {}) => ({
  intelStatus: 'ok',
  items: [
    {
      title: 'New wool coat drop',
      summary: 'Official JP store listed a new wool coat colorway.',
      signalType: 'new_arrival',
      priceText: '¥42,900',
      discountText: '10% OFF',
      originalQuote: 'New color now available',
      sourceUrl: 'https://jp.example.com/products/coat',
      sourceName: '品牌日本官网',
      language: 'ja',
    },
  ],
  reasonCode: null,
  provenanceDroppedCount: 0,
  sourceUrls: ['https://jp.example.com/products/coat'],
  sourcesChecked: 2,
  sourcesSucceeded: 1,
  sourcesFailed: 1,
  cacheHit: false,
  cacheTtlSeconds: 21600,
  fetchedAt: 1760000000000,
  ...overrides,
});

const buildData = (baselineOverrides = {}, intelOverrides = {}) => ({
  target: { productId: 'p1', variantId: 'v1', isProductAggregate: false },
  baseline: buildBaseline(baselineOverrides),
  intel: buildIntel(intelOverrides),
});

const okResponse = (data) => ({ success: true, data });

const defaultItems = [{ productId: 'p1', variantId: 'v1', name: '羊毛大衣', sku: 'SKU-1' }];

describe('ProcurementAdviceCard', () => {
  beforeEach(() => {
    mockRequestAuth.mockReset();
    mockOpenInNewTab.mockReset();
  });

  it('renders ok intel status, baseline metrics, cache badge, intel item fields and provenance link', async () => {
    mockRequestAuth.mockResolvedValueOnce(okResponse(buildData({}, { cacheHit: true })));

    const wrapper = mount(ProcurementAdviceCard, {
      props: { items: defaultItems },
    });
    await flushPromises();

    expect(wrapper.get('[data-testid="procurement-advice-baseline-qty"]').text()).toContain('20');
    expect(wrapper.text()).toContain('原始 18 · 已按 MOQ/箱规对齐');
    expect(wrapper.get('[data-testid="procurement-advice-safety-stock"]').text()).toContain('5');
    expect(wrapper.get('[data-testid="procurement-advice-coverage"]').text()).toBe('12.5 天');
    expect(wrapper.get('[data-testid="procurement-advice-shortage"]').text()).toContain('4');

    const status = wrapper.get('[data-testid="procurement-advice-intel-status"]');
    expect(status.attributes('data-status')).toBe('ok');
    expect(status.text()).toContain('海外情报已更新并通过原文溯源校验');
    expect(wrapper.get('[data-testid="procurement-advice-cache-badge"]').text()).toBe('缓存');

    expect(wrapper.get('[data-testid="procurement-advice-intel-item"]').text()).toContain(
      'New wool coat drop'
    );
    expect(wrapper.text()).toContain('主推上新');
    expect(wrapper.text()).toContain('JA');
    expect(wrapper.text()).toContain('品牌日本官网');
    expect(wrapper.text()).toContain('¥42,900');
    expect(wrapper.text()).toContain('10% OFF');
    expect(wrapper.text()).toContain('New color now available');
    expect(wrapper.get('[data-testid="procurement-advice-source-stats"]').text()).toContain(
      '本次核验来源 1 个'
    );

    const sourceLink = wrapper.get('[data-testid="procurement-advice-source-link"]');
    expect(sourceLink.element.tagName).toBe('A');
    expect(sourceLink.attributes('href')).toBe('https://jp.example.com/products/coat');
    expect(sourceLink.attributes('target')).toBe('_blank');
    expect(sourceLink.attributes('rel')).toBe('noopener noreferrer');

    await sourceLink.trigger('click');
    expect(mockOpenInNewTab).toHaveBeenCalledWith('https://jp.example.com/products/coat');
  });

  it('shows no-velocity text when currentCoverageDays is null and expands breakdown details', async () => {
    mockRequestAuth.mockResolvedValueOnce(okResponse(buildData({ currentCoverageDays: null })));

    const wrapper = mount(ProcurementAdviceCard, { props: { items: defaultItems } });
    await flushPromises();

    expect(wrapper.get('[data-testid="procurement-advice-coverage"]').text()).toBe('无动销（—）');

    await wrapper.get('[data-testid="procurement-advice-breakdown-toggle"]').trigger('click');
    const breakdown = wrapper.get('[data-testid="procurement-advice-breakdown"]');
    expect(breakdown.text()).toContain('可用 30 / 在手 40 / 预留 10');
    expect(breakdown.text()).toContain('1.23');
    expect(breakdown.text()).toContain('MOQ 2 · 步长 2 · 箱规 5');
    // 本地化生成的算账说明替代后端中文 formulaNotes 与中文季节 label
    expect(breakdown.text()).not.toContain('动销补货需求与订单净缺口取大者');
    expect(breakdown.text()).not.toContain('冬季保暖季');
    expect(breakdown.text()).toContain('保暖冬季品类');
    const notes = wrapper.get('[data-testid="procurement-advice-formula-notes"]');
    expect(notes.findAll('li')).toHaveLength(5);
    expect(notes.text()).toContain('近30天 60 件与近60天 100 件');
    expect(notes.text()).toContain('MOQ 2');
  });

  it('renders degraded intel status with reason and provenance dropped notice while showing verified items', async () => {
    mockRequestAuth.mockResolvedValueOnce(
      okResponse(
        buildData(
          {},
          {
            intelStatus: 'degraded',
            reasonCode: 'PARTIAL_SOURCE_FETCH_FAILED',
            provenanceDroppedCount: 2,
          }
        )
      )
    );

    const wrapper = mount(ProcurementAdviceCard, { props: { items: defaultItems } });
    await flushPromises();

    const status = wrapper.get('[data-testid="procurement-advice-intel-status"]');
    expect(status.attributes('data-status')).toBe('degraded');
    expect(status.text()).toContain('部分情报源或结论溯源校验降级');
    expect(status.text()).toContain('部分海外关注源抓取失败');
    expect(wrapper.get('[data-testid="procurement-advice-dropped-notice"]').text()).toContain(
      '已拦截 2 条无有效原文溯源的结论'
    );
    expect(wrapper.findAll('[data-testid="procurement-advice-intel-item"]')).toHaveLength(1);
  });

  it('renders unavailable intel status as neutral degradation and still keeps internal baseline', async () => {
    mockRequestAuth.mockResolvedValueOnce(
      okResponse(
        buildData(
          {},
          { intelStatus: 'unavailable', reasonCode: 'AI_NOT_CONFIGURED', items: [], sourceUrls: [] }
        )
      )
    );

    const wrapper = mount(ProcurementAdviceCard, { props: { items: defaultItems } });
    await flushPromises();

    const status = wrapper.get('[data-testid="procurement-advice-intel-status"]');
    expect(status.attributes('data-status')).toBe('unavailable');
    expect(status.text()).toContain('海外情报暂不可用，已静默降级为内部确定性基线');
    expect(status.text()).toContain('AI 服务尚未配置');
    expect(wrapper.get('[data-testid="procurement-advice-baseline"]').exists()).toBe(true);
    expect(wrapper.findAll('[data-testid="procurement-advice-intel-item"]')).toHaveLength(0);
    expect(wrapper.find('[data-testid="procurement-advice-error"]').exists()).toBe(false);
  });

  it('switches items via Select, aborts stale request and ignores out-of-order responses', async () => {
    const pending = [];
    mockRequestAuth.mockImplementation(
      (url, options) =>
        new Promise((resolve, reject) => {
          const entry = { url, options, resolve, reject };
          pending.push(entry);
          options.signal?.addEventListener('abort', () => {
            const abortErr = new Error('aborted');
            abortErr.name = 'AbortError';
            reject(abortErr);
          });
        })
    );

    const items = [
      { productId: 'p1', variantId: 'v1', name: '商品A', sku: 'A-1' },
      { productId: 'p2', variantId: 'v2', name: '商品B', sku: 'B-1' },
    ];
    const wrapper = mount(ProcurementAdviceCard, { props: { items } });
    await wrapper.vm.$nextTick();

    expect(pending).toHaveLength(1);
    expect(wrapper.find('[data-testid="procurement-advice-item-selector"]').exists()).toBe(true);
    const firstUrl = new URL(pending[0].url, 'http://localhost');
    expect(firstUrl.searchParams.get('variantId')).toBe('v1');
    expect(firstUrl.searchParams.get('productId')).toBe('p1');

    wrapper.findComponent(Select).vm.$emit('update:modelValue', '1');
    await wrapper.vm.$nextTick();

    expect(pending).toHaveLength(2);
    const secondUrl = new URL(pending[1].url, 'http://localhost');
    expect(secondUrl.searchParams.get('variantId')).toBe('v2');
    expect(secondUrl.searchParams.get('productId')).toBe('p2');
    expect(pending[0].options.signal.aborted).toBe(true);

    pending[1].resolve(okResponse(buildData({ baselineQty: 88 })));
    await flushPromises();
    expect(wrapper.get('[data-testid="procurement-advice-baseline-qty"]').text()).toContain('88');

    // Stale late resolution (even if not aborted by mock) must not overwrite latest data
    pending[0].resolve(okResponse(buildData({ baselineQty: 11 })));
    await flushPromises();
    expect(wrapper.get('[data-testid="procurement-advice-baseline-qty"]').text()).toContain('88');
  });

  it('toggles collapse state hiding body and selector while keeping header buttons', async () => {
    mockRequestAuth.mockResolvedValue(okResponse(buildData()));

    const wrapper = mount(ProcurementAdviceCard, {
      props: {
        items: [...defaultItems, { productId: 'p2', variantId: 'v2', name: '商品B', sku: 'B-1' }],
      },
    });
    await flushPromises();

    const toggle = wrapper.get('[data-testid="procurement-advice-toggle"]');
    expect(toggle.attributes('aria-expanded')).toBe('true');
    expect(wrapper.find('[data-testid="procurement-advice-body"]').exists()).toBe(true);

    await toggle.trigger('click');
    expect(toggle.attributes('aria-expanded')).toBe('false');
    expect(wrapper.find('[data-testid="procurement-advice-body"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="procurement-advice-item-selector"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="procurement-advice-refresh"]').exists()).toBe(true);
  });

  it('sends refresh=1 and keeps existing advice visible while refreshing', async () => {
    mockRequestAuth
      .mockResolvedValueOnce(okResponse(buildData({ baselineQty: 10 })))
      .mockResolvedValueOnce(
        new Promise((resolve) => {
          setTimeout(() => resolve(okResponse(buildData({ baselineQty: 33 }))), 0);
        })
      );

    const wrapper = mount(ProcurementAdviceCard, { props: { items: defaultItems } });
    await flushPromises();
    expect(wrapper.get('[data-testid="procurement-advice-baseline-qty"]').text()).toContain('10');

    await wrapper.get('[data-testid="procurement-advice-refresh"]').trigger('click');
    const refreshUrl = new URL(mockRequestAuth.mock.calls[1][0], 'http://localhost');
    expect(refreshUrl.searchParams.get('refresh')).toBe('1');
    expect(wrapper.find('[data-testid="procurement-advice-baseline"]').exists()).toBe(true);

    await flushPromises();
    expect(wrapper.get('[data-testid="procurement-advice-baseline-qty"]').text()).toContain('33');
  });

  it('catches request rejection internally and retries via retry button without throwing', async () => {
    mockRequestAuth
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce({ json: async () => okResponse(buildData()) });

    const wrapper = mount(ProcurementAdviceCard, { props: { items: defaultItems } });
    await flushPromises();

    const errorBox = wrapper.get('[data-testid="procurement-advice-error"]');
    expect(errorBox.text()).toContain('network down');

    await wrapper.get('[data-testid="procurement-advice-retry"]').trigger('click');
    await flushPromises();

    expect(mockRequestAuth).toHaveBeenCalledTimes(2);
    expect(wrapper.find('[data-testid="procurement-advice-error"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="procurement-advice-baseline"]').exists()).toBe(true);
  });

  it('does not send request when items are empty or lack identifiers, and shows empty state', async () => {
    const wrapper = mount(ProcurementAdviceCard, { props: { items: [] } });
    await flushPromises();

    expect(mockRequestAuth).not.toHaveBeenCalled();
    expect(wrapper.get('[data-testid="procurement-advice-empty"]').text()).toContain(
      '当前无可分析的商品规格'
    );
  });

  it('aborts in-flight request on unmount and swallows AbortError silently', async () => {
    let capturedSignal = null;
    mockRequestAuth.mockImplementation(
      (_url, options) =>
        new Promise((_resolve, reject) => {
          capturedSignal = options.signal;
          options.signal.addEventListener('abort', () => {
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            reject(err);
          });
        })
    );

    const wrapper = mount(ProcurementAdviceCard, { props: { items: defaultItems } });
    await wrapper.vm.$nextTick();
    expect(capturedSignal).not.toBeNull();
    expect(capturedSignal.aborted).toBe(false);

    wrapper.unmount();
    expect(capturedSignal.aborted).toBe(true);
    await flushPromises();
  });

  it('does not request advice while defaultCollapsed is true until expanded', async () => {
    mockRequestAuth.mockResolvedValue(okResponse(buildData()));
    const wrapper = mount(ProcurementAdviceCard, {
      props: { items: defaultItems, defaultCollapsed: true },
    });
    await flushPromises();

    expect(mockRequestAuth).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="procurement-advice-body"]').exists()).toBe(false);

    await wrapper.get('[data-testid="procurement-advice-toggle"]').trigger('click');
    await flushPromises();

    expect(mockRequestAuth).toHaveBeenCalledTimes(1);
    expect(wrapper.get('[data-testid="procurement-advice-baseline-qty"]').text()).toContain('20');
  });

  it('allows manual refresh while collapsed and falls back unknown season group label', async () => {
    mockRequestAuth.mockResolvedValue(
      okResponse(
        buildData(
          {
            seasonality: {
              month: 4,
              categoryGroup: 'unknown_group',
              label: '未知中文季',
              factor: 1,
            },
            breakdown: {
              formulaNotes: ['后端硬编码中文说明一', '后端硬编码中文说明二'],
              components: { velocityReplenishmentNeed: 18 },
              constraints: { moq: 2, orderStep: 2, packSize: 5 },
            },
          },
          {}
        )
      )
    );
    const wrapper = mount(ProcurementAdviceCard, {
      props: { items: defaultItems, defaultCollapsed: true },
    });
    await flushPromises();
    expect(mockRequestAuth).not.toHaveBeenCalled();

    await wrapper.get('[data-testid="procurement-advice-refresh"]').trigger('click');
    await flushPromises();
    expect(mockRequestAuth).toHaveBeenCalledTimes(1);
    expect(
      new URL(mockRequestAuth.mock.calls[0][0], 'http://localhost').searchParams.get('refresh')
    ).toBe('1');

    await wrapper.get('[data-testid="procurement-advice-toggle"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-testid="procurement-advice-breakdown-toggle"]').trigger('click');

    const breakdown = wrapper.get('[data-testid="procurement-advice-breakdown"]').text();
    expect(breakdown).toContain('四季常青品类');
    expect(breakdown).not.toContain('未知中文季');
    expect(breakdown).not.toContain('后端硬编码中文说明');
  });

  it('clears stale advice when items change while collapsed and reloads new item on expand', async () => {
    mockRequestAuth.mockImplementation(async (url) => {
      const productId = new URL(url, 'http://localhost').searchParams.get('productId');
      return okResponse(buildData({ baselineQty: productId === 'p-b' ? 42 : 11 }));
    });

    const wrapper = mount(ProcurementAdviceCard, {
      props: { items: [{ productId: 'p-a', variantId: 'v-a', name: '商品A' }] },
    });
    await flushPromises();
    expect(wrapper.get('[data-testid="procurement-advice-baseline-qty"]').text()).toContain('11');

    // 折叠后换成商品 B
    await wrapper.get('[data-testid="procurement-advice-toggle"]').trigger('click');
    await wrapper.setProps({ items: [{ productId: 'p-b', variantId: 'v-b', name: '商品B' }] });
    await flushPromises();
    expect(mockRequestAuth).toHaveBeenCalledTimes(1); // 折叠期间不请求

    // 再展开：重新请求商品 B，且不再展示旧 A 的基线
    await wrapper.get('[data-testid="procurement-advice-toggle"]').trigger('click');
    await flushPromises();

    expect(mockRequestAuth).toHaveBeenCalledTimes(2);
    const lastUrl = new URL(mockRequestAuth.mock.calls[1][0], 'http://localhost');
    expect(lastUrl.searchParams.get('productId')).toBe('p-b');
    expect(lastUrl.searchParams.get('variantId')).toBe('v-b');
    expect(wrapper.get('[data-testid="procurement-advice-baseline-qty"]').text()).toContain('42');
    expect(wrapper.get('[data-testid="procurement-advice-baseline-qty"]').text()).not.toContain('11');
  });

  it('resets selectedIndex to 0 when props.items reference changes, but not on selector change', async () => {
    mockRequestAuth.mockResolvedValue(okResponse(buildData()));
    const items = [
      { productId: 'p1', variantId: 'v1', name: 'A' },
      { productId: 'p2', variantId: 'v2', name: 'B' },
    ];
    const wrapper = mount(ProcurementAdviceCard, { props: { items } });
    await flushPromises();

    wrapper.findComponent(Select).vm.$emit('update:modelValue', '1');
    await flushPromises();
    expect(
      new URL(mockRequestAuth.mock.calls.at(-1)[0], 'http://localhost').searchParams.get('productId')
    ).toBe('p2');

    // 切换下拉本身不重置索引：再次触发同引用 setProps 不重置
    await wrapper.setProps({ items });
    expect(
      new URL(mockRequestAuth.mock.calls.at(-1)[0], 'http://localhost').searchParams.get('productId')
    ).toBe('p2');

    // 新数组引用（例如换了一张采购单）→ 重置回索引 0 并请求新第 0 项
    await wrapper.setProps({
      items: [{ productId: 'p9', variantId: 'v9', name: '新单首项' }],
    });
    await flushPromises();
    const lastUrl = new URL(mockRequestAuth.mock.calls.at(-1)[0], 'http://localhost');
    expect(lastUrl.searchParams.get('productId')).toBe('p9');
    expect(wrapper.find('[data-testid="procurement-advice-item-selector"]').exists()).toBe(false);
  });

  it('only renders https source links and blocks unsafe protocols in open handler', async () => {
    mockRequestAuth.mockResolvedValueOnce(
      okResponse(
        buildData(
          {},
          {
            items: [
              {
                title: 'Bad js url',
                summary: 'x',
                signalType: 'other',
                sourceUrl: 'javascript:alert(1)',
                sourceName: '恶意来源',
                language: 'en',
              },
              {
                title: 'Insecure http url',
                summary: 'y',
                signalType: 'other',
                sourceUrl: 'http://insecure.example.com/a',
                sourceName: 'HTTP来源',
                language: 'en',
              },
              {
                title: 'Safe https url',
                summary: 'z',
                signalType: 'other',
                sourceUrl: 'https://safe.example.com/a',
                sourceName: 'HTTPS来源',
                language: 'en',
              },
            ],
          }
        )
      )
    );

    const wrapper = mount(ProcurementAdviceCard, { props: { items: defaultItems } });
    await flushPromises();

    const links = wrapper.findAll('[data-testid="procurement-advice-source-link"]');
    expect(links).toHaveLength(1);
    expect(links[0].attributes('href')).toBe('https://safe.example.com/a');
    expect(wrapper.text()).toContain('恶意来源');
    expect(wrapper.text()).toContain('HTTP来源');

    await links[0].trigger('click');
    expect(mockOpenInNewTab).toHaveBeenCalledTimes(1);
    expect(mockOpenInNewTab).toHaveBeenCalledWith('https://safe.example.com/a');
  });

  it('renders infeasible baseline message and constraintsInfeasible note when baselineQty is null', async () => {
    mockRequestAuth.mockResolvedValueOnce(
      okResponse(
        buildData({
          baselineQty: null,
          rawBaselineQty: 13,
          breakdown: {
            components: { velocityReplenishmentNeed: 13 },
            constraints: { moq: 10, orderStep: 10, packSize: 8, feasible: false },
          },
        })
      )
    );

    const wrapper = mount(ProcurementAdviceCard, { props: { items: defaultItems } });
    await flushPromises();

    const qtyEl = wrapper.get('[data-testid="procurement-advice-baseline-qty"]');
    expect(qtyEl.text()).toContain('无解');
    expect(qtyEl.text()).not.toContain('0');
    expect(qtyEl.classes()).toContain('text-xs');
    expect(qtyEl.classes()).not.toContain('text-lg');
    expect(wrapper.text()).not.toContain('原始 13 · 已按 MOQ/箱规对齐');

    await wrapper.get('[data-testid="procurement-advice-breakdown-toggle"]').trigger('click');
    const notes = wrapper.get('[data-testid="procurement-advice-formula-notes"]').text();
    expect(notes).toContain('数量约束无解');
    expect(notes).toContain('MOQ 10');
    expect(notes).not.toContain('对齐为建议量');
  });

  it('falls back to json.error when message is absent on failed advice response', async () => {
    mockRequestAuth.mockResolvedValueOnce({
      ok: false,
      json: async () => ({ success: false, error: 'ADVICE_QUOTA_EXHAUSTED' }),
    });

    const wrapper = mount(ProcurementAdviceCard, { props: { items: defaultItems } });
    await flushPromises();
    expect(wrapper.get('[data-testid="procurement-advice-error"]').text()).toContain(
      'ADVICE_QUOTA_EXHAUSTED'
    );
  });

  it('degrades gracefully when res.json() throws and prioritizes json.error over json.message on !res.ok', async () => {
    mockRequestAuth
      .mockResolvedValueOnce({
        ok: true,
        json: async () => {
          throw new SyntaxError('Unexpected token < in JSON');
        },
      })
      .mockResolvedValueOnce({
        ok: false,
        json: async () => ({
          success: true,
          data: buildData(),
          error: 'PRIMARY_ERROR_CODE',
          message: 'secondary message',
        }),
      });

    const wrapper = mount(ProcurementAdviceCard, { props: { items: defaultItems } });
    await flushPromises();

    expect(wrapper.get('[data-testid="procurement-advice-error"]').text()).toContain(
      zhPurchaseOrder.advice.loadFailed
    );

    await wrapper.get('[data-testid="procurement-advice-retry"]').trigger('click');
    await flushPromises();

    expect(wrapper.find('[data-testid="procurement-advice-baseline"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="procurement-advice-error"]').text()).toContain(
      'PRIMARY_ERROR_CODE'
    );
  });

  it('does not abort an in-flight refresh=1 request when expanding from collapsed state', async () => {
    let resolveRefresh = null;
    let refreshSignal = null;
    mockRequestAuth.mockImplementation(
      (_url, options) =>
        new Promise((resolve, reject) => {
          refreshSignal = options.signal;
          resolveRefresh = resolve;
          options.signal?.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        })
    );

    const wrapper = mount(ProcurementAdviceCard, {
      props: { items: defaultItems, defaultCollapsed: true },
    });
    await flushPromises();
    expect(mockRequestAuth).not.toHaveBeenCalled();

    // 折叠态点击刷新发起 refresh=1
    await wrapper.get('[data-testid="procurement-advice-refresh"]').trigger('click');
    await wrapper.vm.$nextTick();
    expect(mockRequestAuth).toHaveBeenCalledTimes(1);
    expect(
      new URL(mockRequestAuth.mock.calls[0][0], 'http://localhost').searchParams.get('refresh')
    ).toBe('1');
    expect(refreshSignal.aborted).toBe(false);

    // 请求在途中展开卡片：不能 abort 掉 refresh=1，也不能发起第二个普通查询
    await wrapper.get('[data-testid="procurement-advice-toggle"]').trigger('click');
    await wrapper.vm.$nextTick();
    expect(mockRequestAuth).toHaveBeenCalledTimes(1);
    expect(refreshSignal.aborted).toBe(false);

    // refresh=1 返回后直接展示结果
    resolveRefresh(okResponse(buildData({ baselineQty: 77 })));
    await flushPromises();
    expect(wrapper.get('[data-testid="procurement-advice-baseline-qty"]').text()).toContain('77');
    expect(wrapper.get('[data-testid="procurement-advice-baseline-qty"]').classes()).toContain(
      'text-lg'
    );
    expect(wrapper.get('[data-testid="procurement-advice-baseline-qty"]').classes()).not.toContain(
      'text-xs'
    );
  });

  it('preserves selected item when props.items reference changes but still contains current item key', async () => {
    mockRequestAuth.mockResolvedValue(okResponse(buildData()));
    const wrapper = mount(ProcurementAdviceCard, {
      props: {
        items: [
          { productId: 'p1', variantId: 'v1', name: 'A' },
          { productId: 'p2', variantId: 'v2', name: 'B' },
        ],
      },
    });
    await flushPromises();
    expect(mockRequestAuth).toHaveBeenCalledTimes(1);

    // 选中第二项 p2:v2
    wrapper.findComponent(Select).vm.$emit('update:modelValue', '1');
    await flushPromises();
    expect(mockRequestAuth).toHaveBeenCalledTimes(2);
    expect(
      new URL(mockRequestAuth.mock.calls[1][0], 'http://localhost').searchParams.get('productId')
    ).toBe('p2');

    // 父组件刷新列表产生新数组引用，且 p2:v2 移到下标 2：仍保留选中 p2:v2 且不重复发请求
    await wrapper.setProps({
      items: [
        { productId: 'p0', variantId: 'v0', name: '新增前置项' },
        { productId: 'p1', variantId: 'v1', name: 'A' },
        { productId: 'p2', variantId: 'v2', name: 'B（更新名称）' },
      ],
    });
    await flushPromises();
    expect(mockRequestAuth).toHaveBeenCalledTimes(2);
    expect(wrapper.findComponent(Select).props('modelValue')).toBe('2');

    // 新数组不再包含 p2:v2 → 回退到 0 并加载新第 0 项
    await wrapper.setProps({
      items: [{ productId: 'p9', variantId: 'v9', name: '全新商品' }],
    });
    await flushPromises();
    expect(mockRequestAuth).toHaveBeenCalledTimes(3);
    expect(
      new URL(mockRequestAuth.mock.calls[2][0], 'http://localhost').searchParams.get('productId')
    ).toBe('p9');
  });
});
