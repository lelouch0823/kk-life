import { API_ENDPOINTS, resolveApiBaseUrl } from '../../config/api';
import { getStoredAccessToken, httpRequest } from '../http/client';

/**
 * 销售端短效媒体访问票据（sales_file_access）与文件预览/打开封装
 * - 解决微信小程序 <image src="/file/:id"> 无法附带 Authorization Header 的限制
 * - 票据 10 分钟有效，提前 90 秒后台续期，支持 Single-Flight 去重与登出立即销毁
 */

interface MediaTokenPayload {
  token: string;
  expiresIn: number;
  expiresAt: number;
}

const REFRESH_BUFFER_MS = 90 * 1000;

let cachedMediaToken: string | null = null;
let cachedMediaExpiresAt = 0;
let inflightFetch: Promise<string | null> | null = null;
let mediaEpoch = 0;

export function getCachedMediaToken(): string | null {
  if (!cachedMediaToken) return null;
  if (Date.now() >= cachedMediaExpiresAt) {
    cachedMediaToken = null;
    cachedMediaExpiresAt = 0;
    return null;
  }
  return cachedMediaToken;
}

export function clearMediaToken(): void {
  mediaEpoch += 1;
  cachedMediaToken = null;
  cachedMediaExpiresAt = 0;
  inflightFetch = null;
}

export async function ensureMediaToken(force = false): Promise<string | null> {
  if (!getStoredAccessToken()) {
    clearMediaToken();
    return null;
  }

  if (!force && cachedMediaToken && Date.now() + REFRESH_BUFFER_MS < cachedMediaExpiresAt) {
    return cachedMediaToken;
  }

  if (!inflightFetch) {
    const startEpoch = mediaEpoch;
    inflightFetch = httpRequest<MediaTokenPayload>({
      path: API_ENDPOINTS.salesMediaToken,
      method: 'GET',
    })
      .then((res) => {
        if (startEpoch !== mediaEpoch) return null;
        if (res.ok && res.data?.token) {
          cachedMediaToken = res.data.token;
          cachedMediaExpiresAt =
            Number(res.data.expiresAt) ||
            Date.now() + Math.max(60, Number(res.data.expiresIn || 600)) * 1000;
          return cachedMediaToken;
        }
        return cachedMediaToken;
      })
      .catch(() => cachedMediaToken)
      .finally(() => {
        inflightFetch = null;
      });
  }

  return inflightFetch;
}

export function normalizeFilePath(raw?: unknown): string {
  const val = String(raw || '').trim();
  if (!val) return '';
  if (
    val.startsWith('http://') ||
    val.startsWith('https://') ||
    val.startsWith('wxfile://') ||
    val.startsWith('data:')
  ) {
    return val;
  }
  if (val.startsWith('/file/')) {
    return val;
  }
  return `/file/${val.replace(/^\/+/, '')}`;
}

export function resolveMediaUrl(raw?: unknown, explicitToken?: string | null): string {
  const normalized = normalizeFilePath(raw);
  if (!normalized) return '';
  if (normalized.startsWith('wxfile://') || normalized.startsWith('data:')) {
    return normalized;
  }

  const base = resolveApiBaseUrl();
  const isLocalFileRoute =
    normalized.startsWith('/file/') || normalized.startsWith(`${base}/file/`);

  const absolute = normalized.startsWith('/file/') ? `${base}${normalized}` : normalized;
  if (!isLocalFileRoute) {
    return absolute;
  }

  const token = explicitToken !== undefined ? explicitToken : getCachedMediaToken();
  if (!token || absolute.includes('access=')) {
    return absolute;
  }
  const sep = absolute.includes('?') ? '&' : '?';
  return `${absolute}${sep}access=${encodeURIComponent(token)}`;
}

export async function previewProtectedImages(
  rawUrls: Array<string | null | undefined>,
  currentIndex = 0
): Promise<void> {
  await ensureMediaToken();
  const urls = rawUrls
    .map((u) => resolveMediaUrl(u))
    .filter((u): u is string => Boolean(u));
  if (urls.length === 0) return;

  const safeIdx = Math.min(Math.max(0, currentIndex), urls.length - 1);
  wx.previewImage({
    urls,
    current: urls[safeIdx],
  });
}

export async function openProtectedDocument(
  rawUrl: string,
  fileName?: string
): Promise<boolean> {
  await ensureMediaToken();
  const url = resolveMediaUrl(rawUrl);
  if (!url) return false;

  const token = getStoredAccessToken();
  wx.showLoading({ title: '正在加载文档…', mask: true });

  return new Promise((resolve) => {
    wx.downloadFile({
      url,
      header: token ? { Authorization: `Bearer ${token}` } : {},
      success: (res) => {
        wx.hideLoading();
        if (res.statusCode !== 200 || !res.tempFilePath) {
          wx.showToast({ title: '文档下载失败', icon: 'none' });
          resolve(false);
          return;
        }
        const extMatch = /\.([a-zA-Z0-9]+)$/.exec(String(fileName || ''));
        const fileType = extMatch ? extMatch[1].toLowerCase() : undefined;
        wx.openDocument({
          filePath: res.tempFilePath,
          fileType: fileType as WechatMiniprogram.OpenDocumentOption['fileType'],
          showMenu: true,
          success: () => resolve(true),
          fail: () => {
            wx.showToast({ title: '当前格式暂不支持预览', icon: 'none' });
            resolve(false);
          },
        });
      },
      fail: () => {
        wx.hideLoading();
        wx.showToast({ title: '文档下载失败，请稍后重试', icon: 'none' });
        resolve(false);
      },
    });
  });
}
