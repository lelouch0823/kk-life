import { ref } from 'vue';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createIdempotencyKeyTracker } from '../idempotency';

const mockRequest = vi.fn();
const mockAuthFetch = vi.fn();
const mockAddToast = vi.fn();

vi.mock('@/utils/http-core', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    request: (...args) => mockRequest(...args),
  };
});

vi.mock('@/composables/useAuth', () => ({
  useAuth: () => ({
    authFetch: (...args) => mockAuthFetch(...args),
  }),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({
    addToast: (...args) => mockAddToast(...args),
  }),
}));

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    t: (key, fallback) => fallback || key,
  }),
}));

vi.mock('@/composables/useRecentViews', () => ({
  useRecentViews: () => ({
    addView: vi.fn(),
  }),
}));

import { useRequestAdapters } from '@/composables/useRequestAdapters';
import { usePayments } from '@/composables/usePayments';
import { useOrderModals } from '@/composables/order/useOrderModals';

describe('operation-session idempotency reuse (H-08)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reuses the same key across identical failed retries and rotates on payload change or reset', () => {
    let seq = 0;
    const tracker = createIdempotencyKeyTracker(() => `idem-test-${++seq}`);

    const first = tracker.resolve({ orderId: 'o-1', amount: 100 });
    const retrySame = tracker.resolve({ amount: 100, orderId: 'o-1' });
    expect(first).toBe('idem-test-1');
    expect(retrySame).toBe('idem-test-1');

    const changedPayload = tracker.resolve({ orderId: 'o-1', amount: 200 });
    expect(changedPayload).toBe('idem-test-2');

    tracker.reset();
    const afterSuccess = tracker.resolve({ orderId: 'o-1', amount: 200 });
    expect(afterSuccess).toBe('idem-test-3');
  });

  it('keeps the exact same Idempotency-Key when requestSales transparently refreshes after 401', async () => {
    const unauthorized = Object.assign(new Error('Unauthorized'), { status: 401 });
    mockRequest
      .mockRejectedValueOnce(unauthorized)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: { id: 'ord-1' } }),
      });

    const { requestSales } = useRequestAdapters();
    await requestSales('/api/sales/orders', {
      method: 'POST',
      body: JSON.stringify({ name: 'Mug' }),
    });

    expect(mockRequest).toHaveBeenCalledTimes(3);
    const firstHeaders = new Headers(mockRequest.mock.calls[0][1].headers);
    const replayedHeaders = new Headers(mockRequest.mock.calls[2][1].headers);
    expect(firstHeaders.get('Idempotency-Key')).toMatch(/^idem-/);
    expect(replayedHeaders.get('Idempotency-Key')).toBe(firstHeaders.get('Idempotency-Key'));
  });

  it('reuses Idempotency-Key across failed addPayment retries and rotates after success', async () => {
    mockAuthFetch
      .mockRejectedValueOnce(new Error('network timeout'))
      .mockResolvedValueOnce({
        json: async () => ({ success: true }),
      })
      .mockResolvedValueOnce({
        json: async () => ({
          success: true,
          data: { payments: [], summary: { orderAmount: 100, totalPaid: 100, paid: 100, refunded: 0, outstanding: 0 } },
        }),
      })
      .mockResolvedValueOnce({
        json: async () => ({ success: true }),
      })
      .mockResolvedValueOnce({
        json: async () => ({
          success: true,
          data: { payments: [], summary: { orderAmount: 200, totalPaid: 200, paid: 200, refunded: 0, outstanding: 0 } },
        }),
      });

    const orderId = ref('ord-1');
    const { addPayment } = usePayments(orderId);

    await expect(addPayment({ amount: 100, method: 'cash' })).resolves.toBe(false);
    await expect(addPayment({ amount: 100, method: 'cash' })).resolves.toBe(true);
    await expect(addPayment({ amount: 100, method: 'cash' })).resolves.toBe(true);

    const keyAttempt1 = mockAuthFetch.mock.calls[0][1].headers['Idempotency-Key'];
    const keyAttempt2 = mockAuthFetch.mock.calls[1][1].headers['Idempotency-Key'];
    const keyNextSession = mockAuthFetch.mock.calls[3][1].headers['Idempotency-Key'];

    expect(keyAttempt1).toMatch(/^idem-/);
    expect(keyAttempt2).toBe(keyAttempt1);
    expect(keyNextSession).not.toBe(keyAttempt1);
  });

  it('reuses Idempotency-Key across failed handleCreateOrder retries in useOrderModals', async () => {
    mockAuthFetch
      .mockRejectedValueOnce(new Error('network error'))
      .mockResolvedValueOnce({
        json: async () => ({ success: true, data: { id: 'ord-2' } }),
      });

    const orders = ref([]);
    const modals = useOrderModals(
      orders,
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn()
    );

    await expect(modals.handleCreateOrder({ name: 'Teapot' })).resolves.toBe(false);
    await expect(modals.handleCreateOrder({ name: 'Teapot' })).resolves.toBe(true);

    const firstKey = mockAuthFetch.mock.calls[0][1].headers['Idempotency-Key'];
    const secondKey = mockAuthFetch.mock.calls[1][1].headers['Idempotency-Key'];
    expect(firstKey).toMatch(/^idem-/);
    expect(secondKey).toBe(firstKey);
  });
});
