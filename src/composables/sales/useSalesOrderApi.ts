import { useRequestAdapters } from '@/composables/useRequestAdapters';
import { API, SALES_ORDER_PAGE_SIZE } from '@/utils/constants';

const toQueryString = (params: Record<string, unknown> = {}): string => {
  const query = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value === undefined || value === null || value === '') return;
    query.append(key, String(value));
  });
  return query.toString();
};

const toErrorMessage = (payload: unknown, fallback: string = 'Request failed'): string => {
  if (payload && typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    if (typeof obj.error === 'string') return obj.error;
    if (typeof obj.message === 'string') return obj.message;
  }
  return fallback;
};

/** 分页信息接口 */
interface PaginationInfo {
  page: number;
  limit: number;
  total: number;
  totalPages?: number;
  [key: string]: unknown;
}

interface ApiResponse {
  ok: boolean;
  data: unknown;
  pagination?: PaginationInfo | null;
  error: string | null;
  status: number;
}

export function useSalesOrderApi() {
  const { requestSales } = useRequestAdapters();

  const request = async (url: string, options: RequestInit & { timeout?: number } = {}): Promise<ApiResponse> => {
    try {
      const response = await requestSales(url, {
        credentials: 'include',
        ...options,
      });
      const status = response?.status ?? 0;
      const payload: Record<string, unknown> = await response.json();

      if (payload?.success) {
        return {
          ok: true,
          data: payload.data ?? null,
          pagination: (payload.pagination as PaginationInfo) ?? null,
          error: null,
          status,
        };
      }

      return {
        ok: false,
        data: null,
        error: toErrorMessage(payload),
        status,
      };
    } catch (error: unknown) {
      const status =
        typeof error === 'object' && error !== null && 'status' in error
          ? Number((error as { status?: unknown }).status) || 0
          : 0;
      const payload =
        typeof error === 'object' && error !== null && 'data' in error
          ? (error as { data?: unknown }).data
          : null;
      const payloadMessage = toErrorMessage(payload, '');
      const message =
        payloadMessage || (error instanceof Error ? error.message : 'Network error');
      return {
        ok: false,
        data: null,
        error: message,
        status,
      };
    }
  };

  const auth = (token: string): Promise<ApiResponse> => request(API.SALES_AUTH(token));

  const login = (token: string, password: string): Promise<ApiResponse> =>
    request(API.SALES_AUTH(token), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    });

  const list = (token: string, params: Record<string, unknown> = {}): Promise<ApiResponse> => {
    const query = toQueryString({
      page: params.page ?? 1,
      limit: params.limit ?? SALES_ORDER_PAGE_SIZE,
      search: params.search ?? '',
    });
    return request(`${API.SALES_ORDER_LIST(token)}?${query}`);
  };

  const detail = (token: string, id: string): Promise<ApiResponse> => request(API.SALES_ORDER_DETAIL(token, id));

  const create = (token: string, payload: Record<string, unknown>): Promise<ApiResponse> =>
    request(API.SALES_ORDER_CREATE(token), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

  const comment = (token: string, id: string, commentText: string): Promise<ApiResponse> =>
    request(API.SALES_ORDER_COMMENT(token, id), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ comment: commentText }),
    });

  const stats = (token: string): Promise<ApiResponse> => request(API.SALES_STATS(token));

  const products = (token: string, params: Record<string, unknown> = {}): Promise<ApiResponse> => {
    const query = toQueryString({
      search: params.search ?? '',
      page: params.page ?? 1,
      limit: params.limit ?? 12,
    });
    return request(`${API.SALES_PRODUCTS(token)}?${query}`);
  };

  const productDetail = (token: string, productId: string): Promise<ApiResponse> =>
    request(API.SALES_PRODUCT_DETAIL(token, productId));

  return {
    request,
    auth,
    login,
    list,
    detail,
    create,
    comment,
    stats,
    products,
    productDetail,
  };
}
