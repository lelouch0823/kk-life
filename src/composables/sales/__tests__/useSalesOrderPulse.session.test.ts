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

  it('stats 业务失败与网络抛错（含空 message 异常）时正确回填 error 且不残留 loading', async () => {
    const store = useSalesOrderPulse();

    mocks.stats.mockResolvedValueOnce({ ok: false, error: 'upstream_busy' });
    const bizFail = await store.refresh({ force: true });
    expect(bizFail).toEqual({ ok: false, error: 'upstream_busy' });
    expect(store.pulseError.value).toBe('upstream_busy');
    expect(store.pulseLoading.value).toBe(false);

    mocks.stats.mockResolvedValueOnce({});
    const fallbackFail = await store.refresh({ force: true });
    expect(fallbackFail).toEqual({ ok: false, error: 'load_failed' });
    expect(store.pulseError.value).toBe('load_failed');
    expect(store.pulseLoading.value).toBe(false);

    mocks.stats.mockRejectedValueOnce(new Error('socket hang up'));
    const netFail = await store.refresh({ force: true });
    expect(netFail).toEqual({ ok: false, error: 'socket hang up' });
    expect(store.pulseError.value).toBe('socket hang up');
    expect(store.pulseLoading.value).toBe(false);

    mocks.stats.mockRejectedValueOnce(new Error(''));
    const noMsgFail = await store.refresh({ force: true });
    expect(noMsgFail).toEqual({ ok: false, error: 'network_error' });
    expect(store.pulseError.value).toBe('network_error');
    expect(store.pulseLoading.value).toBe(false);
  });

  it('在途请求在跨会话重置后 reject 时走 stale_session 分支，不污染新会话且不抢清新请求 loading', async () => {
    let rejectOld!: (reason?: unknown) => void;
    const slowRejectPromise = new Promise((_, reject) => {
      rejectOld = reject;
    });
    mocks.stats.mockImplementationOnce(() => slowRejectPromise);

    const store = useSalesOrderPulse();
    const oldRefresh = store.refresh({ force: true });
    expect(store.pulseLoading.value).toBe(true);

    // 登出清理后旧请求仍在途，新会话紧接着发起新请求
    runSessionCleanup();
    let resolveCurrent!: (value: unknown) => void;
    mocks.stats.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCurrent = resolve;
        })
    );
    const currentRefresh = store.refresh({ force: true });
    expect(store.pulseLoading.value).toBe(true);

    // 旧请求以异常 reject：命中 catch 的 epoch 失配分支，绝不写 pulseError、不抢清新请求 loading
    rejectOld(new Error('aborted by logout'));
    const oldResult = await oldRefresh;
    expect(oldResult).toEqual({ ok: false, stale: true, error: 'stale_session' });
    expect(store.pulseError.value).toBe('');
    expect(store.pulseLoading.value).toBe(true);

    // 新会话请求随后正常完成：正常写入并重置 loading
    resolveCurrent({ ok: true, data: accountBPayload });
    const currentResult = await currentRefresh;
    expect(currentResult.ok).toBe(true);
    expect(store.pulseLoading.value).toBe(false);
    expect(store.pulseData.value?.latestActionableOrder?.orderNo).toBe('ORD-BOB-001');
  });

  it('invalidate 使 15s TTL 内缓存立即失效，下次 refresh 重新拉取新数据', async () => {
    mocks.stats.mockResolvedValueOnce({ ok: true, data: accountAPayload });
    const store = useSalesOrderPulse();
    await store.refresh();
    expect(mocks.stats).toHaveBeenCalledTimes(1);

    await store.refresh();
    expect(mocks.stats).toHaveBeenCalledTimes(1);

    store.invalidate();
    mocks.stats.mockResolvedValueOnce({ ok: true, data: accountBPayload });
    const result = await store.refresh();
    expect(mocks.stats).toHaveBeenCalledTimes(2);
    expect(result.cached).toBe(false);
    expect(store.pulseData.value?.latestActionableOrder?.orderNo).toBe('ORD-BOB-001');
  });

  it('并发 refresh 共享同一 in-flight 请求（single-flight），底层 stats 只调用一次', async () => {
    let resolveStats!: (value: unknown) => void;
    mocks.stats.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStats = resolve;
        })
    );

    const store = useSalesOrderPulse();
    const first = store.refresh({ force: true });
    const second = store.refresh({ force: true });
    expect(mocks.stats).toHaveBeenCalledTimes(1);

    resolveStats({ ok: true, data: accountAPayload });
    const [r1, r2] = await Promise.all([first, second]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(r2.data?.latestActionableOrder?.orderNo).toBe('ORD-ALICE-SECRET');
    expect(mocks.stats).toHaveBeenCalledTimes(1);
  });
});
