<template>
  <OverlayScaffold
    v-model="visible"
    :title="t('trash.title')"
    size="5xl"
    placement="bottom-sheet"
    :close-on-backdrop="!actionLoading"
    body-class="flex h-[70dvh] flex-col overflow-hidden !p-0"
  >
    <div class="flex h-full flex-col bg-(--bg-page)">
      <!-- 头部工具栏 -->
      <div
        class="flex h-16 shrink-0 items-center justify-between border-b border-(--border-color) px-5 sm:px-6"
      >
        <div class="flex items-center gap-3">
          <div v-if="trashItems.length > 0" class="text-sm text-(--text-muted)">
            {{ t('fileManager.totalFiles', { count: trashItems.length }) }}
          </div>
        </div>

        <div class="flex items-center gap-3">
          <!-- 批量操作 -->
          <transition name="fade">
            <div v-if="selectedIds.length > 0" class="flex items-center gap-2">
              <span class="mr-2 text-sm text-(--text-muted)">
                {{ t('fileManager.selected', { count: selectedIds.length }) }}
              </span>
              <AppButton
                v-if="canRestore"
                variant="secondary"
                size="sm"
                class="text-(--color-primary-text) hover:bg-(--color-primary-bg)"
                :loading="actionLoading"
                :disabled="loading || actionLoading"
                @click="handleRestoreSelected"
              >
                <template #icon-left>
                  <AppIcon name="arrow-path" class="size-4" />
                </template>
                {{ t('trash.restore') }}
              </AppButton>
              <AppButton
                v-if="canPermanentDelete"
                variant="danger"
                size="sm"
                :loading="actionLoading"
                :disabled="loading || actionLoading"
                @click="requestDeleteSelected"
              >
                <template #icon-left>
                  <AppIcon name="trash" class="size-4" />
                </template>
                {{ t('trash.deleteForever') }}
              </AppButton>
            </div>
          </transition>

          <!-- 清空回收站 -->
          <AppButton
            v-if="trashItems.length > 0 && canPermanentDelete"
            variant="outline"
            size="sm"
            class="group border-danger/30 text-danger hover:bg-danger/10 hover:text-danger"
            :disabled="loading || actionLoading || selectedIds.length > 0"
            @click="showEmptyConfirm = true"
          >
            <template #icon-left>
              <AppIcon
                class="size-4 transition-transform duration-300 group-hover:rotate-12"
                name="trash"
              />
            </template>
            {{ t('trash.emptyTrash') }}
          </AppButton>
        </div>
      </div>

      <!-- 主要内容区域 -->
      <div class="min-h-0 flex-1 overflow-hidden p-5 sm:p-6">
        <!-- Loading 状态 -->
        <div v-if="loading" class="flex h-full items-center justify-center">
          <AppIcon name="spinner" class="text-primary size-10 animate-spin" />
        </div>

        <!-- 权限拒绝态 -->
        <div
          v-else-if="errorCode === ErrorCode.FORBIDDEN"
          class="flex h-full items-center justify-center"
        >
          <PermissionDeniedState
            :title="t('trash.permissionDenied')"
            :description="error || t('trash.permissionDeniedDesc')"
            required-permission="files:read"
            @retry="loadTrashData()"
          />
        </div>

        <!-- 网络/服务错误态 -->
        <div v-else-if="error" class="flex h-full items-center justify-center">
          <EmptyState
            tone="danger"
            :title="t('common.operationFailed')"
            :description="error"
          >
            <template #action>
              <AppButton variant="primary" :text="t('common.retry')" @click="loadTrashData()" />
            </template>
          </EmptyState>
        </div>

        <!-- 空状态 -->
        <div
          v-else-if="trashItems.length === 0"
          class="animate-in fade-in zoom-in flex h-full flex-col items-center justify-center text-center duration-500"
        >
          <div class="relative mb-6">
            <div
              class="absolute -inset-4 rounded-full bg-(--color-success-bg) opacity-70 blur-xl"
            ></div>
            <AppIcon class="relative size-32 text-(--text-muted)/20" name="check-circle" />
          </div>
          <h3 class="mb-2 text-xl font-medium text-(--text-main)">
            {{ t('trash.empty') }}
          </h3>
          <p class="text-(--text-secondary)">{{ t('trash.emptyDesc') }}</p>
        </div>

        <!-- 文件列表 -->
        <div v-else class="h-full overflow-hidden">
          <AppTable
            :columns="columns"
            :data="trashItems"
            :row-class="getRowClass"
            :aria-label="t('trash.title')"
            table-min-width="1080px"
            table-layout="fixed"
            clickable
            @row-click="toggleSelection"
          >
            <template #header-selection>
              <AppCheckbox :checked="isAllSelected" @change="toggleSelectAll" />
            </template>
            <template #cell-selection="{ row: file }">
              <AppCheckbox v-model="selectedIds" :value="file.id" @click.stop />
            </template>
            <template #cell-name="{ row: file }">
              <div class="flex items-center gap-3">
                <!-- 图标 (Grayscale filter) -->
                <div
                  class="flex size-8 shrink-0 items-center justify-center rounded bg-(--bg-muted) text-(--text-muted) opacity-80 grayscale"
                >
                  <AppImage
                    v-if="file.type !== 'folder' && isImage(file) && (file.thumbnail || file.url)"
                    :src="file.thumbnail || file.url"
                    :alt="file.name"
                    :blurhash="file.blurhash"
                    class="size-full"
                    fit="cover"
                    rounded="sm"
                  />
                  <AppIcon v-else-if="file.type === 'folder'" class="size-5" name="folder" />
                  <AppIcon v-else class="size-5" name="document" />
                </div>
                <div class="min-w-0">
                  <div class="truncate font-medium text-(--text-main) opacity-75">
                    {{ file.name }}
                  </div>
                </div>
              </div>
            </template>
            <template #cell-originalLocation="{ row: file }">
              <span
                class="inline-block max-w-[20rem] truncate text-xs whitespace-nowrap text-(--text-secondary) opacity-75"
                :title="file.originalPath || '-'"
              >
                {{ file.originalPath || '-' }}
              </span>
            </template>
            <template #cell-size="{ row: file }">
              <span class="text-(--text-secondary) opacity-75">{{ formatSize(file.size) }}</span>
            </template>
            <template #cell-deletedAt="{ row: file }">
              <span class="text-(--text-secondary) opacity-75">{{
                formatDate(file.deletedAt)
              }}</span>
            </template>
            <template #cell-actions="{ row: file }">
              <div
                class="flex justify-end gap-2 opacity-100 transition-opacity lg:opacity-0 lg:group-hover:opacity-100 lg:group-focus-within:opacity-100"
              >
                <AppButton
                  v-if="canRestore"
                  variant="ghost"
                  size="sm"
                  icon-only
                  class="text-success hover:bg-success/10 hover:text-success"
                  :title="t('trash.restore')"
                  :aria-label="t('trash.restore')"
                  :disabled="actionLoading"
                  @click.stop="handleRestore(file)"
                >
                  <template #icon-left>
                    <AppIcon name="arrow-path" class="size-4" />
                  </template>
                </AppButton>
                <AppButton
                  v-if="canPermanentDelete"
                  variant="ghost"
                  size="sm"
                  icon-only
                  class="text-danger hover:bg-danger/10 hover:text-danger"
                  :title="t('trash.deleteForever')"
                  :aria-label="t('trash.deleteForever')"
                  :disabled="actionLoading"
                  @click.stop="requestDelete(file)"
                >
                  <template #icon-left>
                    <AppIcon name="trash" class="size-4" />
                  </template>
                </AppButton>
              </div>
            </template>
          </AppTable>
        </div>
      </div>

      <!-- 确认清空弹窗 -->
      <ConfirmDialog
        v-model="showEmptyConfirm"
        type="danger"
        :title="t('trash.confirmEmptyTitle')"
        :message="t('trash.confirmEmpty')"
        :confirm-text="t('trash.emptyTrash')"
        :loading="actionLoading"
        @confirm="handleEmptyTrash"
      />
      <ConfirmDialog
        v-model="showDeleteConfirm"
        type="danger"
        :title="t('trash.deleteForever')"
        :message="deleteConfirmMessage"
        :confirm-text="t('trash.deleteForever')"
        :loading="actionLoading"
        @confirm="handleDeleteConfirmed"
      />
    </div>

    <template #footer>
      <AppButton variant="secondary" :disabled="actionLoading" @click="visible = false">
        {{ t('common.close') }}
      </AppButton>
    </template>
  </OverlayScaffold>
</template>

<script setup>
import { ref, computed, watch } from 'vue';
import { useFileManager } from '@/composables/useFileManager';
import { useAccessControl } from '@/composables/useAccessControl';
import { useI18n } from '@/composables/useI18n';
import { normalizeTrashItem } from '@/adapters/files-ops';
import { ErrorCode } from '@/utils/error-codes';
import OverlayScaffold from '@/design-system/composed/OverlayScaffold.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
import AppCheckbox from '@/components/ui/AppCheckbox.vue';
import AppImage from '@/components/ui/AppImage.vue';
import AppTable from '@/components/ui/AppTable.vue';
import EmptyState from '@/components/ui/EmptyState.vue';
import PermissionDeniedState from '@/components/ui/PermissionDeniedState.vue';

const props = defineProps({
  modelValue: {
    type: Boolean,
    default: false,
  },
});

const emit = defineEmits(['update:modelValue', 'change']);

const visible = computed({
  get: () => props.modelValue,
  set: (value) => emit('update:modelValue', value),
});

const { t } = useI18n();
const { hasPermission, loadPermissions } = useAccessControl();
const {
  files,
  loading,
  actionLoading,
  error,
  errorCode,
  loadTrashData,
  restoreTrashItems,
  deleteTrashItems,
  emptyTrash,
  isImage,
  formatSize,
  formatDate,
} = useFileManager();

const selectedIds = ref([]);
const showEmptyConfirm = ref(false);
const showDeleteConfirm = ref(false);
const pendingDeleteIds = ref([]);
const canRestore = ref(true);
const canPermanentDelete = ref(true);

const trashItems = computed(() =>
  Array.isArray(files.value) ? files.value.map((item) => normalizeTrashItem(item)) : []
);

const isAllSelected = computed(() => {
  return trashItems.value.length > 0 && selectedIds.value.length === trashItems.value.length;
});

const deleteConfirmMessage = computed(() => {
  const base = t('trash.confirmDelete', { count: pendingDeleteIds.value.length });
  if (pendingDeleteIds.value.length > 1) {
    return base;
  }

  const [pendingId] = pendingDeleteIds.value;
  const target = trashItems.value.find((file) => file.id === pendingId);
  return target?.name ? `${base} (${target.name})` : base;
});

const syncPermissions = () => {
  loadPermissions()
    .then(() => {
      canRestore.value = hasPermission('files:write') || hasPermission('folders:write');
      canPermanentDelete.value = hasPermission('files:delete') || hasPermission('folders:delete');
    })
    .catch(() => {});
};

watch(
  () => props.modelValue,
  (isOpen) => {
    if (isOpen) {
      syncPermissions();
      loadTrashData();
      selectedIds.value = [];
    } else {
      showEmptyConfirm.value = false;
      showDeleteConfirm.value = false;
      pendingDeleteIds.value = [];
    }
  }
);

const toggleSelectAll = () => {
  if (isAllSelected.value) {
    selectedIds.value = [];
  } else {
    selectedIds.value = trashItems.value.map((f) => f.id);
  }
};

const toggleSelection = (row) => {
  const index = selectedIds.value.indexOf(row.id);
  if (index > -1) {
    selectedIds.value.splice(index, 1);
  } else {
    selectedIds.value.push(row.id);
  }
};

const getRowClass = (row) => {
  return selectedIds.value.includes(row.id) ? 'bg-(--color-primary-bg)/50' : '';
};

const columns = computed(() => [
  { key: 'selection', label: '', width: '48px' },
  { key: 'name', label: t('fileManager.table.name'), width: '280px', minWidth: '280px' },
  {
    key: 'originalLocation',
    label: t('trash.originalLocation'),
    kind: 'path',
    width: '360px',
    maxWidth: '360px',
  },
  {
    key: 'size',
    label: t('fileManager.table.size'),
    kind: 'numeric',
    width: '120px',
    maxWidth: '120px',
  },
  {
    key: 'deletedAt',
    label: t('trash.deletedAt'),
    kind: 'datetime',
    width: '160px',
    maxWidth: '160px',
  },
  { key: 'actions', label: t('fileManager.table.actions'), align: 'right', width: '120px' },
]);

const handleRestore = async (file) => {
  if (!canRestore.value || actionLoading.value) return;
  if (await restoreTrashItems([file.id])) {
    files.value = files.value.filter((f) => f.id !== file.id);
    selectedIds.value = selectedIds.value.filter((id) => id !== file.id);
    emit('change');
  }
};

const requestDelete = (file) => {
  if (!canPermanentDelete.value || actionLoading.value) return;
  pendingDeleteIds.value = [file.id];
  showDeleteConfirm.value = true;
};

const handleRestoreSelected = async () => {
  if (!canRestore.value || actionLoading.value || selectedIds.value.length === 0) return;
  const targetIds = [...selectedIds.value];
  if (await restoreTrashItems(targetIds)) {
    files.value = files.value.filter((f) => !targetIds.includes(f.id));
    selectedIds.value = [];
    emit('change');
  }
};

const requestDeleteSelected = () => {
  if (!canPermanentDelete.value || actionLoading.value) return;
  pendingDeleteIds.value = [...selectedIds.value];
  showDeleteConfirm.value = pendingDeleteIds.value.length > 0;
};

const handleDeleteConfirmed = async () => {
  if (!canPermanentDelete.value || actionLoading.value) return;
  if (pendingDeleteIds.value.length === 0) {
    showDeleteConfirm.value = false;
    return;
  }

  const targetIds = [...pendingDeleteIds.value];
  if (await deleteTrashItems(targetIds)) {
    files.value = files.value.filter((f) => !targetIds.includes(f.id));
    selectedIds.value = selectedIds.value.filter((id) => !targetIds.includes(id));
    showDeleteConfirm.value = false;
    pendingDeleteIds.value = [];
    emit('change');
  }
};

const handleEmptyTrash = async () => {
  if (!canPermanentDelete.value || actionLoading.value) return;
  if (await emptyTrash()) {
    showEmptyConfirm.value = false;
    selectedIds.value = [];
    await loadTrashData();
    emit('change');
  }
};
</script>
