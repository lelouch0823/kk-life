import { ref } from 'vue';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { usePayments, normalizePaymentSummary } from '../usePayments';

const mocks = vi.hoisted(() => ({
  authFetch: vi.fn(),
  addToast: vi.fn(),
  publishDomainRefresh: vi.fn(),
}));

vi.mock('@/composables/useAuth', () => ({
  useAuth: () => ({ authFetch: mocks.authFetch }),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ addToast: mocks.addToast }),
}));

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

vi.mock('@/composables/useAppRefreshBus', () => ({
  useAppRefreshBus: () => ({
    publishDomainRefresh: mocks.publishDomainRefresh,
  }),
}));

describe('usePayments', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('normalizes summary safely when paid/refunded are missing', () => {
    const normalized = normalizePaymentSummary(
      { orderAmount: 500, totalPaid: 180, outstanding: 320 },
      [
        { amount: 200 },
        { amount: -20, type: 'refund' },
      ]
    );

    expect(normalized).toEqual({
      orderAmount: 500,
      totalPaid: 180,
      paid: 200,
      refunded: 20,
      outstanding: 320,
    });
  });

  it('resets state on orderId change and discards stale in-flight loadPayments responses', async () => {
    let resolveFirst!: (val: unknown) => void;
    let resolveSecond!: (val: unknown) => void;
    mocks.authFetch
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          })
      );

    const orderId = ref<string | null>('order-1');
    const state = usePayments(orderId);

    const p1 = state.loadPayments();
    orderId.value = 'order-2';
    // 切换订单后立即清空旧状态
    await Promise.resolve();
    expect(state.payments.value).toEqual([]);
    expect(state.summary.value.orderAmount).toBe(0);

    const p2 = state.loadPayments();
    resolveSecond({
      json: async () => ({
        success: true,
        data: {
          payments: [{ id: 'pay-2', orderId: 'order-2', amount: 88, method: 'cash', referenceNo: null, notes: null, receivedAt: 1, createdBy: null }],
          summary: { orderAmount: 200, totalPaid: 88, paid: 88, refunded: 0, outstanding: 112 },
        },
      }),
    });
    await p2;

    resolveFirst({
      json: async () => ({
        success: true,
        data: {
          payments: [{ id: 'pay-1', orderId: 'order-1', amount: 500, method: 'cash', referenceNo: null, notes: null, receivedAt: 1, createdBy: null }],
          summary: { orderAmount: 500, totalPaid: 500, paid: 500, refunded: 0, outstanding: 0 },
        },
      }),
    });
    await p1;

    expect(state.payments.value).toHaveLength(1);
    expect(state.payments.value[0].id).toBe('pay-2');
    expect(state.summary.value.orderAmount).toBe(200);
  });

  it('guards re-entry, rotates idempotency key on definite 4xx, preserves key on network/5xx, and publishes refresh on success', async () => {
    const orderId = ref<string | null>('order-1');
    const state = usePayments(orderId);

    // 1. 并发防重入锁
    let resolveInflight!: (val: unknown) => void;
    mocks.authFetch
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveInflight = resolve;
          })
      )
      .mockResolvedValueOnce({
        json: async () => ({
          success: true,
          data: { payments: [], summary: { orderAmount: 100, totalPaid: 50, paid: 50, refunded: 0, outstanding: 50 } },
        }),
      });

    const firstCall = state.addPayment({ amount: 50, method: 'cash' });
    const dupCall = await state.addPayment({ amount: 50, method: 'cash' });
    expect(dupCall).toBe(false);
    expect(mocks.authFetch).toHaveBeenCalledTimes(1);

    resolveInflight({ json: async () => ({ success: true, data: { id: 'p-new' } }) });
    await expect(firstCall).resolves.toBe(true);
    expect(mocks.publishDomainRefresh).toHaveBeenCalledWith(
      'orders',
      expect.objectContaining({ action: 'payment_create', orderId: 'order-1' })
    );

    vi.clearAllMocks();

    // 2. 网络/5xx 未知态重试：复用同一 Idempotency-Key
    const err502 = Object.assign(new Error('bad gateway'), { status: 502 });
    mocks.authFetch
      .mockRejectedValueOnce(err502)
      .mockRejectedValueOnce(Object.assign(new Error('exceeds remaining'), { status: 400 }))
      .mockResolvedValueOnce({ json: async () => ({ success: true, data: { id: 'p-2' } }) })
      .mockResolvedValueOnce({
        json: async () => ({
          success: true,
          data: { payments: [], summary: { orderAmount: 100, totalPaid: 80, paid: 80, refunded: 0, outstanding: 20 } },
        }),
      });

    await state.addPayment({ amount: 30, method: 'bank' });
    const keyAfter502 = mocks.authFetch.mock.calls[0][1].headers['Idempotency-Key'];

    await state.addPayment({ amount: 30, method: 'bank' });
    const keyOnRetryAfter502 = mocks.authFetch.mock.calls[1][1].headers['Idempotency-Key'];
    expect(keyOnRetryAfter502).toBe(keyAfter502);

    // 3. 上一次为 400 确定拒单，下一次同参提交必须轮换新幂等键
    await state.addPayment({ amount: 30, method: 'bank' });
    const keyAfter400 = mocks.authFetch.mock.calls[2][1].headers['Idempotency-Key'];
    expect(keyAfter400).not.toBe(keyAfter502);
  });
});
