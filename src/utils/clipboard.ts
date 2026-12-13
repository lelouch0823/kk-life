/**
 * 异步剪贴板写入工具（含同步 execCommand 焦点保护降级，兼容受限 WebView 与非 HTTPS 本地调测）
 */
export interface CopyClipboardOptions {
  /** 是否保留首尾空白（默认 false 沿用旧行为做 trim） */
  preserveWhitespace?: boolean;
  /** Clipboard API 明确拒绝时是否尝试 execCommand 降级（默认 true） */
  fallbackOnClipboardError?: boolean;
}

export async function copyTextToClipboard(
  rawText: string,
  options: CopyClipboardOptions = {}
): Promise<boolean> {
  const { preserveWhitespace = false, fallbackOnClipboardError = true } = options;
  const text = preserveWhitespace ? String(rawText ?? '') : String(rawText ?? '').trim();
  if (!text || typeof document === 'undefined') return false;

  const hasModernClipboard =
    typeof navigator !== 'undefined' &&
    Boolean(navigator.clipboard?.writeText) &&
    (typeof window === 'undefined' || window.isSecureContext !== false);

  if (hasModernClipboard) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      if (!fallbackOnClipboardError) {
        return false;
      }
      // 继续尝试同步 textarea 降级
    }
  }

  const previousFocus = document.activeElement as HTMLElement | null;
  const field = document.createElement('textarea');
  field.value = text;
  field.setAttribute('readonly', '');
  field.style.cssText = 'position:fixed;inset-block-start:0;opacity:0;pointer-events:none';
  document.body.appendChild(field);
  field.focus();
  field.select();
  try {
    return Boolean(typeof document.execCommand === 'function' && document.execCommand('copy'));
  } catch {
    return false;
  } finally {
    if (field.parentNode) {
      field.parentNode.removeChild(field);
    }
    try {
      previousFocus?.focus?.({ preventScroll: true });
    } catch {
      previousFocus?.focus?.();
    }
  }
}
