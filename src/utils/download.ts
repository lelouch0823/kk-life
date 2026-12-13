/**
 * 文件下载工具
 * ============
 *
 * 统一"fetch blob → 触发下载"链路：
 * - Content-Disposition 文件名解析（兼容 RFC 5987 `filename*=UTF-8''...` 与带引号普通名）
 * - 清理非法文件系统字符（防路径穿越/跨平台下载失败）
 * - 延迟释放 Object URL（避免 Safari / Firefox 在浏览器接管下载前同步 revoke 导致截断/失败）
 */

const BLOB_REVOKE_DELAY_MS = 1000;

function stripControlChars(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code >= 32 && code !== 127) {
      out += input[i];
    }
  }
  return out;
}

/**
 * 清理下载文件名中的非法路径与控制字符
 */
export function sanitizeDownloadFilename(name: string | null | undefined, fallback = 'download'): string {
  const cleaned = stripControlChars(String(name || ''))
    .replace(/[\\/:*?"<>|]/g, '_')
    .trim()
    .replace(/^\.+/, '');
  return cleaned || fallback;
}

/**
 * 从 Content-Disposition 解析下载文件名；解析失败返回 null
 */
export function parseContentDispositionFilename(disposition: string | null | undefined): string | null {
  if (!disposition) return null;

  // filename*=UTF-8''%E8%AE%A2%E5%8D%95.csv（RFC 5987，优先，通常用于非 ASCII）
  const extMatch = disposition.match(/filename\*=(?:UTF-8|utf-8)''([^;]+)/);
  if (extMatch?.[1]) {
    try {
      return decodeURIComponent(extMatch[1].trim());
    } catch {
      /* 编码异常时走普通 filename 分支 */
    }
  }

  // filename="orders.csv" 或 filename=orders.csv
  // [^";]+ 惰性截取到引号/分号边界，不会吞掉尾部引号
  const plainMatch = disposition.match(/filename="?([^";]+)"?/);
  return plainMatch?.[1]?.trim() || null;
}

/**
 * 用 blob 触发浏览器下载。
 * @param blob - 响应体
 * @param disposition - Content-Disposition 响应头（可为 null）
 * @param fallbackName - 解析不到文件名时的兜底名
 */
export function triggerBlobDownload(blob: Blob, disposition: string | null | undefined, fallbackName: string): string {
  const parsed = parseContentDispositionFilename(disposition);
  const filename = sanitizeDownloadFilename(parsed || fallbackName, sanitizeDownloadFilename(fallbackName, 'download'));
  const downloadUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = downloadUrl;
  link.download = filename;

  try {
    document.body.appendChild(link);
    link.click();
  } finally {
    if (link.parentNode) {
      link.parentNode.removeChild(link);
    } else if (typeof document.body.removeChild === 'function') {
      try {
        document.body.removeChild(link);
      } catch {
        /* 节点未挂载或已移除时安全忽略 */
      }
    }
    // 延迟释放 Object URL，保障 Safari / Firefox 及大文件有充足时间接管 Blob 流
    setTimeout(() => {
      try {
        URL.revokeObjectURL(downloadUrl);
      } catch {
        /* ignore */
      }
    }, BLOB_REVOKE_DELAY_MS);
  }

  return filename;
}
