import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ref } from 'vue';
import { useOrders } from '@/composables/useOrders';
import { API } from '@/utils/constants';

const mocks = vi.hoisted(() => ({
  authFetch: vi.fn(),
  requestSales: vi.fn(),
  addToast: vi.fn(),
}));

vi.mock('@/composables/useResource', () => ({
  useResource: () => ({
    loading: ref(false),
    items: ref([]),
    error: ref(null),
    pagination: { page: 1, limit: 20, total: 0, totalPages: 1 },
    abort: vi.fn(),
  }),
}));

vi.mock('@/composables/useAuth', () => ({
  useAuth: () => ({ authFetch: mocks.authFetch }),
}));

vi.mock('@/composables/useRequestAdapters', () => ({
  useRequestAdapters: () => ({ requestSales: mocks.requestSales }),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ addToast: mocks.addToast }),
}));

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({ t: (key) => key }),
}));

describe('sales module contract', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requestSales.mockResolvedValue({
      status: 200,
      json: async () => ({ success: true, data: { id: 'o-1' } }),
    });
  });

  it('sales create flow keeps payload compatibility without url token', async () => {
    const { createSalesOrder } = useOrders();

    const boundPayload = {
      name: 'Bound Product',
      quantity: 2,
      productId: 'p-1',
      variantId: 'v-1',
      fileIds: ['f-1', 'f-2'],
    };

    const unboundPayload = {
      name: 'Manual Product',
      quantity: 1,
      color: 'Black',
      fileIds: ['f-3'],
    };

    await createSalesOrder(boundPayload);
    await createSalesOrder(unboundPayload);

    expect(mocks.requestSales).toHaveBeenNthCalledWith(
      1,
      API.SALES_ORDER_CREATE,
      expect.objectContaining({
        method: 'POST',
        credentials: 'include',
        headers: expect.objectContaining({
          'Content-Type': 'application/json',
          'Idempotency-Key': expect.any(String),
        }),
      })
    );

    const firstBody = JSON.parse(mocks.requestSales.mock.calls[0][1].body);
    expect(firstBody).toEqual({
      name: 'Bound Product',
      quantity: 2,
      productId: 'p-1',
      variantId: 'v-1',
      fileIds: ['f-1', 'f-2'],
    });

    const secondBody = JSON.parse(mocks.requestSales.mock.calls[1][1].body);
    expect(secondBody).toEqual({
      name: 'Manual Product',
      quantity: 1,
      color: 'Black',
      fileIds: ['f-3'],
    });
    expect(secondBody).not.toHaveProperty('productId');
    expect(secondBody).not.toHaveProperty('variantId');
  });

  it('returns server error details when sales create is rejected', async () => {
    mocks.requestSales.mockResolvedValueOnce({
      status: 422,
      json: async () => ({ success: false, error: 'variant must be in stock' }),
    });

    const { createSalesOrder } = useOrders();
    const result = await createSalesOrder({
      name: 'Bound Product',
      quantity: 1,
      productId: 'p-1',
      variantId: 'v-1',
      fileIds: [],
    });

    expect(result).toEqual({
      ok: false,
      error: 'variant must be in stock',
    });
    expect(mocks.addToast).toHaveBeenCalledWith({
      message: 'variant must be in stock',
      type: 'error',
    });
  });
});
