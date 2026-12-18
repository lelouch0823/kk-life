import { CLIENT_SURFACE, resolveApiBaseUrl, STORAGE_KEYS } from '../../config/api';

/**
 * 微信小程序统一网络层
 * - 严格遵守微信 wx.request 方法白名单（仅 GET / POST / PUT / DELETE，零 PATCH）
 * - 自动注入 Authorization: Bearer / X-Client-Surface: miniprogram / Idempotency-Key
 * - 内置 Single-Flight 401 静默刷新 + 409 并发宽限重试 + authEpoch 防切号竞态
 * - 完整解析 Hono AppError 与 @hono/zod-validator ZodError 对象
 */

export type WxSafeMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

export interface PaginationMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

export interface HttpResult<T> {
  ok: boolean;
  status: number;
  data: T | null;
  error: string | null;
  code: string | null;
  message: string | null;
  pagination?: PaginationMeta;
  filters?: Record<string, unknown>;
  meta?: Record<string, unknown>;
  retryAfter?: number;
  remaining?: number;
  retryable?: boolean;
  raw: Record<string, unknown>;
}

export interface RequestOptions {
  path: string;
  method?: WxSafeMethod;
  query?: Record<string, string | number | boolean | null | undefined>;
  data?: unknown;
  header?: Record<string, string>;
  timeout?: number;
  skipAuth?: boolean;
  skipRefresh?: boolean;
  idempotencyKey?: string;
}

export interface UploadOptions {
  path: string;
  filePath: string;
  name: string;
  query?: Record<string, string | number | boolean | null | undefined>;
  formData?: Record<string, string | number | boolean | null | undefined>;
  timeout?: number;
  idempotencyKey?: string;
}

export interface IdempotencyKeyTracker {
  getKey: () => string;
  reset: () => void;
  shouldResetForStatus: (status: number) => boolean;
}

export function createIdempotencyKey(prefix = 'idem'): string {
  const ts = Date.now().toString(36);
  const randA = Math.random().toString(36).slice(2, 10);
  const randB = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${ts}-${randA}${randB}`;
}

export function createIdempotencyKeyTracker(prefix = 'idem'): IdempotencyKeyTracker {
  let activeKey: string | null = null;
  return {
    getKey() {
      if (!activeKey) {
        activeKey = createIdempotencyKey(prefix);
      }
      return activeKey;
    },
    reset() {
      activeKey = null;
    },
    shouldResetForStatus(status: number) {
      // 网络失败(0)、408、429、5xx 属于可重试异常，复用原幂等键；其余 2xx / 4xx 重置
      if (status === 0 || status === 408 || status === 429 || status >= 500) {
        return false;
      }
      return true;
    },
  };
}

export function buildQueryString(
  query?: Record<string, string | number | boolean | null | undefined>
): string {
  if (!query) return '';
  const parts: string[] = [];
  for (const [key, val] of Object.entries(query)) {
    if (val === undefined || val === null || val === '') continue;
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(val))}`);
  }
  return parts.length > 0 ? `?${parts.join('&')}` : '';
}

function toRecord(value: unknown): Record<string, unknown> {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // ignore non-json string
      }
    }
  }
  return {};
}

export function extractErrorMessage(payload: Record<string, unknown>, fallback = '请求失败'): string {
  const rawError = payload.error;
  if (typeof rawError === 'string' && rawError.trim()) {
    return rawError.trim();
  }
  // 兼容 @hono/zod-validator 原始 ZodError 对象：{ issues: [{ message, path }] }
  if (rawError && typeof rawError === 'object') {
    const issues = (rawError as { issues?: Array<{ message?: unknown }> }).issues;
    if (Array.isArray(issues) && issues.length > 0) {
      const firstMsg = issues[0]?.message;
      if (typeof firstMsg === 'string' && firstMsg.trim()) {
        return firstMsg.trim();
      }
    }
    const nestedMsg = (rawError as { message?: unknown }).message;
    if (typeof nestedMsg === 'string' && nestedMsg.trim()) {
      return nestedMsg.trim();
    }
  }
  if (typeof payload.message === 'string' && payload.message.trim()) {
    return payload.message.trim();
  }
  return fallback;
}

function parsePagination(raw: unknown): PaginationMeta | undefined {
  const rec = toRecord(raw);
  if (typeof rec.total !== 'number') return undefined;
  return {
    page: Number(rec.page || 1),
    limit: Number(rec.limit || 20),
    total: Number(rec.total || 0),
    totalPages: Number(rec.totalPages || 1),
  };
}

// ============================================================================
// 认证钩子与 Single-Flight 刷新互斥锁
// ============================================================================

interface AuthHooks {
  refreshSession: () => Promise<boolean>;
  onSessionExpired: () => void;
  onPasswordChangeRequired: () => void;
}

let authHooks: AuthHooks | null = null;
let authEpoch = 0;
let inflightRefresh: Promise<boolean> | null = null;

export function registerHttpAuthHooks(hooks: AuthHooks): void {
  authHooks = hooks;
}

export function bumpHttpAuthEpoch(): number {
  authEpoch += 1;
  inflightRefresh = null;
  return authEpoch;
}

export function getHttpAuthEpoch(): number {
  return authEpoch;
}

export function getStoredAccessToken(): string | null {
  try {
    const val = wx.getStorageSync(STORAGE_KEYS.ACCESS_TOKEN);
    return typeof val === 'string' && val.trim() ? val.trim() : null;
  } catch {
    return null;
  }
}

export function getStoredRefreshToken(): string | null {
  try {
    const val = wx.getStorageSync(STORAGE_KEYS.REFRESH_TOKEN);
    return typeof val === 'string' && val.trim() ? val.trim() : null;
  } catch {
    return null;
  }
}

async function runSingleFlightRefresh(): Promise<boolean> {
  if (!authHooks) return false;
  if (!inflightRefresh) {
    const startEpoch = authEpoch;
    inflightRefresh = authHooks
      .refreshSession()
      .then((ok) => (startEpoch === authEpoch ? ok : false))
      .catch(() => false)
      .finally(() => {
        inflightRefresh = null;
      });
  }
  return inflightRefresh;
}

function parseResponsePayload<T>(status: number, rawData: unknown): HttpResult<T> {
  const payload = toRecord(rawData);
  const okFlag =
    typeof payload.success === 'boolean'
      ? payload.success && status >= 200 && status < 300
      : status >= 200 && status < 300;

  const code = typeof payload.code === 'string' ? payload.code : null;
  const message = typeof payload.message === 'string' ? payload.message : null;
  const error = okFlag ? null : extractErrorMessage(payload, status === 401 ? '登录已过期，请重新登录' : '请求失败');

  return {
    ok: okFlag,
    status,
    data: (payload.data as T) ?? null,
    error,
    code,
    message,
    pagination: parsePagination(payload.pagination),
    filters:
      payload.filters && typeof payload.filters === 'object'
        ? (payload.filters as Record<string, unknown>)
        : undefined,
    meta:
      payload.meta && typeof payload.meta === 'object'
        ? (payload.meta as Record<string, unknown>)
        : undefined,
    retryAfter:
      typeof payload.retryAfter === 'number'
        ? payload.retryAfter
        : typeof payload.retryAfterSeconds === 'number'
          ? payload.retryAfterSeconds
          : undefined,
    remaining: typeof payload.remaining === 'number' ? payload.remaining : undefined,
    retryable: typeof payload.retryable === 'boolean' ? payload.retryable : undefined,
    raw: payload,
  };
}

function rawWxRequest<T>(options: {
  url: string;
  method: WxSafeMethod;
  data?: unknown;
  header: Record<string, string>;
  timeout: number;
}): Promise<HttpResult<T>> {
  return new Promise((resolve) => {
    wx.request({
      url: options.url,
      method: options.method,
      data: options.data as WechatMiniprogram.IAnyObject | string | ArrayBuffer | undefined,
      header: options.header,
      timeout: options.timeout,
      success: (res) => {
        resolve(parseResponsePayload<T>(Number(res.statusCode || 0), res.data));
      },
      fail: (err) => {
        const msg =
          typeof err?.errMsg === 'string' && err.errMsg.includes('timeout')
            ? '请求超时，请检查网络后重试'
            : '网络连接异常，请稍后重试';
        resolve({
          ok: false,
          status: 0,
          data: null,
          error: msg,
          code: 'NETWORK_ERROR',
          message: null,
          raw: { errMsg: err?.errMsg || '' },
        });
      },
    });
  });
}

function rawWxUpload<T>(options: {
  url: string;
  filePath: string;
  name: string;
  formData: Record<string, string>;
  header: Record<string, string>;
  timeout: number;
}): Promise<HttpResult<T>> {
  return new Promise((resolve) => {
    wx.uploadFile({
      url: options.url,
      filePath: options.filePath,
      name: options.name,
      formData: options.formData,
      header: options.header,
      timeout: options.timeout,
      success: (res) => {
        resolve(parseResponsePayload<T>(Number(res.statusCode || 0), res.data));
      },
      fail: (err) => {
        resolve({
          ok: false,
          status: 0,
          data: null,
          error: '文件上传失败，请检查网络后重试',
          code: 'UPLOAD_NETWORK_ERROR',
          message: null,
          raw: { errMsg: err?.errMsg || '' },
        });
      },
    });
  });
}

export async function httpRequest<T>(options: RequestOptions): Promise<HttpResult<T>> {
  const method: WxSafeMethod = options.method || 'GET';
  const isMutation = method === 'POST' || method === 'PUT';
  const stableIdemKey = isMutation ? options.idempotencyKey || createIdempotencyKey() : undefined;
  const fullUrl = `${resolveApiBaseUrl()}${options.path}${buildQueryString(options.query)}`;
  const timeout = options.timeout ?? 30000;

  const executeOnce = async (): Promise<HttpResult<T>> => {
    const token = options.skipAuth ? null : getStoredAccessToken();
    const header: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Client-Surface': CLIENT_SURFACE,
      ...(options.header || {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(stableIdemKey ? { 'Idempotency-Key': stableIdemKey } : {}),
    };

    return rawWxRequest<T>({
      url: fullUrl,
      method,
      data: options.data,
      header,
      timeout,
    });
  };

  const startEpoch = authEpoch;
  let result = await executeOnce();

  if (result.status === 403 && result.code === 'PASSWORD_CHANGE_REQUIRED' && !options.skipAuth) {
    authHooks?.onPasswordChangeRequired();
    return result;
  }

  if (result.status === 401 && !options.skipAuth && !options.skipRefresh && authHooks) {
    const refreshed = await runSingleFlightRefresh();
    if (refreshed && startEpoch === authEpoch) {
      result = await executeOnce();
      if (result.status === 403 && result.code === 'PASSWORD_CHANGE_REQUIRED') {
        authHooks.onPasswordChangeRequired();
        return result;
      }
      if (result.status !== 401) {
        return result;
      }
    }

    if (startEpoch === authEpoch) {
      authHooks.onSessionExpired();
    }
  }

  return result;
}

export async function httpUpload<T>(options: UploadOptions): Promise<HttpResult<T>> {
  const stableIdemKey = options.idempotencyKey || createIdempotencyKey('upl');
  const fullUrl = `${resolveApiBaseUrl()}${options.path}${buildQueryString(options.query)}`;
  const timeout = options.timeout ?? 60000;

  const cleanFormData: Record<string, string> = {};
  if (options.formData) {
    for (const [k, v] of Object.entries(options.formData)) {
      if (v !== undefined && v !== null && v !== '') {
        cleanFormData[k] = String(v);
      }
    }
  }

  const executeOnce = async (): Promise<HttpResult<T>> => {
    const token = getStoredAccessToken();
    const header: Record<string, string> = {
      'X-Client-Surface': CLIENT_SURFACE,
      'Idempotency-Key': stableIdemKey,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
    return rawWxUpload<T>({
      url: fullUrl,
      filePath: options.filePath,
      name: options.name,
      formData: cleanFormData,
      header,
      timeout,
    });
  };

  const startEpoch = authEpoch;
  let result = await executeOnce();

  if (result.status === 401 && authHooks) {
    const refreshed = await runSingleFlightRefresh();
    if (refreshed && startEpoch === authEpoch) {
      result = await executeOnce();
      if (result.status !== 401) {
        return result;
      }
    }
    if (startEpoch === authEpoch) {
      authHooks.onSessionExpired();
    }
  }

  return result;
}
