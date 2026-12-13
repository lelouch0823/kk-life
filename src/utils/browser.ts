export const NEW_TAB_FEATURES = 'noopener,noreferrer';

// 允许的新标签页协议白名单
const ALLOWED_PROTOCOLS = new Set(['http:', 'https:', 'blob:']);
// 控制字符检测（拦截 java\nscript: / \x00javascript: 等利用浏览器剥离控制字符的绕过向量）
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;
// 兜底正则（当测试环境将 globalThis.URL stub 为非构造函数时使用）
const SAFE_URL_SCHEME = /^(?:https?:|blob:)/i;
const ANY_URL_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

export const isSafeNewTabUrl = (url: string): boolean => {
  if (!url || typeof url !== 'string') return false;
  if (CONTROL_CHAR_PATTERN.test(url)) return false;

  const trimmed = url.trim();
  if (!trimmed) return false;
  // 协议相对 URL（//host）来源不明确，一律拦截
  if (trimmed.startsWith('//')) return false;

  if (typeof URL === 'function') {
    try {
      const baseOrigin =
        typeof window !== 'undefined' &&
        window.location &&
        /^https?:\/\//i.test(window.location.origin)
          ? window.location.origin
          : 'https://kk-life.invalid';
      const parsed = new URL(trimmed, baseOrigin);
      return ALLOWED_PROTOCOLS.has(parsed.protocol.toLowerCase());
    } catch {
      return false;
    }
  }

  if (SAFE_URL_SCHEME.test(trimmed)) return true;
  if (ANY_URL_SCHEME.test(trimmed)) return false;
  return true;
};

const detachOpener = (openedWindow: Window | null): Window | null => {
  if (openedWindow) {
    openedWindow.opener = null;
  }
  return openedWindow;
};

export const openInNewTab = (url: string): Window | null => {
  if (!isSafeNewTabUrl(url)) {
    console.warn(`[browser] Blocked opening untrusted URL in new tab: ${url}`);
    return null;
  }
  return detachOpener(window.open(url, '_blank', NEW_TAB_FEATURES));
};

export const openWritableNewTab = (): Window | null => {
  return detachOpener(window.open('', '_blank', 'popup'));
};
