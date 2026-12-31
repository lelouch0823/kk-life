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
export const MAX_SEARCH_RESPONSE_BYTES = 1024 * 1024;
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

  // 顺序关键：先在原始 HTML 上去除真实脚本/样式块与标签（此时 &lt;100-200&gt; 无字面尖括号不被误删），
  // 再解码一次实体，最后把剩余尖括号统一替换为全角（绝不二次剥离标签），杜绝 &lt;/SOURCE&gt; 逃逸
  const strippedBlocks = raw
    .replace(/<(script|style|noscript|svg|head|iframe)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');

  const withoutTags = strippedBlocks
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  const withoutAngleBrackets = decodeHtmlEntitiesOnce(withoutTags)
    .replace(/</g, '＜')
    .replace(/>/g, '＞');

  const compacted = withoutAngleBrackets
    .split('\n')
    .map((line) => line.replace(/[\t ]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .trim();

  const limit = clampInt(maxChars, MAX_PAGE_TEXT_CHARS, 200, 20000);
  return compacted.slice(0, limit);
}

/**
 * 规范化 charset 标签到 Node/Workers TextDecoder 支持的标准编码，未知编码安全回退 utf-8。
 */
function normalizeCharsetLabel(rawLabel) {
  const label = String(rawLabel || '')
    .trim()
    .toLowerCase()
    .replace(/^["']|["']$/g, '');
  if (!label) return 'utf-8';
  if (label === 'utf-8' || label === 'utf8') return 'utf-8';
  if (['shift_jis', 'shift-jis', 'sjis', 'cp932', 'windows-31j'].includes(label)) return 'shift_jis';
  if (['euc-jp', 'euc_jp'].includes(label)) return 'euc-jp';
  if (['iso-8859-1', 'iso_8859-1', 'latin1', 'latin-1'].includes(label)) return 'iso-8859-1';
  if (['windows-1252', 'cp1252'].includes(label)) return 'windows-1252';
  return 'utf-8';
}

function createCharsetDecoder(charsetLabel) {
  try {
    return new TextDecoder(normalizeCharsetLabel(charsetLabel));
  } catch {
    return new TextDecoder('utf-8');
  }
}

/**
 * 按 HTTP Content-Type charset 优先、HTML 头部 meta charset 其次、默认 utf-8 解析网页编码。
 */
function resolveHtmlCharset(contentTypeHeader, byteChunks, totalBytes) {
  const headerMatch = String(contentTypeHeader || '').match(/charset\s*=\s*([^;\s,]+)/i);
  const headerLabel = headerMatch ? headerMatch[1] : '';
  if (headerLabel) return headerLabel;

  // 前 2048 字节以 latin1 读取 ASCII meta 声明，避免多字节编码干扰标签匹配
  const sniffSize = Math.min(2048, totalBytes);
  const headBytes = new Uint8Array(sniffSize);
  let offset = 0;
  for (const chunk of byteChunks) {
    if (offset >= sniffSize) break;
    const slice = chunk.subarray(0, sniffSize - offset);
    headBytes.set(slice, offset);
    offset += slice.byteLength;
  }
  let headAscii = '';
  for (let i = 0; i < headBytes.byteLength; i += 1) {
    headAscii += String.fromCharCode(headBytes[i]);
  }
  const metaMatch =
    headAscii.match(/<meta\b[^>]*\bcharset\s*=\s*["']?([A-Za-z0-9_-]+)/i) ||
    headAscii.match(/<meta\b[^>]*\bcontent\s*=\s*["'][^"']*charset\s*=\s*([A-Za-z0-9_-]+)/i);
  if (metaMatch) return metaMatch[1];
  return headerLabel || 'utf-8';
}

function decodeByteChunks(byteChunks, totalBytes, charsetLabel) {
  const decoder = createCharsetDecoder(charsetLabel);
  let out = '';
  for (const chunk of byteChunks) {
    out += decoder.decode(chunk, { stream: true });
  }
  out += decoder.decode();
  return out;
}

/**
 * 合并多个 AbortSignal（内部超时与外部请求取消），兼容不支持 AbortSignal.any 的运行时。
 */
function combineAbortSignals(signals) {
  const list = (signals || []).filter(
    (s) => s && typeof s.addEventListener === 'function'
  );
  if (list.length === 0) return undefined;
  if (list.length === 1) return list[0];
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
    return AbortSignal.any(list);
  }
  const controller = new AbortController();
  for (const s of list) {
    if (s.aborted) {
      controller.abort(s.reason);
      return controller.signal;
    }
    s.addEventListener('abort', () => controller.abort(s.reason), { once: true });
  }
  return controller.signal;
}

/**
 * 有界读取 Response 文本（流式收集有界字节块后按 charset 一次性流式解码，超限立即 cancel 防 OOM）。
 */
export async function readBoundedResponseText(
  response,
  maxBytes = MAX_PAGE_RESPONSE_BYTES,
  options = {}
) {
  const contentTypeHeader =
    options.contentType || readHeader(response?.headers, 'content-type');
  const body = response?.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks = [];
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
          chunks.push(value);
        }
      }
      const charsetLabel = resolveHtmlCharset(contentTypeHeader, chunks, totalBytes);
      return {
        tooLarge: false,
        text: decodeByteChunks(chunks, totalBytes, charsetLabel),
      };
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
  externalSignal = null,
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
      signal: combineAbortSignals([
        AbortSignal.timeout(safeTimeout),
        externalSignal,
      ]),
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

  async function search({ query = '', language = 'en', limit = 3, signal: externalSignal = null } = {}) {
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
        maxResponseBytes: MAX_SEARCH_RESPONSE_BYTES,
        signal: combineAbortSignals([
          AbortSignal.timeout(timeoutMs),
          externalSignal,
        ]),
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

      // 有界读取搜索响应（上限 1MB）后再 JSON.parse，解析失败静默降级，杜绝无界 response.json()
      const boundedJson = await readBoundedResponseText(response, MAX_SEARCH_RESPONSE_BYTES);
      if (boundedJson.tooLarge) {
        return {
          attempted: true,
          ok: false,
          urls: [],
          provider,
          reasonCode: 'SEARCH_RESPONSE_TOO_LARGE',
        };
      }
      let data;
      try {
        data = JSON.parse(boundedJson.text);
      } catch {
        return {
          attempted: true,
          ok: false,
          urls: [],
          provider,
          reasonCode: 'SEARCH_INVALID_JSON',
        };
      }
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
