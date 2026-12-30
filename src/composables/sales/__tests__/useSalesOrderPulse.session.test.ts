/**
 * Phase2 复审回归 H2：useSalesOrderPulse 会话清理与跨账号缓存隔离测试
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useSalesOrderPulse, resetSalesOrderPulseState } from '../useSalesOrderPulse';
import { runSessionCleanup } from '@/utils/session-cleanup';

const mocks = vi.hoisted(() => ({
  stats: vi.fn(),
}));

vi.mock('@/composables/sales/useSalesOrderApi', () => ({
  useSalesOrderApi: () => ({ stats: mocks.stats }),
}));

const accountAPayload = {
  totalOrders: 30,
  monthOrders: 8,
  completedOrders: 20,
  pendingOrders: 4,
  statusBreakdown: { pending: 4, inProgress: 2, arrived: 3, completed: 20, rejected: 1 },
  latestActionableOrder: {
    id: 'order-of-alice',
    orderNo: 'ORD-ALICE-SECRET',
    status: 'arrived',
    summaryName: 'Alice 的客户大衣',
    updatedAt: 1000,
  },
};

const accountBPayload = {
  totalOrders: 2,
  monthOrders: 1,
  completedOrders: 1,
  pendingOrders: 1,
  statusBreakdown: { pending: 1, inProgress: 0, arrived: 1, completed: 1, rejected: 0 },
  latestActionableOrder: {
    id: 'order-of-bob',
    orderNo: 'ORD-BOB-001',
    status: 'arrived',
    summaryName: 'Bob 的西装',
    updatedAt: 2000,
  },
};

describe('useSalesOrderPulse 跨账号会话清理（H2）', () => {
  beforeEach(() => {
    resetSalesOrderPulseState();
    vi.clearAllMocks();
  });

  it('登出 / runSessionCleanup 清空模块级单例缓存，换号登录立即拉取新账号数据而非复用 15s TTL 旧缓存', async () => {
    mocks.stats.mockResolvedValueOnce({ ok: true, data: accountAPayload });
    const first = useSalesOrderPulse();
    await first.refresh();
    expect(first.pulseData.value?.latestActionableOrder?.orderNo).toBe('ORD-ALICE-SECRET');

    // 同账号 15s TTL 内再次读取命中缓存（不发新请求）
    await first.refresh();
    expect(mocks.stats).toHaveBeenCalledTimes(1);

    // 触发全局登出/401 会话清理
    runSessionCleanup();
    expect(first.pulseData.value).toBeNull();

    // 同浏览器换账号 B 登录（不强制刷新参数，仅靠缓存已被清理保证绝不串显 A）
    mocks.stats.mockResolvedValueOnce({ ok: true, data: accountBPayload });
    const second = useSalesOrderPulse();
    const result = await second.refresh();
    expect(result.cached).toBe(false);
    expect(mocks.stats).toHaveBeenCalledTimes(2);
    expect(second.pulseData.value?.latestActionableOrder?.orderNo).toBe('ORD-BOB-001');
    expect(JSON.stringify(second.pulseData.value)).not.toContain('ALICE');
  });

  it('在途慢请求在登出/重置后才返回时，绝不覆盖新会话已拉取的数据', async () => {
    let resolveAlice!: (value: unknown) => void;
    const slowAlicePromise = new Promise((resolve) => {
      resolveAlice = resolve;
    });
    mocks.stats.mockImplementationOnce(() => slowAlicePromise);

    const store = useSalesOrderPulse();
    const aliceRefresh = store.refresh();
    expect(store.pulseLoading.value).toBe(true);

    // Alice 请求尚未返回时登出清理
    runSessionCleanup();
    expect(store.pulseLoading.value).toBe(false);
    expect(store.pulseData.value).toBeNull();

    // 账号 B 立即发起新请求并成功落盘
    mocks.stats.mockResolvedValueOnce({ ok: true, data: accountBPayload });
    await store.refresh();
    expect(store.pulseData.value?.latestActionableOrder?.orderNo).toBe('ORD-BOB-001');

    // Alice 的旧慢请求此时才姗姗来迟
    resolveAlice({ ok: true, data: accountAPayload });
    const staleResult = await aliceRefresh;
    expect(staleResult.stale).toBe(true);
    expect(store.pulseData.value?.latestActionableOrder?.orderNo).toBe('ORD-BOB-001');
    expect(JSON.stringify(store.pulseData.value)).not.toContain('ALICE');
  });
});
