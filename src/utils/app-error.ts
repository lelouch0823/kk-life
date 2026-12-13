/**
 * 应用层错误类型
 *
 * 扩展标准 Error，添加 HTTP 状态码和响应数据。
 * 统一 http-core / api-helpers / useAsyncState 中的错误格式。
 */
export interface AppErrorData {
  error?: string;
  message?: string;
  code?: string;
  [key: string]: unknown;
}

export class AppError extends Error {
  status: number;
  data: AppErrorData;
  code?: string;

  constructor(message: string, status: number, data: AppErrorData = {}) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.data = data;
    if (typeof data.code === 'string' && data.code) {
      this.code = data.code;
    }
  }
}

/**
 * 类型守卫：判断是否为 AppError
 */
export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError;
}

/**
 * 类型守卫：判断是否为 AbortError（兼容 Error、DOMException 与跨 realm 错误对象）
 */
export function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  return (error as { name?: unknown }).name === 'AbortError';
}
