/**
 * 统一外部出站安全网关（Safe External Fetch）
 *
 * 强制收敛所有出站 HTTP 请求的安全护栏：
 * 1. 前置执行 `assertSafeExternalUrl`（拦截 IPv4/IPv6/NAT64/内网域名/userinfo）。
 * 2. 强制 `redirect: 'manual'` 杜绝 302 跳转到内网元数据地址。
 * 3. 强制默认超时（`AbortSignal.timeout(timeoutMs)`）。
 * 4. 收到 3xx 重定向或超出大小限制/异常时自动取消未消费的 `response.body` 防止耗尽 Workers 连接池。
 *
 * @module lib/net/safe-fetch
 */

import {
  assertSafeExternalUrl,
  buildSafeExternalFetchOptions,
} from '../hono/_shared/url-security.js';
import { AppError } from '../hono/errors.js';

/**
 * 安全取消 Response 流，忽略重复取消异常。
 * @param {Response|null|undefined} response
 */
export async function cancelResponseBodySafely(response) {
  try {
    await response?.body?.cancel?.();
  } catch {
    // ignore stream cancel errors
  }
}

/**
 * 统一安全外部 HTTP 请求封装。
 *
 * @param {string|URL} url - 目标外部 URL
 * @param {object} [options]
 * @param {string} [options.method='GET']
 * @param {HeadersInit} [options.headers]
 * @param {BodyInit|null} [options.body]
 * @param {number} [options.timeoutMs=10000]
 * @param {number} [options.maxResponseBytes] - 若设置且 Content-Length 超限时立即取消流并抛 502
 * @param {boolean} [options.allowHttp=true]
 * @param {boolean} [options.allowLocalhost=false]
 * @param {boolean} [options.allowPrivate=false]
 * @param {boolean} [options.rejectRedirect=false] - 为 true 时遇到 3xx 自动取消流并抛 502
 * @param {AbortSignal} [options.signal]
 * @param {typeof fetch} [options.fetchImpl]
 * @returns {Promise<Response>}
 */
export async function safeExternalFetch(url, options = {}) {
  const {
    timeoutMs = 10000,
    maxResponseBytes,
    allowHttp = true,
    allowLocalhost = false,
    allowPrivate = false,
    rejectRedirect = false,
    fetchImpl = fetch,
    signal,
    method,
    headers,
    body,
    ...rest
  } = options;

  const validatedUrl = assertSafeExternalUrl(String(url), {
    allowHttp,
    allowLocalhost,
    allowPrivate,
  });

  const fetchOptions = buildSafeExternalFetchOptions({
    ...rest,
    ...(method !== undefined ? { method } : {}),
    ...(headers !== undefined ? { headers } : {}),
    ...(body !== undefined ? { body } : {}),
    ...(signal !== undefined ? { signal } : {}),
    timeoutMs,
  });

  const response = await fetchImpl(validatedUrl.toString(), fetchOptions);

  if (rejectRedirect && response.status >= 300 && response.status < 400) {
    await cancelResponseBodySafely(response);
    throw new AppError('上游服务不允许重定向', 502, 'UPSTREAM_REDIRECT_BLOCKED');
  }

  if (Number.isFinite(maxResponseBytes) && maxResponseBytes > 0) {
    const contentLengthHeader = response.headers?.get?.('content-length');
    const declaredLength = contentLengthHeader ? Number.parseInt(contentLengthHeader, 10) : NaN;
    if (Number.isFinite(declaredLength) && declaredLength > maxResponseBytes) {
      await cancelResponseBodySafely(response);
      throw new AppError('上游响应体超出大小限制', 502, 'UPSTREAM_RESPONSE_TOO_LARGE');
    }
  }

  return response;
}
