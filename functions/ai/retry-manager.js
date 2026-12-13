function toErrorMessage(error) {
  return String(error?.message || error || '');
}

function parseStatusFromMessage(message) {
  const match = String(message || '').match(/\((\d{3})\)/);
  return match ? Number.parseInt(match[1], 10) : null;
}

// 严格对齐 error-handling.md：仅 408 / 425 / 429 / 5xx 及网络超时为可重试错误（移除 409 Conflict）
export const RETRYABLE_HTTP_STATUSES = Object.freeze(new Set([408, 425, 429, 500, 502, 503, 504]));

export function classifyAIError(error) {
  const message = toErrorMessage(error);
  const status = Number.isInteger(error?.status) ? error.status : parseStatusFromMessage(message);
  const isNetworkError =
    error instanceof TypeError || /fetch failed|network|timeout|timed out/i.test(message);
  const retryable = isNetworkError || (status !== null && RETRYABLE_HTTP_STATUSES.has(status));

  return {
    retryable,
    status,
    isNetworkError,
    code: retryable ? 'retryable' : 'non_retryable',
  };
}
