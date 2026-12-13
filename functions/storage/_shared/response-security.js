/**
 * 存储上游响应安全消毒工具（CAT-10 单一真源）
 * ============================================
 *
 * 供 `S3StorageProvider` 与 `TelegramStorageProvider` 共同复用：
 * 1. 严格白名单透传响应头（绝不透传上游 `Set-Cookie`/`CORS`/私有头）；
 * 2. 移除硬编码 `public` 缓存头，默认 `private, no-store, max-age=0`（缓存策略交由边缘交付层控制）；
 * 3. 强制 `X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer` 与最小权限 CSP；
 * 4. 对 HTML/SVG/JS/XML/XSLT 等主动内容强制 `Content-Disposition: attachment` + `sandbox` CSP。
 */

const SAFE_PASSTHROUGH_RESPONSE_HEADERS = [
  'Content-Type',
  'Content-Length',
  'ETag',
  'Last-Modified',
  'Content-Range',
  'Accept-Ranges',
];

const ACTIVE_CONTENT_MIME_TYPES = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'text/xml',
  'application/xml',
  'application/javascript',
  'text/javascript',
  'application/ecmascript',
  'text/ecmascript',
  'application/xslt+xml',
  'text/xsl',
]);

export function buildSafeStorageResponseHeaders(upstreamHeaders, fallbackMimeType = null) {
  const safeHeaders = new Headers();
  if (upstreamHeaders) {
    for (const headerName of SAFE_PASSTHROUGH_RESPONSE_HEADERS) {
      const value = upstreamHeaders.get(headerName);
      if (value !== null) {
        safeHeaders.set(headerName, value);
      }
    }
  }
  if (!safeHeaders.has('Content-Type') && fallbackMimeType) {
    safeHeaders.set('Content-Type', fallbackMimeType);
  }

  safeHeaders.set('Cache-Control', 'private, no-store, max-age=0');
  safeHeaders.set('X-Content-Type-Options', 'nosniff');
  safeHeaders.set('Referrer-Policy', 'no-referrer');

  const rawContentType = safeHeaders.get('Content-Type') || '';
  const normalizedMime = rawContentType.split(';')[0].trim().toLowerCase();
  if (ACTIVE_CONTENT_MIME_TYPES.has(normalizedMime)) {
    safeHeaders.set('Content-Disposition', 'attachment');
    safeHeaders.set('Content-Security-Policy', "default-src 'none'; sandbox");
  } else {
    safeHeaders.set('Content-Security-Policy', "default-src 'none'; frame-ancestors 'self'");
  }

  return safeHeaders;
}

export function sanitizeUpstreamStorageResponse(upstreamResponse, { fallbackMimeType = null } = {}) {
  const headers = buildSafeStorageResponseHeaders(upstreamResponse?.headers, fallbackMimeType);
  if (upstreamResponse.status === 304) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(upstreamResponse.body, {
    status: upstreamResponse.status,
    headers,
  });
}
