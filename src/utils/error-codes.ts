/**
 * 统一错误码常量
 *
 * 全项目使用同一套错误码枚举，消除硬编码字符串。
 * 用于 errorCode ref 的值，以及视图层的条件判断。
 */

export const ErrorCode = Object.freeze({
  /** HTTP 400 / 422 - 请求参数或校验错误 */
  BAD_REQUEST: 'BAD_REQUEST',
  /** HTTP 401 - 未认证 */
  UNAUTHORIZED: 'UNAUTHORIZED',
  /** HTTP 403 - 无权限 */
  FORBIDDEN: 'FORBIDDEN',
  /** HTTP 404 - 资源不存在 */
  NOT_FOUND: 'NOT_FOUND',
  /** HTTP 409 - 状态冲突 / 并发版本冲突 */
  CONFLICT: 'CONFLICT',
  /** HTTP 429 - 请求限流 */
  RATE_LIMITED: 'RATE_LIMITED',
  /** HTTP 5xx - 服务器错误 */
  SERVER_ERROR: 'SERVER_ERROR',
  /** 请求超时 */
  TIMEOUT: 'TIMEOUT',
  /** 网络异常 / 其他不可归类错误 */
  NETWORK_ERROR: 'NETWORK_ERROR',
} as const);

export type ErrorCodeValue = (typeof ErrorCode)[keyof typeof ErrorCode];

/**
 * 判断 errorCode 是否为权限类错误（视图层应显示专属 UI，不弹 toast）
 */
export function isAuthError(code: string | null | undefined): boolean {
  return code === ErrorCode.UNAUTHORIZED || code === ErrorCode.FORBIDDEN;
}

/**
 * 判断 errorCode 是否为可重试错误
 */
export function isRetryable(code: string | null | undefined): boolean {
  return (
    code === ErrorCode.SERVER_ERROR ||
    code === ErrorCode.NETWORK_ERROR ||
    code === ErrorCode.RATE_LIMITED ||
    code === ErrorCode.TIMEOUT
  );
}
