/**
 * 异步剪贴板写入工具（含同步 execCommand 焦点保护降级，兼容受限 WebView 与非 HTTPS 本地调测）
 */
export async function copyTextToClipboard(rawText: string): Promise<boolean> {
  const text = String(rawText ?? '').trim();
  if (!text || typeof document === 'undefined') return false;

  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 继续尝试同步 textarea 降级
  }

  const previousFocus = document.activeElement as HTMLElement | null;
  const field = document.createElement('textarea');
  field.value = text;
  field.setAttribute('readonly', '');
  field.style.cssText = 'position:fixed;inset-block-start:0;opacity:0;pointer-events:none';
  document.body.append(field);
  field.select();
  try {
    return Boolean(document.execCommand('copy'));
  } catch {
    return false;
  } finally {
    field.remove();
    try {
      previousFocus?.focus?.({ preventScroll: true });
    } catch {
      previousFocus?.focus?.();
    }
  }
}
