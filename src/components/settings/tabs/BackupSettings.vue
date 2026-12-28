<template>
  <div class="space-y-6">
    <SettingsSection
      hide-header
      :title="t('settings.backup.title', 'System Backups')"
      :description="
        t(
          'settings.backup.description',
          'Create and download full system backups including database and stored files.'
        )
      "
      icon="cloud-arrow-up"
    >
      <template #action>
        <AppButton :disabled="creating" variant="primary" :loading="creating" @click="createBackup">
          <template v-if="!creating" #icon-left>
            <AppIcon name="plus" class="size-4" />
          </template>
          {{
            creating
              ? t('settings.backup.creating', 'Creating...')
              : t('settings.backup.create', 'Create Backup')
          }}
        </AppButton>
      </template>

      <div
        v-if="loadError"
        role="alert"
        class="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-danger/30 bg-(--color-danger-bg) px-4 py-3 text-sm text-(--color-danger-text)"
      >
        <span>{{ loadError }}</span>
        <AppButton variant="white" size="sm" @click="fetchBackups">
          {{ t('common.retry', 'Retry') }}
        </AppButton>
      </div>

      <div
        v-if="!canRestoreBackup"
        data-testid="backup-settings-owner-only-banner"
        class="mb-4 flex items-start gap-2 rounded-xl border border-(--border-color) bg-(--bg-muted)/60 px-4 py-3 text-xs text-(--text-secondary)"
      >
        <AppIcon name="information-circle" class="mt-0.5 size-4 shrink-0 text-(--text-muted)" />
        <span>
          {{
            t(
              'settings.backup.restoreOwnerOnlyHint',
              '仅系统主理人可执行备份恢复；普通超级管理员仍可执行创建、校验、试运行与下载。'
            )
          }}
        </span>
      </div>

      <!-- Backup List -->
      <div class="overflow-hidden rounded-lg border border-(--border-color)">
        <AppTable
          :columns="columns"
          :data="backups"
          :loading="loading"
          :aria-label="t('settings.backup.title')"
          :empty-text="t('settings.backup.empty', 'No backups found')"
          table-layout="fixed"
          table-min-width="680px"
          no-border
          :fill-sparse-space="false"
          :min-rows="4"
        >
          <template #cell-name="{ row: backup }">
            <div class="flex min-w-0 items-center gap-3 font-medium text-(--text-main)">
              <AppIcon
                name="document"
                class="group-hover:text-primary size-5 text-(--text-muted) transition-colors"
              />
              <span class="truncate" :title="backup.name">{{ backup.name }}</span>
            </div>
          </template>
          <template #cell-size="{ row: backup }">
            <span class="font-mono text-xs text-(--text-secondary)">{{
              formatSize(backup.size)
            }}</span>
          </template>
          <template #cell-date="{ row: backup }">
            <span class="text-(--text-secondary)">{{ formatDate(backup.uploadedAt) }}</span>
          </template>
          <template #cell-actions="{ row: backup }">
            <div class="flex flex-wrap justify-end gap-2 pr-2">
              <AppButton variant="secondary" size="sm" @click="handleValidateBackup(backup)">
                {{ t('settings.backup.validate', 'Validate') }}
              </AppButton>
              <AppButton variant="secondary" size="sm" @click="handleDryRunBackup(backup)">
                {{ t('settings.backup.dryRun', 'Dry Run') }}
              </AppButton>
              <AppButton
                v-if="canRestoreBackup"
                variant="danger"
                size="sm"
                data-testid="backup-row-restore-btn"
                @click="openRestoreDialog(backup)"
              >
                {{ t('common.restore', 'Restore') }}
              </AppButton>
              <AppButton
                variant="white"
                size="sm"
                :loading="downloadingName === backup.name"
                :disabled="downloadingName === backup.name"
                @click="downloadBackup(backup)"
              >
                <template v-if="downloadingName !== backup.name" #icon-left>
                  <AppIcon name="arrow-down-tray" class="size-3.5" />
                </template>
                {{ t('common.download', 'Download') }}
              </AppButton>
            </div>
          </template>
        </AppTable>
      </div>
    </SettingsSection>

    <BackupRestoreDialog
      v-model="restoreDialogVisible"
      :backup="selectedBackup"
      :result="restoreResult"
      :loading="restoreLoading"
      :active-action="activeRestoreAction"
      :can-restore="canRestoreBackup"
      @validate="handleValidateBackup()"
      @dry-run="handleDryRunBackup()"
      @restore="handleRestoreBackup()"
    />
  </div>
</template>

<script setup>
import { ref, onMounted, onUnmounted, computed } from 'vue';
import SettingsSection from '../SettingsSection.vue';
import BackupRestoreDialog from '@/components/settings/backup/BackupRestoreDialog.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppTable from '@/components/ui/AppTable.vue';
import { useI18n } from '@/composables/useI18n';
import { useToast } from '@/composables/useToast';
import { useAuth } from '@/composables/useAuth';
import { extractErrorMessage } from '@/utils/api-helpers';
import { isAbortError } from '@/utils/app-error';
import { HTTP_TIMEOUT } from '@/utils/http-core';
import { triggerBlobDownload } from '@/utils/download';
import { formatSize, formatDate } from '@/utils/formatters';

const { t } = useI18n();
const { addToast } = useToast();
const { authFetch, isOwner } = useAuth();
const canRestoreBackup = computed(() => Boolean(isOwner?.value));

const backups = ref([]);
const loading = ref(true);
const loadError = ref('');
const creating = ref(false);
const downloadingName = ref('');
const selectedBackup = ref(null);
const restoreDialogVisible = ref(false);
const restoreResult = ref(null);
const restoreLoading = ref(false);
const activeRestoreAction = ref(null);

let restoreActionSeq = 0;
const lifecycleAbortController = typeof AbortController !== 'undefined' ? new AbortController() : null;
const lifecycleSignal = lifecycleAbortController?.signal;

const columns = computed(() => [
  {
    key: 'name',
    label: t('settings.backup.filename', 'Filename'),
    width: '34%',
  },
  {
    key: 'size',
    label: t('settings.backup.size', 'Size'),
    kind: 'numeric',
    width: '12%',
  },
  {
    key: 'date',
    label: t('settings.backup.date', 'Date'),
    kind: 'datetime',
    width: '20%',
  },
  {
    key: 'actions',
    label: t('common.actions', 'Actions'),
    align: 'right',
    width: '34%',
    nowrap: true,
  },
]);

const fetchBackups = async () => {
  loadError.value = '';
  try {
    loading.value = true;
    const res = await authFetch(
      '/api/manage/backups',
      lifecycleSignal ? { signal: lifecycleSignal } : undefined
    );
    const json = await res.json();
    if (lifecycleSignal?.aborted) return;
    if (json.success) {
      backups.value = json.data || [];
    } else {
      const msg = json.error || t('settings.backup.loadFailed');
      loadError.value = msg;
      addToast({ type: 'error', message: msg });
    }
  } catch (err) {
    if (isAbortError(err) || lifecycleSignal?.aborted) return;
    const msg = extractErrorMessage(err, t('settings.backup.loadFailed'));
    loadError.value = msg;
    addToast({ type: 'error', message: msg });
  } finally {
    loading.value = false;
  }
};

const createBackup = async () => {
  if (creating.value) return;
  try {
    creating.value = true;
    const res = await authFetch('/api/manage/backups', {
      method: 'POST',
      timeout: HTTP_TIMEOUT.LONG_OPERATION,
      ...(lifecycleSignal ? { signal: lifecycleSignal } : {}),
    });
    const json = await res.json();
    if (lifecycleSignal?.aborted) return;

    if (json.success) {
      addToast({ type: 'success', message: t('settings.backup.createSuccess') });
      await fetchBackups();
    } else {
      addToast({ type: 'error', message: json.error || t('settings.backup.createFailed') });
    }
  } catch (err) {
    if (isAbortError(err) || lifecycleSignal?.aborted) return;
    addToast({
      type: 'error',
      message: extractErrorMessage(err, t('settings.backup.createFailed')),
    });
  } finally {
    creating.value = false;
  }
};

const executeRestoreAction = async (action, backup = selectedBackup.value) => {
  if (!backup?.name) return;

  const seq = ++restoreActionSeq;
  selectedBackup.value = backup;
  restoreDialogVisible.value = true;

  try {
    restoreLoading.value = true;
    activeRestoreAction.value = action;
    const endpoint = `/api/manage/backups/${encodeURIComponent(backup.name)}/${action}`;
    const res = await authFetch(endpoint, {
      method: 'POST',
      timeout: HTTP_TIMEOUT.LONG_OPERATION,
      ...(lifecycleSignal ? { signal: lifecycleSignal } : {}),
    });
    const json = await res.json();
    if (seq !== restoreActionSeq || lifecycleSignal?.aborted) return;

    if (json.success) {
      restoreResult.value = json.data;
      if (action === 'restore') {
        addToast({ type: 'success', message: t('settings.backup.restoreSuccess') });
        await fetchBackups();
      }
    } else {
      addToast({
        type: 'error',
        message: json.error || t('settings.backup.restoreFailed', 'Backup restore failed'),
      });
    }
  } catch (err) {
    if (seq !== restoreActionSeq || isAbortError(err) || lifecycleSignal?.aborted) return;
    addToast({
      type: 'error',
      message: extractErrorMessage(err, t('settings.backup.restoreFailed', 'Backup restore failed')),
    });
  } finally {
    if (seq === restoreActionSeq) {
      restoreLoading.value = false;
      activeRestoreAction.value = null;
    }
  }
};

const openRestoreDialog = async (backup) => {
  selectedBackup.value = backup;
  restoreResult.value = null;
  restoreDialogVisible.value = true;
  await executeRestoreAction('validate', backup);
};

const handleValidateBackup = async (backup = selectedBackup.value) => {
  await executeRestoreAction('validate', backup);
};

const handleDryRunBackup = async (backup = selectedBackup.value) => {
  await executeRestoreAction('dry-run', backup);
};

const handleRestoreBackup = async (backup = selectedBackup.value) => {
  if (!canRestoreBackup.value) return;
  await executeRestoreAction('restore', backup);
};

const downloadBackup = async (backup) => {
  if (!backup?.name || downloadingName.value === backup.name) return;
  downloadingName.value = backup.name;
  try {
    const res = await authFetch(`/api/manage/backups/${encodeURIComponent(backup.name)}`, {
      timeout: HTTP_TIMEOUT.STREAM,
      ...(lifecycleSignal ? { signal: lifecycleSignal } : {}),
    });
    const blob = await res.blob();
    if (lifecycleSignal?.aborted) return;
    triggerBlobDownload(blob, res.headers?.get?.('Content-Disposition'), backup.name);
  } catch (err) {
    if (isAbortError(err) || lifecycleSignal?.aborted) return;
    addToast({ type: 'error', message: extractErrorMessage(err, t('common.operationFailed')) });
  } finally {
    if (downloadingName.value === backup.name) {
      downloadingName.value = '';
    }
  }
};

onMounted(() => {
  fetchBackups();
});

onUnmounted(() => {
  restoreActionSeq += 1;
  lifecycleAbortController?.abort();
});
</script>
