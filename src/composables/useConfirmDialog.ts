import { ref } from 'vue';
import { useToast } from './useToast';
import { useI18n } from './useI18n';
import { extractErrorMessage } from '@/utils/api-helpers';

/**
 * 确认对话框状态管理 composable
 *
 * 统一管理 ConfirmDialog 的 show/title/message/type/loading/onConfirm 状态，
 * 内置防重入锁避免连击重复执行危险写操作。
 */

interface ConfirmOptions {
  title: string;
  message?: string;
  type?: string;
  onConfirm: () => Promise<void> | void;
}

interface ConfirmState {
  show: boolean;
  title: string;
  message: string;
  type: string;
  loading: boolean;
  onConfirm: () => Promise<void> | void;
}

export function useConfirmDialog() {
  const { addToast } = useToast();
  const { t } = useI18n();

  const confirmData = ref<ConfirmState>({
    show: false,
    title: '',
    message: '',
    type: 'primary',
    loading: false,
    onConfirm: async () => {},
  });

  /** 打开确认对话框（提交进行中禁止覆盖） */
  const askConfirm = (options: ConfirmOptions) => {
    if (confirmData.value.loading) return;
    confirmData.value = {
      show: true,
      title: options.title,
      message: options.message || '',
      type: options.type || 'primary',
      loading: false,
      onConfirm: options.onConfirm,
    };
  };

  /**
   * 执行确认回调（带防重入锁与 loading 状态管理）：
   * 回调抛错时兜底提示并保持弹窗打开，仅成功路径才关闭弹窗。
   */
  const handleConfirm = async () => {
    if (confirmData.value.loading) return;
    confirmData.value.loading = true;
    try {
      await confirmData.value.onConfirm();
      confirmData.value.show = false;
    } catch (e: unknown) {
      console.error('Confirm dialog action failed:', e);
      addToast({
        message: extractErrorMessage(e, t('common.operationFailed')),
        type: 'error',
      });
    } finally {
      confirmData.value.loading = false;
    }
  };

  /** 关闭确认对话框（提交中默认阻止关闭） */
  const closeConfirm = (force: boolean = false) => {
    if (confirmData.value.loading && !force) return;
    confirmData.value.show = false;
  };

  return {
    confirmData,
    askConfirm,
    handleConfirm,
    closeConfirm,
  };
}
