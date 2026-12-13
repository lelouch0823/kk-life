import { useToast } from './useToast';
import { useI18n } from './useI18n';
import { copyTextToClipboard } from '@/utils/clipboard';

interface CopyOptions {
  successMessage?: string;
  errorMessage?: string;
  showToast?: boolean;
}

interface CopyShareLinkOptions {
  successMessage?: string;
}

/**
 * 剪贴板操作 Composable（底层统一复用 src/utils/clipboard.ts，消除重复实现并具备焦点恢复保护）
 */
export function useClipboard() {
  const { addToast } = useToast();
  const { t } = useI18n();

  /**
   * 复制文本到剪贴板
   */
  const copy = async (text: string, options: CopyOptions = {}): Promise<boolean> => {
    const {
      successMessage = t('common.copied'),
      errorMessage = t('common.copyFailed'),
      showToast = true,
    } = options;

    try {
      const ok = await copyTextToClipboard(text, {
        preserveWhitespace: true,
        fallbackOnClipboardError: false,
      });

      if (!ok) {
        if (showToast) {
          addToast({ message: errorMessage, type: 'error' });
        }
        return false;
      }

      if (showToast) {
        addToast({ message: successMessage, type: 'success' });
      }
      return true;
    } catch (err: unknown) {
      console.error('Copy to clipboard failed:', err);
      if (showToast) {
        addToast({ message: errorMessage, type: 'error' });
      }
      return false;
    }
  };

  /**
   * 从剪贴板读取文本
   */
  const paste = async (): Promise<string | null> => {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        return await navigator.clipboard.readText();
      }
      return null;
    } catch (err: unknown) {
      console.error('Paste from clipboard failed:', err);
      return null;
    }
  };

  /**
   * 复制分享链接到剪贴板
   */
  const copyShareLink = async (
    path: string,
    options: CopyShareLinkOptions = {}
  ): Promise<boolean> => {
    if (!path) {
      addToast({ message: t('common.copyFailed'), type: 'error' });
      return false;
    }
    const url = path.startsWith('http') ? path : `${window.location.origin}${path}`;
    return copy(url, {
      successMessage: options.successMessage || t('share.linkCopied'),
      ...options,
    });
  };

  return {
    copy,
    paste,
    copyShareLink,
  };
}
