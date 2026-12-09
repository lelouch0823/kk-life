import { useRequestAdapters } from '@/composables/useRequestAdapters';
import { API, SALES_ORDER_PAGE_SIZE } from '@/utils/constants';
import { createIdempotencyKey } from '@/utils/idempotency';

const toQueryString = (params: Record<string, unknown> = {}): string => {
  const query = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value === undefined || value === null || value === '') return;
    if (Array.isArray(value)) {
      const joined = value.map((item) => String(item ?? '').trim()).filter(Boolean).join(',');
      if (joined) query.append(key, joined);
      return;
    }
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
export interface PaginationInfo {
  page: number;
  limit: number;
  total: number;
  totalPages?: number;
  [key: string]: unknown;
}

export interface SalesProductFiltersMeta {
  brands: string[];
  categories: string[];
  series: string[];
}

export interface ApiResponse {
  ok: boolean;
  data: unknown;
  pagination?: PaginationInfo | null;
  filters?: SalesProductFiltersMeta | null;
  error: string | null;
  status: number;
}

export function useSalesOrderApi() {
  const { requestSales } = useRequestAdapters();

  const request = async (
    url: string,
    options: RequestInit & { timeout?: number; skipRefresh?: boolean } = {}
  ): Promise<ApiResponse> => {
    try {
      const response = await requestSales(url, {
        credentials: 'include',
        ...options,
      });
      const status = response?.status ?? 0;
      const payload: Record<string, unknown> = await response.json();

      if (payload?.success) {
        const result: ApiResponse = {
          ok: true,
          data: payload.data ?? null,
          pagination: (payload.pagination as PaginationInfo) ?? null,
          error: null,
          status,
        };
        if (payload.filters !== undefined) {
          result.filters = (payload.filters as SalesProductFiltersMeta) ?? null;
        }
        return result;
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

  const auth = (): Promise<ApiResponse> => request(API.SALES_AUTH);

  const login = (
    username: string,
    password: string,
    turnstileToken?: string
  ): Promise<ApiResponse> => {
    const body: Record<string, unknown> = { username, password };
    if (turnstileToken) {
      body.turnstileToken = turnstileToken;
    }
    return request(API.SALES_LOGIN, {
      method: 'POST',
      skipRefresh: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  };

  const refresh = (): Promise<ApiResponse> =>
    request(API.SALES_REFRESH, {
      method: 'POST',
      skipRefresh: true,
    });

  const logout = (): Promise<ApiResponse> =>
    request(API.SALES_LOGOUT, {
      method: 'POST',
      skipRefresh: true,
    });

  const logoutAll = (): Promise<ApiResponse> =>
    request(API.SALES_LOGOUT_ALL, {
      method: 'POST',
    });

  const sessions = (): Promise<ApiResponse> => request(API.SALES_SESSIONS);

  const revokeSession = (sid: string): Promise<ApiResponse> =>
    request(API.SALES_SESSION_REVOKE(sid), {
      method: 'DELETE',
    });

  const list = (params: Record<string, unknown> = {}): Promise<ApiResponse> => {
    const query = toQueryString({
      page: params.page ?? 1,
      limit: params.limit ?? SALES_ORDER_PAGE_SIZE,
      search: params.search ?? '',
      status: params.status ?? '',
    });
    return request(`${API.SALES_ORDER_LIST}?${query}`);
  };

  const detail = (id: string): Promise<ApiResponse> => request(API.SALES_ORDER_DETAIL(id));

  const create = (
    payload: Record<string, unknown>,
    idempotencyKey?: string
  ): Promise<ApiResponse> =>
    request(API.SALES_ORDER_CREATE, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey || createIdempotencyKey(),
      },
      body: JSON.stringify(payload),
    });

  const update = (id: string, payload: Record<string, unknown>): Promise<ApiResponse> =>
    request(API.SALES_ORDER_DETAIL(id), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

  const voidOrder = (id: string): Promise<ApiResponse> =>
    request(API.SALES_ORDER_DETAIL(id), {
      method: 'DELETE',
    });

  const comment = (id: string, commentText: string): Promise<ApiResponse> =>
    request(API.SALES_ORDER_COMMENT(id), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ comment: commentText }),
    });

  const stats = (): Promise<ApiResponse> => request(API.SALES_STATS);

  const products = (params: Record<string, unknown> = {}): Promise<ApiResponse> => {
    const query = toQueryString({
      search: params.search ?? '',
      brand: params.brand ?? params.brands ?? '',
      category: params.category ?? params.categories ?? '',
      series: params.series ?? '',
      stockState: params.stockState ?? '',
      sortBy: params.sortBy ?? '',
      sortOrder: params.sortOrder ?? '',
      includeFilters: params.includeFilters ? '1' : '',
      page: params.page ?? 1,
      limit: params.limit ?? 12,
    });
    return request(`${API.SALES_PRODUCTS}?${query}`);
  };

  const productDetail = (
    productId: string,
    { includeOutOfStock = false }: { includeOutOfStock?: boolean } = {}
  ): Promise<ApiResponse> => {
    const suffix = includeOutOfStock ? '?includeOutOfStock=1' : '';
    return request(`${API.SALES_PRODUCT_DETAIL(productId)}${suffix}`);
  };

  return {
    request,
    auth,
    login,
    refresh,
    logout,
    logoutAll,
    sessions,
    revokeSession,
    list,
    detail,
    create,
    update,
    voidOrder,
    comment,
    stats,
    products,
    productDetail,
  };
}
