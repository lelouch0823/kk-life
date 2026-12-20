import { describe, it, expect, vi, beforeEach } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import StocktakeManager from '../StocktakeManager.vue';

const mocks = vi.hoisted(() => ({
  authFetchJson: vi.fn(),
  addToast: vi.fn(),
  publishDomainRefresh: vi.fn(),
}));

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    t: (key, fallback) => (typeof fallback === 'string' ? fallback : key),
  }),
}));

vi.mock('@/composables/useAuth', () => ({
  useAuth: () => ({ authFetchJson: mocks.authFetchJson }),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ addToast: mocks.addToast }),
}));

vi.mock('@/composables/useAppRefreshBus', () => ({
  useAppRefreshBus: () => ({
    publishDomainRefresh: mocks.publishDomainRefresh,
    subscribeModule: vi.fn(() => () => {}),
    getTopicVersion: vi.fn(() => 0),
  }),
}));

describe('StocktakeManager P0/P1 refactor tests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const mountStocktake = () =>
    mount(StocktakeManager, {
      global: {
        stubs: {
          Teleport: true,
          RouterLink: true,
          AppIcon: { template: '<i />' },
          DashboardShell: {
            template:
              '<section><slot name="actions" /><slot name="summary" /><slot name="main" /></section>',
          },
          MetricTile: { props: ['label', 'value'], template: '<div>{{ label }}:{{ value }}</div>' },
          StatGroup: { template: '<div><slot /></div>' },
        },
      },
    });

  it('reads pagination.total, parses JSON string optionsValues, and applies surplus=success / shortage=danger colors', async () => {
    mocks.authFetchJson
      .mockResolvedValueOnce({
        data: [
          {
            id: 'st-001',
            status: 'counting',
            itemCount: 2,
            countedItems: 2,
            diffItems: 2,
            createdAt: 1700000000000,
          },
        ],
        pagination: { page: 1, limit: 20, total: 45, totalPages: 3 },
      })
      .mockResolvedValueOnce({
        data: {
          id: 'st-001',
          status: 'counting',
          items: [
            {
              id: 'item-surplus',
              productName: '卫衣',
              sku: 'SKU-SURPLUS',
              optionsValues: '{"颜色":"黑色","尺码":"XL"}',
              systemQty: 10,
              actualQty: 13,
              difference: 3,
            },
            {
              id: 'item-shortage',
              productName: '牛仔裤',
              sku: 'SKU-SHORTAGE',
              optionsValues: '{"颜色":"蓝色","尺码":"M"}',
              systemQty: 10,
              actualQty: 7,
              difference: -3,
            },
          ],
        },
      });

    const wrapper = mountStocktake();
    await flushPromises();

    // 分页总数从 resp.pagination.total 正确读取（45 条 => 3 页）并接入统一 Pagination 原语
    const paginationCmp = wrapper.findComponent({ name: 'Pagination' });
    expect(paginationCmp.exists()).toBe(true);
    expect(paginationCmp.props('currentPage')).toBe(1);
    expect(paginationCmp.props('totalPages')).toBe(3);

    // 打开盘点详情
    await wrapper.vm.openDetail('st-001');
    await flushPromises();

    // SQLite JSON 字符串规格值正确解析
    expect(wrapper.text()).toContain('黑色 / XL');
    expect(wrapper.text()).toContain('蓝色 / M');

    // 盘盈(+3) 为绿色 text-success，盘亏(-3) 为红色 text-danger
    const surplusEl = wrapper.findAll('span').find((s) => s.text().trim() === '+3');
    const shortageEl = wrapper.findAll('span').find((s) => s.text().trim() === '-3');
    expect(surplusEl.classes()).toContain('text-success');
    expect(shortageEl.classes()).toContain('text-danger');
  });

  it('auto-chunks >500 stocktake items into <=500 batches on save', async () => {
    const manyItems = Array.from({ length: 520 }, (_, i) => ({
      id: `item-${i + 1}`,
      productName: `商品 ${i + 1}`,
      sku: `SKU-${i + 1}`,
      systemQty: 5,
      actualQty: 6,
      difference: 1,
    }));

    mocks.authFetchJson
      .mockResolvedValueOnce({ data: [], pagination: { total: 0 } })
      .mockResolvedValueOnce({
        data: { id: 'st-big', status: 'counting', items: manyItems },
      })
      .mockResolvedValueOnce({ success: true })
      .mockResolvedValueOnce({ success: true })
      .mockResolvedValueOnce({
        data: { id: 'st-big', status: 'counting', items: manyItems },
      });

    const wrapper = mountStocktake();
    await flushPromises();

    await wrapper.vm.openDetail('st-big');
    await flushPromises();

    wrapper.vm.startEditing();
    await wrapper.vm.handleSaveItems();
    await flushPromises();

    const itemPostCalls = mocks.authFetchJson.mock.calls.filter(
      ([url, init]) => String(url).includes('/items') && init?.method === 'POST'
    );
    expect(itemPostCalls).toHaveLength(2);
    expect(JSON.parse(itemPostCalls[0][1].body).items).toHaveLength(500);
    expect(JSON.parse(itemPostCalls[1][1].body).items).toHaveLength(20);
    expect(itemPostCalls[0][1].headers['Idempotency-Key']).not.toBe(
      itemPostCalls[1][1].headers['Idempotency-Key']
    );
  });

  it('renders PermissionDeniedState on 403 error', async () => {
    const forbiddenErr = new Error('权限不足');
    forbiddenErr.status = 403;
    mocks.authFetchJson.mockRejectedValueOnce(forbiddenErr);

    const wrapper = mountStocktake();
    await flushPromises();

    expect(wrapper.findComponent({ name: 'PermissionDeniedState' }).exists()).toBe(true);
  });

  it('publishes inventory domain refresh after confirmAdjust succeeds', async () => {
    mocks.authFetchJson
      .mockResolvedValueOnce({ data: [], pagination: { total: 0 } })
      .mockResolvedValueOnce({
        data: {
          id: 'st-adj',
          status: 'counting',
          items: [{ id: 'i1', productName: '帽', sku: 'H1', systemQty: 5, actualQty: 8, difference: 3 }],
        },
      })
      .mockResolvedValueOnce({ success: true })
      .mockResolvedValueOnce({
        data: {
          id: 'st-adj',
          status: 'adjusted',
          items: [{ id: 'i1', productName: '帽', sku: 'H1', systemQty: 5, actualQty: 8, difference: 3 }],
        },
      })
      .mockResolvedValueOnce({ data: [], pagination: { total: 0 } });

    const wrapper = mountStocktake();
    await flushPromises();
    await wrapper.vm.openDetail('st-adj');
    await flushPromises();

    await wrapper.vm.confirmAdjust();
    await flushPromises();

    expect(mocks.publishDomainRefresh).toHaveBeenCalledWith('inventory');
  });

  it('allows submitting inventory adjustment when diffCount is 0 and displays zero-diff confirmation message (B-P2-3)', async () => {
    mocks.authFetchJson
      .mockResolvedValueOnce({ data: [], pagination: { total: 0 } })
      .mockResolvedValueOnce({
        data: {
          id: 'st-zero-diff',
          status: 'counting',
          items: [
            {
              id: 'i-same',
              productName: '基础 T 恤',
              sku: 'TEE-01',
              systemQty: 10,
              actualQty: 10,
              difference: 0,
            },
          ],
        },
      })
      .mockResolvedValueOnce({ success: true })
      .mockResolvedValueOnce({
        data: {
          id: 'st-zero-diff',
          status: 'adjusted',
          items: [
            {
              id: 'i-same',
              productName: '基础 T 恤',
              sku: 'TEE-01',
              systemQty: 10,
              actualQty: 10,
              difference: 0,
            },
          ],
        },
      })
      .mockResolvedValueOnce({ data: [], pagination: { total: 0 } });

    const wrapper = mountStocktake();
    await flushPromises();
    await wrapper.vm.openDetail('st-zero-diff');
    await flushPromises();

    expect(wrapper.vm.diffCount).toBe(0);

    // 取消 diffCount === 0 硬拦截，直接打开确认弹窗
    wrapper.vm.handleAdjust();
    expect(wrapper.vm.showAdjustConfirm).toBe(true);
    expect(mocks.addToast).not.toHaveBeenCalled();
    expect(wrapper.vm.adjustConfirmMessage).toContain('当前快照无差异');

    // 确认提交后触发后端 /adjust 并刷新库存领域
    await wrapper.vm.confirmAdjust();
    await flushPromises();

    const adjustCall = mocks.authFetchJson.mock.calls.find(
      ([url, init]) => String(url).includes('/st-zero-diff/adjust') && init?.method === 'POST'
    );
    expect(adjustCall).toBeTruthy();
    expect(mocks.publishDomainRefresh).toHaveBeenCalledWith('inventory');
  });

  it('uses partial zero-diff confirmation message when diffCount is 0 with uncounted items (B-P2-3)', async () => {
    mocks.authFetchJson
      .mockResolvedValueOnce({ data: [], pagination: { total: 0 } })
      .mockResolvedValueOnce({
        data: {
          id: 'st-zero-partial',
          status: 'counting',
          items: [
            {
              id: 'i-counted',
              productName: '外套',
              sku: 'COAT-01',
              systemQty: 5,
              actualQty: 5,
              difference: 0,
            },
            {
              id: 'i-uncounted',
              productName: '围巾',
              sku: 'SCARF-01',
              systemQty: 8,
              actualQty: null,
              difference: null,
            },
          ],
        },
      });

    const wrapper = mountStocktake();
    await flushPromises();
    await wrapper.vm.openDetail('st-zero-partial');
    await flushPromises();

    wrapper.vm.handleAdjust();
    expect(wrapper.vm.showAdjustConfirm).toBe(true);
    expect(wrapper.vm.adjustConfirmMessage).toBe('stocktake.confirm.adjustNoDiffPartialMessage');
  });
});
