function toErrorMessage(error) {
  return String(error?.message || error || '');
}

function parseStatusFromMessage(message) {
  const match = String(message || '').match(/\((\d{3})\)/);
  return match ? Number.parseInt(match[1], 10) : null;
}

export function classifyAIError(error) {
  const message = toErrorMessage(error);
  const status = Number.isInteger(error?.status) ? error.status : parseStatusFromMessage(message);
  const isNetworkError =
    error instanceof TypeError || /fetch failed|network|timeout/i.test(message);
  const retryableStatuses = new Set([408, 409, 425, 429, 500, 502, 503, 504]);
  const retryable = isNetworkError || (status !== null && retryableStatuses.has(status));

  return {
    retryable,
    status,
    isNetworkError,
    code: retryable ? 'retryable' : 'non_retryable',
  };
}
