import { useRequestAdapters } from '@/composables/useRequestAdapters';
import { API, SALES_ORDER_PAGE_SIZE } from '@/utils/constants';
import { isAbortError } from '@/utils/app-error';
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
    if (typeof obj.error === 'string' && obj.error) return obj.error;
    if (typeof obj.message === 'string' && obj.message) return obj.message;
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

export interface ApiResponse<T = unknown> {
  ok: boolean;
  data: T | null;
  pagination?: PaginationInfo | null;
  filters?: SalesProductFiltersMeta | null;
  error: string | null;
  status: number;
  aborted?: boolean;
}

export interface SalesApiRequestOptions extends RequestInit {
  timeout?: number;
  skipRefresh?: boolean;
}

export function useSalesOrderApi() {
  const { requestSales } = useRequestAdapters();

  const request = async <T = unknown>(
    url: string,
    options: SalesApiRequestOptions = {}
  ): Promise<ApiResponse<T>> => {
    try {
      const response = await requestSales(url, {
        credentials: 'include',
        ...options,
      });
      const status = response?.status ?? 0;
      const payload: Record<string, unknown> = await response.json();

      if (payload?.success) {
        const result: ApiResponse<T> = {
          ok: true,
          data: (payload.data as T) ?? null,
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
      if (isAbortError(error)) {
        return {
          ok: false,
          data: null,
          error: null,
          status: 0,
          aborted: true,
        };
      }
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

  const withSignal = (signal?: AbortSignal): SalesApiRequestOptions =>
    signal ? { signal } : {};

  const auth = (options: { signal?: AbortSignal } = {}): Promise<ApiResponse> =>
    request(API.SALES_AUTH, withSignal(options.signal));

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

  const sessions = (options: { signal?: AbortSignal } = {}): Promise<ApiResponse> =>
    request(API.SALES_SESSIONS, withSignal(options.signal));

  const revokeSession = (sid: string): Promise<ApiResponse> =>
    request(API.SALES_SESSION_REVOKE(sid), {
      method: 'DELETE',
    });

  const list = (
    params: Record<string, unknown> = {},
    options: { signal?: AbortSignal } = {}
  ): Promise<ApiResponse> => {
    const query = toQueryString({
      page: params.page ?? 1,
      limit: params.limit ?? SALES_ORDER_PAGE_SIZE,
      search: params.search ?? '',
      status: params.status ?? '',
    });
    return request(`${API.SALES_ORDER_LIST}?${query}`, withSignal(options.signal));
  };

  const detail = (id: string, options: { signal?: AbortSignal } = {}): Promise<ApiResponse> =>
    request(API.SALES_ORDER_DETAIL(id), withSignal(options.signal));

  const create = (
    payload: Record<string, unknown>,
    idempotencyKey?: string,
    options: { signal?: AbortSignal } = {}
  ): Promise<ApiResponse> =>
    request(API.SALES_ORDER_CREATE, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey || createIdempotencyKey(),
      },
      body: JSON.stringify(payload),
      ...withSignal(options.signal),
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

  const stats = (options: { signal?: AbortSignal } = {}): Promise<ApiResponse> =>
    request(API.SALES_STATS, withSignal(options.signal));

  const products = (
    params: Record<string, unknown> = {},
    options: { signal?: AbortSignal } = {}
  ): Promise<ApiResponse> => {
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
    return request(`${API.SALES_PRODUCTS}?${query}`, withSignal(options.signal));
  };

  const productDetail = (
    productId: string,
    {
      includeOutOfStock = false,
      storeId = null,
      signal,
    }: { includeOutOfStock?: boolean; storeId?: string | null; signal?: AbortSignal } = {}
  ): Promise<ApiResponse> => {
    const query = toQueryString({
      includeOutOfStock: includeOutOfStock ? '1' : '',
      storeId: storeId || '',
    });
    const suffix = query ? `?${query}` : '';
    return request(`${API.SALES_PRODUCT_DETAIL(productId)}${suffix}`, withSignal(signal));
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
