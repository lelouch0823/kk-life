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
  aborted?: boolean;
  pagination?: PaginationMeta;
  filters?: Record<string, unknown>;
  meta?: Record<string, unknown>;
  retryAfter?: number;
  remaining?: number;
  retryable?: boolean;
  raw: Record<string, unknown>;
}

export interface RequestCancelController {
  readonly aborted: boolean;
  abort: () => void;
  track: (task: { abort?: () => void } | null | undefined) => () => void;
}

export function createRequestCancelController(): RequestCancelController {
  let isAborted = false;
  const activeTasks = new Set<{ abort?: () => void }>();

  return {
    get aborted() {
      return isAborted;
    },
    abort() {
      if (isAborted) return;
      isAborted = true;
      for (const task of activeTasks) {
        try {
          task.abort?.();
        } catch {
          // ignore abort error
        }
      }
      activeTasks.clear();
    },
    track(task) {
      if (!task || typeof task.abort !== 'function') {
        return () => {};
      }
      if (isAborted) {
        try {
          task.abort();
        } catch {
          // ignore
        }
        return () => {};
      }
      activeTasks.add(task);
      return () => {
        activeTasks.delete(task);
      };
    },
  };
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
  cancelController?: RequestCancelController;
}

export interface UploadOptions {
  path: string;
  filePath: string;
  name: string;
  query?: Record<string, string | number | boolean | null | undefined>;
  formData?: Record<string, string | number | boolean | undefined | null>;
  timeout?: number;
  idempotencyKey?: string;
  cancelController?: RequestCancelController;
}

export interface IdempotencyKeyTracker {
  getKey: () => string;
  reset: () => void;
  shouldResetForStatus: (status: number, retryable?: boolean) => boolean;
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
    shouldResetForStatus(status: number, retryable?: boolean) {
      // 对齐后端 command-idempotency.js：网络失败(0)、408、409(in-flight/并发冲突)、425、429、5xx 或显式 retryable 复用原幂等键
      if (
        retryable === true ||
        status === 0 ||
        status === 408 ||
        status === 409 ||
        status === 425 ||
        status === 429 ||
        status >= 500
      ) {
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

export async function runSingleFlightRefresh(): Promise<boolean> {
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

function resolveFallbackErrorByStatus(status: number): string {
  if (status === 401) return '登录已过期，请重新登录';
  if (status === 403) return '当前账号无权执行该操作';
  if (status === 404) return '请求的资源不存在或已下架';
  if (status === 408) return '请求处理超时，请稍后重试';
  if (status === 409) return '请求正在处理或状态已变更，请稍后重试';
  if (status === 413) return '上传文件体积超出限制';
  if (status === 429) return '操作过于频繁，请稍后再试';
  if (status >= 500) return '服务暂时繁忙，请稍后重试';
  return '请求失败';
}

function parseResponsePayload<T>(status: number, rawData: unknown): HttpResult<T> {
  const payload = toRecord(rawData);
  const okFlag =
    typeof payload.success === 'boolean'
      ? payload.success && status >= 200 && status < 300
      : status >= 200 && status < 300;

  const code = typeof payload.code === 'string' ? payload.code : null;
  const message = typeof payload.message === 'string' ? payload.message : null;
  const error = okFlag ? null : extractErrorMessage(payload, resolveFallbackErrorByStatus(status));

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

function isAbortErrMsg(errMsg: unknown, controller?: RequestCancelController): boolean {
  if (controller?.aborted) return true;
  return typeof errMsg === 'string' && /abort|cancel/i.test(errMsg);
}

function rawWxRequest<T>(options: {
  url: string;
  method: WxSafeMethod;
  data?: unknown;
  header: Record<string, string>;
  timeout: number;
  cancelController?: RequestCancelController;
}): Promise<HttpResult<T>> {
  if (options.cancelController?.aborted) {
    return Promise.resolve({
      ok: false,
      status: 0,
      data: null,
      error: null,
      code: 'REQUEST_ABORTED',
      message: null,
      aborted: true,
      raw: { errMsg: 'request:fail abort' },
    });
  }

  return new Promise((resolve) => {
    let untrack: () => void = () => {};
    const task = wx.request({
      url: options.url,
      method: options.method,
      data: options.data as WechatMiniprogram.IAnyObject | string | ArrayBuffer | undefined,
      header: options.header,
      timeout: options.timeout,
      success: (res) => {
        untrack();
        resolve(parseResponsePayload<T>(Number(res.statusCode || 0), res.data));
      },
      fail: (err) => {
        untrack();
        const errMsg = typeof err?.errMsg === 'string' ? err.errMsg : '';
        if (isAbortErrMsg(errMsg, options.cancelController)) {
          resolve({
            ok: false,
            status: 0,
            data: null,
            error: null,
            code: 'REQUEST_ABORTED',
            message: null,
            aborted: true,
            raw: { errMsg },
          });
          return;
        }
        const isTimeout = /timeout|time out/i.test(errMsg);
        resolve({
          ok: false,
          status: 0,
          data: null,
          error: isTimeout ? '请求超时，请检查网络后重试' : '网络连接异常，请稍后重试',
          code: isTimeout ? 'REQUEST_TIMEOUT' : 'NETWORK_ERROR',
          message: null,
          retryable: true,
          raw: { errMsg },
        });
      },
    });
    untrack = options.cancelController?.track(task) || (() => {});
  });
}

function rawWxUpload<T>(options: {
  url: string;
  filePath: string;
  name: string;
  formData: Record<string, string>;
  header: Record<string, string>;
  timeout: number;
  cancelController?: RequestCancelController;
}): Promise<HttpResult<T>> {
  if (options.cancelController?.aborted) {
    return Promise.resolve({
      ok: false,
      status: 0,
      data: null,
      error: null,
      code: 'REQUEST_ABORTED',
      message: null,
      aborted: true,
      raw: { errMsg: 'uploadFile:fail abort' },
    });
  }

  return new Promise((resolve) => {
    let untrack: () => void = () => {};
    const task = wx.uploadFile({
      url: options.url,
      filePath: options.filePath,
      name: options.name,
      formData: options.formData,
      header: options.header,
      timeout: options.timeout,
      success: (res) => {
        untrack();
        resolve(parseResponsePayload<T>(Number(res.statusCode || 0), res.data));
      },
      fail: (err) => {
        untrack();
        const errMsg = typeof err?.errMsg === 'string' ? err.errMsg : '';
        if (isAbortErrMsg(errMsg, options.cancelController)) {
          resolve({
            ok: false,
            status: 0,
            data: null,
            error: null,
            code: 'REQUEST_ABORTED',
            message: null,
            aborted: true,
            raw: { errMsg },
          });
          return;
        }
        const isTimeout = /timeout|time out/i.test(errMsg);
        resolve({
          ok: false,
          status: 0,
          data: null,
          error: isTimeout ? '文件上传超时，请检查网络后重试' : '文件上传失败，请检查网络后重试',
          code: isTimeout ? 'UPLOAD_TIMEOUT' : 'UPLOAD_NETWORK_ERROR',
          message: null,
          retryable: true,
          raw: { errMsg },
        });
      },
    });
    untrack = options.cancelController?.track(task) || (() => {});
  });
}

export async function httpRequest<T>(options: RequestOptions): Promise<HttpResult<T>> {
  const method: WxSafeMethod = options.method || 'GET';
  const isMutation = method === 'POST' || method === 'PUT' || method === 'DELETE';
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
      cancelController: options.cancelController,
    });
  };

  const startEpoch = authEpoch;
  let result = await executeOnce();
  if (result.aborted) return result;

  if (result.status === 403 && result.code === 'PASSWORD_CHANGE_REQUIRED' && !options.skipAuth) {
    authHooks?.onPasswordChangeRequired();
    return result;
  }

  if (result.status === 401 && !options.skipAuth && !options.skipRefresh && authHooks) {
    const refreshed = await runSingleFlightRefresh();
    if (options.cancelController?.aborted) {
      return {
        ok: false,
        status: 0,
        data: null,
        error: null,
        code: 'REQUEST_ABORTED',
        message: null,
        aborted: true,
        raw: {},
      };
    }
    if (refreshed && startEpoch === authEpoch) {
      result = await executeOnce();
      if (result.aborted) return result;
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
      cancelController: options.cancelController,
    });
  };

  const startEpoch = authEpoch;
  let result = await executeOnce();
  if (result.aborted) return result;

  if (result.status === 403 && result.code === 'PASSWORD_CHANGE_REQUIRED') {
    authHooks?.onPasswordChangeRequired();
    return result;
  }

  if (result.status === 401 && authHooks) {
    const refreshed = await runSingleFlightRefresh();
    if (options.cancelController?.aborted) {
      return {
        ok: false,
        status: 0,
        data: null,
        error: null,
        code: 'REQUEST_ABORTED',
        message: null,
        aborted: true,
        raw: {},
      };
    }
    if (refreshed && startEpoch === authEpoch) {
      result = await executeOnce();
      if (result.aborted) return result;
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
