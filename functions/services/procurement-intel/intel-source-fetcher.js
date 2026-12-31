/**
 * 海外情报安全抓取与可插拔外部搜索适配器
 *
 * 安全红线：
 * 1. 所有 URL 先经 `assertSafeExternalUrl`（本模块强制 `allowHttp: false` 仅放行 HTTPS），
 *    再经统一出站网关 `safeExternalFetch`（内部调用 `assertSafeExternalUrl` + `buildSafeExternalFetchOptions`，
 *    `redirect: 'manual'`、硬超时 `AbortSignal.timeout`）。
 * 2. 严禁自动跟随重定向：显式传 `rejectRedirect: true`，3xx 由网关自动取消流并抛错拦截。
 * 3. 非 2xx、Content-Type 不符或超限响应一律 `cancelResponseBodySafely` 释放连接；正文有界读取防 OOM。
 * 4. 任何抓取/搜索失败都在本模块内部捕获并返回结构化 `{ ok: false, reasonCode }`，绝不向调用方抛出。
 */

import {
  assertSafeExternalUrl,
} from '../../lib/hono/_shared/url-security.js';
import {
  safeExternalFetch,
  cancelResponseBodySafely,
} from '../../lib/net/safe-fetch.js';

export const DEFAULT_INTEL_FETCH_TIMEOUT_MS = 4500;
export const DEFAULT_INTEL_SEARCH_TIMEOUT_MS = 4000;
export const MAX_PAGE_RESPONSE_BYTES = 2 * 1024 * 1024;
export const MAX_PAGE_TEXT_CHARS = 6000;

const SUPPORTED_CONTENT_TYPES = ['text/html', 'application/xhtml', 'text/plain'];

function readHeader(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') {
    return String(headers.get(name) || '').trim();
  }
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (String(key).toLowerCase() === lower) return String(value || '').trim();
  }
  return '';
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

/**
 * 纯 JS HTML 正文提取：剔除脚本/样式/头部标签与 HTML 标签，解码常见实体并压缩空白后截断。
 */
function decodeHtmlEntitiesOnce(text) {
  return String(text || '').replace(
    /&(nbsp|amp|quot|apos|lt|gt|#0?39|#\d+|#x[0-9a-fA-F]+);/gi,
    (full, entity) => {
      const lower = entity.toLowerCase();
      if (lower === 'nbsp') return ' ';
      if (lower === 'amp') return '&';
      if (lower === 'quot') return '"';
      if (lower === 'apos' || lower === '#39' || lower === '#039') return "'";
      if (lower === 'lt') return '<';
      if (lower === 'gt') return '>';
      if (lower.startsWith('#x')) {
        const code = Number.parseInt(entity.slice(2), 16);
        return Number.isInteger(code) && code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : ' ';
      }
      if (lower.startsWith('#')) {
        const code = Number(entity.slice(1));
        return Number.isInteger(code) && code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : ' ';
      }
      return full;
    }
  );
}

export function htmlToBoundedText(html, maxChars = MAX_PAGE_TEXT_CHARS) {
  const raw = String(html || '');
  if (!raw) return '';

  // 先解码实体再剔除脚本块与标签，最后把残留尖括号替换为全角，杜绝 &lt;/SOURCE&gt; 逃逸
  const decodedEntities = decodeHtmlEntitiesOnce(raw);
  const strippedBlocks = decodedEntities
    .replace(/<(script|style|noscript|svg|head|iframe)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');

  const withoutTags = strippedBlocks
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/</g, '＜')
    .replace(/>/g, '＞');

  const compacted = withoutTags
    .split('\n')
    .map((line) => line.replace(/[\t ]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .trim();

  const limit = clampInt(maxChars, MAX_PAGE_TEXT_CHARS, 200, 20000);
  return compacted.slice(0, limit);
}

/**
 * 有界读取 Response 文本（优先流式分块，超限立即 cancel，防大响应撑爆 Worker 内存）。
 */
export async function readBoundedResponseText(response, maxBytes = MAX_PAGE_RESPONSE_BYTES) {
  const body = response?.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const decoder = new TextDecoder('utf-8');
    const parts = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength) {
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            try {
              await reader.cancel('page size limit exceeded');
            } catch {
              // ignore
            }
            return { tooLarge: true, text: '' };
          }
          parts.push(decoder.decode(value, { stream: true }));
        }
      }
      parts.push(decoder.decode());
      return { tooLarge: false, text: parts.join('') };
    } finally {
      try {
        reader.releaseLock?.();
      } catch {
        // ignore
      }
    }
  }

  const text = String(await response.text());
  if (text.length > maxBytes) {
    await cancelResponseBodySafely(response);
    return { tooLarge: true, text: '' };
  }
  return { tooLarge: false, text };
}

/**
 * 安全抓取单个海外关注源页面并提取正文切片。
 */
export async function fetchIntelSourcePage({
  url,
  language = 'en',
  timeoutMs = DEFAULT_INTEL_FETCH_TIMEOUT_MS,
  maxResponseBytes = MAX_PAGE_RESPONSE_BYTES,
  maxTextChars = MAX_PAGE_TEXT_CHARS,
  fetchImpl = fetch,
} = {}) {
  let validatedUrl;
  try {
    validatedUrl = assertSafeExternalUrl(url, { allowHttp: false });
  } catch {
    return { ok: false, url: String(url || ''), reasonCode: 'UNSAFE_URL_BLOCKED' };
  }

  const canonicalUrl = validatedUrl.toString();
  const safeLang = ['en', 'ja', 'fr'].includes(language) ? language : 'en';
  const safeTimeout = clampInt(timeoutMs, DEFAULT_INTEL_FETCH_TIMEOUT_MS, 500, 15000);

  let response;
  try {
    response = await safeExternalFetch(canonicalUrl, {
      method: 'GET',
      allowHttp: false,
      rejectRedirect: true,
      timeoutMs: safeTimeout,
      maxResponseBytes,
      headers: {
        Accept: 'text/html,application/xhtml+xml;q=0.9,text/plain;q=0.5,*/*;q=0.1',
        'Accept-Language': `${safeLang};q=1.0,en;q=0.5`,
      },
      fetchImpl,
    });
  } catch (error) {
    if (error?.code === 'UPSTREAM_REDIRECT_BLOCKED') {
      return { ok: false, url: canonicalUrl, reasonCode: 'REDIRECT_BLOCKED' };
    }
    if (error?.code === 'UPSTREAM_RESPONSE_TOO_LARGE') {
      return { ok: false, url: canonicalUrl, reasonCode: 'PAGE_TOO_LARGE' };
    }
    const isTimeout =
      error?.name === 'TimeoutError' ||
      error?.name === 'AbortError' ||
      /aborted|timeout/i.test(String(error?.message || ''));
    return {
      ok: false,
      url: canonicalUrl,
      reasonCode: isTimeout ? 'FETCH_TIMEOUT' : 'FETCH_FAILED',
    };
  }

  try {
    const status = Number(response?.status || 0);
    if (!response || status < 200 || status >= 300) {
      await cancelResponseBodySafely(response);
      return {
        ok: false,
        url: canonicalUrl,
        reasonCode: status > 0 ? `HTTP_${status}` : 'FETCH_FAILED',
      };
    }

    const contentType = readHeader(response.headers, 'content-type').toLowerCase();
    if (contentType && !SUPPORTED_CONTENT_TYPES.some((ct) => contentType.includes(ct))) {
      await cancelResponseBodySafely(response);
      return { ok: false, url: canonicalUrl, reasonCode: 'UNSUPPORTED_CONTENT_TYPE' };
    }

    const bounded = await readBoundedResponseText(response, maxResponseBytes);
    if (bounded.tooLarge) {
      return { ok: false, url: canonicalUrl, reasonCode: 'PAGE_TOO_LARGE' };
    }

    const text = htmlToBoundedText(bounded.text, maxTextChars);
    if (!text) {
      return { ok: false, url: canonicalUrl, reasonCode: 'EMPTY_PAGE_CONTENT' };
    }

    return {
      ok: true,
      url: canonicalUrl,
      text,
      textLength: text.length,
    };
  } catch (error) {
    await cancelResponseBodySafely(response);
    const isTimeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    return {
      ok: false,
      url: canonicalUrl,
      reasonCode: isTimeout ? 'FETCH_TIMEOUT' : 'BODY_READ_FAILED',
    };
  }
}

/**
 * 可插拔外部搜索 Provider 适配器（默认 none 关闭；支持 brave 与 tavily）。
 * 不内置任何第三方付费密钥；所有请求均走 SSRF + manual redirect + 超时安全网关。
 */
export function createProcurementSearchProvider(env = {}, deps = {}) {
  const rawProvider = String(env?.PROCUREMENT_INTEL_SEARCH_PROVIDER || 'none')
    .trim()
    .toLowerCase();
  const provider = rawProvider === 'brave' || rawProvider === 'tavily' ? rawProvider : 'none';
  const fetchImpl = deps.fetchImpl || fetch;

  function getApiKey() {
    return String(env?.PROCUREMENT_INTEL_SEARCH_API_KEY || '').trim();
  }

  function isConfigured() {
    return provider !== 'none' && Boolean(getApiKey());
  }

  function getProviderName() {
    return provider;
  }

  async function search({ query = '', language = 'en', limit = 3 } = {}) {
    const safeLimit = clampInt(limit, 3, 1, 3);
    if (!isConfigured()) {
      return {
        attempted: false,
        ok: false,
        urls: [],
        provider,
        reasonCode: 'SEARCH_NOT_CONFIGURED',
      };
    }

    const timeoutMs = clampInt(
      deps.timeoutMs || env?.PROCUREMENT_INTEL_FETCH_TIMEOUT_MS,
      DEFAULT_INTEL_SEARCH_TIMEOUT_MS,
      500,
      10000
    );
    const safeLang = ['en', 'ja', 'fr'].includes(language) ? language : 'en';
    const apiKey = getApiKey();
    const customUrl = String(env?.PROCUREMENT_INTEL_SEARCH_API_URL || '').trim();
    const defaultEndpoint =
      provider === 'brave'
        ? 'https://api.search.brave.com/res/v1/web/search'
        : 'https://api.tavily.com/search';

    let response = null;
    try {
      let endpointStr;
      if (provider === 'brave') {
        const base = assertSafeExternalUrl(customUrl || defaultEndpoint, { allowHttp: false });
        base.searchParams.set('q', String(query || '').slice(0, 200));
        base.searchParams.set('count', String(safeLimit));
        base.searchParams.set('search_lang', safeLang);
        endpointStr = base.toString();
      } else {
        const base = assertSafeExternalUrl(customUrl || defaultEndpoint, { allowHttp: false });
        endpointStr = base.toString();
      }

      const fetchOpts =
        provider === 'brave'
          ? {
              method: 'GET',
              headers: {
                Accept: 'application/json',
                'X-Subscription-Token': apiKey,
              },
            }
          : {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${apiKey}`,
              },
              body: JSON.stringify({
                query: String(query || '').slice(0, 300),
                max_results: safeLimit,
                search_depth: 'basic',
              }),
            };

      response = await safeExternalFetch(endpointStr, {
        ...fetchOpts,
        allowHttp: false,
        rejectRedirect: true,
        timeoutMs,
        maxResponseBytes: 1024 * 1024,
        fetchImpl,
      });

      const status = Number(response?.status || 0);
      if (status < 200 || status >= 300) {
        await cancelResponseBodySafely(response);
        return {
          attempted: true,
          ok: false,
          urls: [],
          provider,
          reasonCode: `SEARCH_HTTP_${status}`,
        };
      }

      const data = await response.json();
      const rawList =
        provider === 'brave' ? data?.web?.results : Array.isArray(data?.results) ? data.results : [];
      const urlSet = new Set();
      for (const row of Array.isArray(rawList) ? rawList : []) {
        const candidate = String(row?.url || '').trim();
        if (!candidate || urlSet.has(candidate)) continue;
        try {
          assertSafeExternalUrl(candidate, { allowHttp: false });
          urlSet.add(candidate);
        } catch {
          // 跳过非 HTTPS 或内网候选 URL
        }
        if (urlSet.size >= safeLimit) break;
      }

      const urls = [...urlSet];
      return {
        attempted: true,
        ok: true,
        urls,
        provider,
        reasonCode: urls.length > 0 ? null : 'SEARCH_EMPTY',
      };
    } catch (error) {
      await cancelResponseBodySafely(response);
      if (error?.code === 'UPSTREAM_REDIRECT_BLOCKED') {
        return { attempted: true, ok: false, urls: [], provider, reasonCode: 'SEARCH_REDIRECT_BLOCKED' };
      }
      const isTimeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      return {
        attempted: true,
        ok: false,
        urls: [],
        provider,
        reasonCode: isTimeout ? 'SEARCH_TIMEOUT' : 'SEARCH_FAILED',
      };
    }
  }

  return { isConfigured, getProviderName, search };
}
