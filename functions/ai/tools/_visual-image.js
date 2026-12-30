/**
 * 以图搜图共享图片字节加载器（管理端与销售端共用同一 H2 安全防线）
 * - data:image 仅放行 jpeg/jpg/png/webp base64 并做体积预检
 * - https 出站强制 SSRF 校验、Content-Type image/* 校验、Content-Length 预检
 * - chunked 流按 getReader 逐块累计字节，超限立即 reader.cancel()；所有早退统一 cancel 响应体
 */
import { resolveVisualSearchConfig } from '../../services/visual-search/config.js';
import {
  assertSafeExternalUrl,
  buildSafeExternalFetchOptions,
} from '../../lib/hono/_shared/url-security.js';

export function resolveVisualSearchMaxBytes(env = {}) {
  const config = resolveVisualSearchConfig(env);
  const parsedMaxBytes = Number(config?.maxImageBytes);
  return Number.isFinite(parsedMaxBytes) && parsedMaxBytes > 0
    ? Math.min(Math.floor(parsedMaxBytes), 20 * 1024 * 1024)
    : 4 * 1024 * 1024;
}

async function cancelBodyQuietly(body) {
  if (!body || typeof body.cancel !== 'function') return;
  try {
    await body.cancel();
  } catch {
    // 已锁定或已关闭的流取消失败可忽略
  }
}

/**
 * @returns {Promise<{ imageBytes: Uint8Array|null, message: string|null }>}
 */
export async function loadVisualSearchImageBytes(rawImageUrlInput, maxBytes) {
  const rawImageUrl = String(rawImageUrlInput || '').trim();
  if (!rawImageUrl) {
    return {
      imageBytes: null,
      message: '当前消息未包含可用于以图搜图的图片，请提示用户上传商品图片。',
    };
  }
  const sizeLimitMessage = `图片体积超过上限 (${Math.round(maxBytes / 1024)} KB)`;

  let imageBytes = null;
  try {
    if (/^data:image\/(jpeg|jpg|png|webp);base64,/i.test(rawImageUrl)) {
      const commaIdx = rawImageUrl.indexOf(',');
      const b64 = rawImageUrl.slice(commaIdx + 1).replace(/\s+/g, '');
      if (b64.length > maxBytes * 2 || b64.length === 0) {
        return { imageBytes: null, message: sizeLimitMessage };
      }
      const binary = atob(b64);
      imageBytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        imageBytes[i] = binary.charCodeAt(i);
      }
    } else if (/^https:\/\//i.test(rawImageUrl)) {
      assertSafeExternalUrl(rawImageUrl, { allowHttp: false });
      const response = await fetch(
        rawImageUrl,
        buildSafeExternalFetchOptions({ timeoutMs: 8000, method: 'GET' })
      );
      if (!response.ok) {
        await cancelBodyQuietly(response.body);
        return {
          imageBytes: null,
          message: `图片拉取失败（HTTP ${response.status}），请重新上传图片。`,
        };
      }
      const contentType = String(response.headers.get('content-type') || '')
        .trim()
        .toLowerCase();
      if (!contentType.startsWith('image/')) {
        await cancelBodyQuietly(response.body);
        return {
          imageBytes: null,
          message: '图片链接返回的内容不是有效图片，请上传 JPG/PNG/WebP 图片。',
        };
      }
      const contentLength = Number(response.headers.get('content-length') || 0);
      if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        await cancelBodyQuietly(response.body);
        return { imageBytes: null, message: sizeLimitMessage };
      }
      if (response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader();
        const chunks = [];
        let totalBytes = 0;
        let completedNormally = false;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) {
              completedNormally = true;
              break;
            }
            if (!value || value.byteLength === 0) continue;
            totalBytes += value.byteLength;
            if (totalBytes > maxBytes) {
              return { imageBytes: null, message: sizeLimitMessage };
            }
            chunks.push(value);
          }
        } finally {
          if (!completedNormally) {
            try {
              await reader.cancel();
            } catch {
              // 忽略流已关闭或取消异常
            }
          }
          try {
            reader.releaseLock?.();
          } catch {
            // 忽略 releaseLock 异常
          }
        }
        if (totalBytes === 0) {
          return { imageBytes: null, message: '图片内容为空，请重新上传。' };
        }
        imageBytes = new Uint8Array(totalBytes);
        let writeOffset = 0;
        for (const chunk of chunks) {
          imageBytes.set(chunk, writeOffset);
          writeOffset += chunk.byteLength;
        }
      } else {
        const buf = await response.arrayBuffer();
        if (buf.byteLength > maxBytes) {
          return { imageBytes: null, message: sizeLimitMessage };
        }
        imageBytes = new Uint8Array(buf);
      }
    } else {
      return {
        imageBytes: null,
        message: '仅支持本轮上传的图片（data:image）或安全的 https 图片链接。',
      };
    }
  } catch {
    return {
      imageBytes: null,
      message: '图片解析或下载失败，请重新上传 JPG/PNG/WebP 图片。',
    };
  }

  if (!imageBytes || imageBytes.byteLength === 0) {
    return { imageBytes: null, message: '图片内容为空，请重新上传。' };
  }
  return { imageBytes, message: null };
}
