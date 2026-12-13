import { ref } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useToast } from '@/composables/useToast';
import { useAuth } from '@/composables/useAuth';
import { useAppRefreshBus } from '@/composables/useAppRefreshBus';
import { extractErrorMessage } from '@/utils/api-helpers';

export interface SettingBatchEntry {
  key: string;
  value: unknown;
  category?: string;
}

export interface SettingsBatchSaveResult {
  ok: boolean;
  error?: string;
  count?: number;
}

/**
 * 批量保存设置的 composable：
 * - 内置防重入锁（saving 期间忽略并发提交）
 * - 返回结构化 `{ ok, error, count }`，供调用方按结果刷新基线/清理脏态
 * - 保存成功后发布 `'settings'` 域刷新事件
 */
export function useSettingsBatchSave(onSuccess?: () => void) {
  const { t } = useI18n();
  const { addToast } = useToast();
  const { authFetch } = useAuth();
  const { publishDomainRefresh } = useAppRefreshBus();
  const saving = ref(false);

  async function saveSettings(
    settingsArray: SettingBatchEntry[]
  ): Promise<SettingsBatchSaveResult> {
    if (saving.value) {
      return { ok: false, error: 'already_saving' };
    }

    saving.value = true;
    try {
      const res = await authFetch('/api/manage/settings/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: settingsArray }),
      });
      const json = await res.json();
      if (json.success) {
        addToast({
          message: t('settings.success', 'Settings saved successfully'),
          type: 'success',
        });
        onSuccess?.();
        publishDomainRefresh('settings');
        return { ok: true, count: settingsArray.length };
      }
      const message = json.error || json.message || t('settings.saveFailed', 'Save failed');
      addToast({ type: 'error', message });
      return { ok: false, error: message };
    } catch (err) {
      const message = extractErrorMessage(err, t('settings.saveFailed', 'Save failed'));
      addToast({ type: 'error', message });
      return { ok: false, error: message };
    } finally {
      saving.value = false;
    }
  }

  return { saving, saveSettings };
}
