/**
 * 文件下载工具
 * ============
 *
 * 统一"fetch blob → 触发下载"链路：
 * - Content-Disposition 文件名解析（此前各处手写 `/filename="?(.+)"/`，
 *   贪婪 `(.+)` 会把后端 `filename="orders.csv"` 的**尾部引号**一起吃进
 *   文件名，实际下载的文件是 `orders.csv"`）
 * - 兼容 RFC 5987 `filename*=UTF-8''...` 编码形式并 decodeURIComponent
 */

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
  const filename = parseContentDispositionFilename(disposition) || fallbackName;
  const downloadUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = downloadUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(downloadUrl);
  return filename;
}
