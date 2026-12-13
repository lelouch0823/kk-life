import { describe, it, expect, vi, beforeEach } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { useStoreInventory } from '@/composables/useStoreInventory';
import StoreInventoryModal from '../StoreInventoryModal.vue';
import StoreTransfersModal from '../StoreTransfersModal.vue';

const mocks = vi.hoisted(() => ({
  authFetchJson: vi.fn(),
  addToast: vi.fn(),
  publishDomainRefresh: vi.fn(),
}));

vi.mock('@/composables/useAuth', () => ({
  useAuth: () => ({
    authFetchJson: mocks.authFetchJson,
    currentUser: { value: { capabilities: { isGlobalAdmin: true }, managedStores: [] } },
  }),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ addToast: mocks.addToast }),
}));

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    t: (_k, fallback, params) => {
      let text = typeof fallback === 'string' ? fallback : _k;
      const p = typeof fallback === 'object' ? fallback : params;
      if (p && typeof p === 'object') {
        Object.entries(p).forEach(([k, v]) => {
          text = text.replace(`{${k}}`, String(v));
        });
      }
      return text;
    },
  }),
}));

vi.mock('@/composables/useAppRefreshBus', () => ({
  useAppRefreshBus: () => ({ publishDomainRefresh: mocks.publishDomainRefresh }),
}));

describe('Store inventory & transfers refactor tests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('useStoreInventory attaches Idempotency-Key, reuses on network retry, rotates on 4xx, and publishes inventory refresh', async () => {
    const storeInv = useStoreInventory();

    // 1. 网络瞬断重试应复用同一 Idempotency-Key
    mocks.authFetchJson.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await storeInv.adjustStoreInventory('store-1', { variantId: 'v-1', mode: 'delta', quantity: 2 });
    const firstKey = mocks.authFetchJson.mock.calls[0][1].headers['Idempotency-Key'];
    expect(firstKey).toBeTruthy();

    mocks.authFetchJson.mockResolvedValueOnce({
      success: true,
      data: { storeId: 'store-1', variantId: 'v-1', onHand: 12 },
    });
    const ok = await storeInv.adjustStoreInventory('store-1', {
      variantId: 'v-1',
      mode: 'delta',
      quantity: 2,
    });
    expect(ok).toEqual({ storeId: 'store-1', variantId: 'v-1', onHand: 12 });
    expect(mocks.authFetchJson.mock.calls[1][1].headers['Idempotency-Key']).toBe(firstKey);
    expect(mocks.publishDomainRefresh).toHaveBeenCalledWith('inventory');

    // 2. 4xx 确定拒单后轮换新 key
    const err400 = new Error('库存不足');
    err400.status = 400;
    mocks.authFetchJson.mockRejectedValueOnce(err400);
    await storeInv.adjustStoreInventory('store-1', { variantId: 'v-1', mode: 'delta', quantity: -99 });
    const rejectedKey = mocks.authFetchJson.mock.calls[2][1].headers['Idempotency-Key'];

    mocks.authFetchJson.mockResolvedValueOnce({
      success: true,
      data: { storeId: 'store-1', variantId: 'v-1', onHand: 0 },
    });
    await storeInv.adjustStoreInventory('store-1', { variantId: 'v-1', mode: 'delta', quantity: -99 });
    const rotatedKey = mocks.authFetchJson.mock.calls[3][1].headers['Idempotency-Key'];
    expect(rotatedKey).not.toBe(rejectedKey);
  });

  it('StoreInventoryModal rejects empty quantity string in set mode instead of zeroing stock', async () => {
    mocks.authFetchJson.mockResolvedValueOnce({
      success: true,
      data: [
        {
          storeId: 'store-1',
          variantId: 'v-1',
          productId: 'p-1',
          productName: '白瓷盘',
          sku: 'PLATE-01',
          onHand: 15,
        },
      ],
      pagination: { page: 1, limit: 50, total: 1, totalPages: 1 },
    });

    const wrapper = mount(StoreInventoryModal, {
      props: {
        modelValue: false,
        store: { id: 'store-1', name: '杭州店' },
        canManageInventory: true,
      },
      global: {
        stubs: { Teleport: true, AppIcon: { template: '<i />' } },
      },
    });

    await wrapper.setProps({ modelValue: true });
    await flushPromises();

    // 点击行尾「盘点」预填该商品，再清空数量输入框并尝试提交
    const countBtn = wrapper.findAll('button').find((b) => b.text().trim() === '盘点');
    expect(countBtn).toBeTruthy();
    await countBtn.trigger('click');
    await flushPromises();

    const qtyInput = wrapper.find('input[type="number"]');
    await qtyInput.setValue('');
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();

    // 绝不能发 POST 将 15 件库存误清零为 0
    const postCalls = mocks.authFetchJson.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(postCalls).toHaveLength(0);
    expect(wrapper.text()).toContain('请输入有效整数数量');
  });

  it('StoreTransfersModal requires ConfirmDialog confirmation before cancelling an in_transit transfer', async () => {
    mocks.authFetchJson
      .mockResolvedValueOnce({
        success: true,
        data: [
          {
            id: 'tr-1',
            transferNo: 'TR-20260101-01',
            fromStoreId: 's-a',
            fromStoreName: '杭州店',
            toStoreId: 's-b',
            toStoreName: '上海店',
            variantId: 'v-1',
            productName: '白瓷盘',
            quantity: 5,
            status: 'in_transit',
          },
        ],
        pagination: { page: 1, limit: 50, total: 1, totalPages: 1 },
      })
      .mockResolvedValueOnce({ success: true, data: [] });

    const wrapper = mount(StoreTransfersModal, {
      props: {
        modelValue: false,
        stores: [],
        canOperateTransfers: true,
      },
      global: {
        stubs: { Teleport: true, AppIcon: { template: '<i />' } },
      },
    });

    await wrapper.setProps({ modelValue: true });
    await flushPromises();

    // 点击「取消并回滚」：先弹 ConfirmDialog，不立即发取消请求
    const cancelBtn = wrapper.findAll('button').find((b) => b.text().includes('取消并回滚'));
    expect(cancelBtn).toBeTruthy();
    await cancelBtn.trigger('click');
    await flushPromises();

    expect(
      mocks.authFetchJson.mock.calls.filter(([url]) => String(url).includes('/cancel'))
    ).toHaveLength(0);

    const confirmDlg = wrapper.findComponent({ name: 'ConfirmDialog' });
    expect(confirmDlg.props('modelValue')).toBe(true);
    expect(confirmDlg.props('message')).toContain('TR-20260101-01');

    mocks.authFetchJson
      .mockResolvedValueOnce({ success: true, data: { id: 'tr-1', status: 'cancelled' } })
      .mockResolvedValueOnce({ success: true, data: [], pagination: { page: 1, limit: 50, total: 0, totalPages: 1 } });

    await confirmDlg.vm.$emit('confirm');
    await flushPromises();

    const cancelCall = mocks.authFetchJson.mock.calls.find(([url]) => String(url).includes('/cancel'));
    expect(cancelCall).toBeTruthy();
    expect(cancelCall[1].headers['Idempotency-Key']).toBeTruthy();
    expect(mocks.publishDomainRefresh).toHaveBeenCalledWith('inventory');
  });
});
