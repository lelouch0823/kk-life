<template>
  <OverlayScaffold
    :model-value="modelValue"
    :title="t('share.management')"
    size="full"
    placement="bottom-sheet"
    body-class="flex h-[75dvh] flex-col"
    @update:model-value="close"
  >
    <!-- Content -->
    <div class="flex min-h-0 flex-1 flex-col">
      <!-- Unified AppTable -->
      <div v-if="shares.length > 0" class="min-h-0 flex-1 overflow-hidden">
        <AppTable
          :columns="columns"
          :data="shares"
          :loading="loading"
          :aria-label="t('share.management')"
          table-min-width="770px"
          class="h-full"
          table-layout="fixed"
        >
          <template #cell-name="{ row }">
            <AppTableTextStack :primary="row.name" :secondary="row.spaceName || '...'" />
          </template>
          <template #cell-code="{ row }">
            <div class="flex min-w-0 items-center gap-2">
              <AppTableCodeChip :value="row.shareToken" max-width="14rem" selectable />
              <AppButton
                variant="ghost"
                size="sm"
                icon-only
                class="text-(--text-secondary) hover:text-(--color-primary-text)"
                :aria-label="t('share.copyLink')"
                :title="t('share.copyLink')"
                @click="copyLink(row)"
              >
                <template #icon-left>
                  <AppIcon name="clipboard" class="size-4" />
                </template>
              </AppButton>
            </div>
          </template>
          <template #cell-expiresAt="{ row }">
            <span :class="getExpiryClass(row.expiresAt)">
              {{ formatExpiry(row.expiresAt, t) }}
            </span>
          </template>
          <template #cell-actions="{ row }">
            <div class="flex justify-end gap-2 pr-2">
              <AppButton
                variant="ghost"
                size="sm"
                icon-only
                class="text-(--text-secondary) hover:bg-(--bg-hover) hover:text-(--color-primary-text)"
                :aria-label="t('common.edit')"
                :title="t('common.edit')"
                @click="editShare(row)"
              >
                <template #icon-left>
                  <AppIcon name="pencil-alt" class="size-4" />
                </template>
              </AppButton>
              <AppButton
                variant="ghost"
                size="sm"
                icon-only
                class="text-danger hover:bg-danger/10"
                :aria-label="t('common.cancelShare')"
                :title="t('common.cancelShare')"
                @click="revokeShare(row)"
              >
                <template #icon-left>
                  <AppIcon name="trash" class="size-4" />
                </template>
              </AppButton>
            </div>
          </template>
        </AppTable>
      </div>
      <div
        v-else-if="!loading"
        class="flex h-full flex-1 flex-col items-center justify-center text-(--text-secondary)"
      >
        <AppIcon name="share" class="mb-3 size-12 opacity-20" />
        <p>{{ t('share.noActiveShares') }}</p>
      </div>
    </div>

    <!-- Footer / Pagination -->
    <template #footer>
      <div class="flex w-full flex-wrap items-center justify-between gap-3">
        <span class="text-secondary text-sm">{{ t('share.total', { count: total }) }}</span>
        <div class="flex items-center gap-2">
          <AppButton
            variant="secondary"
            size="sm"
            :disabled="page <= 1"
            :text="t('share.prevPage')"
            @click="page--"
          />
          <span class="text-secondary flex items-center px-2 text-sm"
            >{{ page }} / {{ totalPages }}</span
          >
          <AppButton
            variant="secondary"
            size="sm"
            :disabled="page >= totalPages"
            :text="t('share.nextPage')"
            @click="page++"
          />
        </div>
      </div>
    </template>
  </OverlayScaffold>

  <!-- Confirm Dialog -->
  <ConfirmDialog
    v-model="confirmData.show"
    :title="confirmData.title"
    :message="confirmData.message"
    :type="confirmData.type"
    :loading="confirmData.loading"
    @confirm="handleConfirm"
  />
</template>

<script setup>
import { ref, computed, watch } from 'vue';
import { useToast } from '@/composables/useToast';
import { useI18n } from '@/composables/useI18n';
import { useAuth } from '@/composables/useAuth';
import { useClipboard } from '@/composables/useClipboard';
import { formatExpiry } from '@/utils/formatters';
import { API } from '@/utils/constants';
import OverlayScaffold from '@/design-system/composed/OverlayScaffold.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
import AppTable from '@/components/ui/AppTable.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppTableCodeChip from '@/components/ui/AppTableCodeChip.vue';
import AppTableTextStack from '@/components/ui/AppTableTextStack.vue';
import { useConfirmDialog } from '@/composables/useConfirmDialog';

const props = defineProps({
  modelValue: Boolean,
});

const emit = defineEmits(['update:modelValue', 'edit']);

const { success, error } = useToast();
const { t } = useI18n();
const { authFetchJson } = useAuth();
const { copy } = useClipboard();

const loading = ref(false);
const shares = ref([]);
const page = ref(1);
const total = ref(0);
const totalPages = ref(1);

// 确认弹窗状态
const { confirmData, askConfirm, handleConfirm } = useConfirmDialog();

const columns = computed(() => [
  { key: 'name', label: t('share.table.name'), width: '240px', minWidth: '240px' },
  {
    key: 'code',
    label: t('share.table.code'),
    kind: 'identifier',
    width: '260px',
    maxWidth: '260px',
  },
  {
    key: 'expiresAt',
    label: t('share.table.expires'),
    kind: 'datetime',
    width: '160px',
    maxWidth: '160px',
  },
  {
    key: 'actions',
    label: t('common.actions'),
    align: 'right',
    width: '110px',
    maxWidth: '110px',
    nowrap: true,
  },
]);

// 翻页竞态守卫：快速连续翻页时丢弃过期响应
let sharesRequestId = 0;
const fetchShares = async () => {
  const requestId = ++sharesRequestId;
  loading.value = true;
  try {
    const res = await authFetchJson(`${API.SHARES}?page=${page.value}&limit=20`);

    if (requestId !== sharesRequestId) return;
    if (res.success) {
      shares.value = res.data;
      total.value = res.pagination?.total ?? 0;
      totalPages.value = res.pagination?.totalPages ?? 1;
    }
  } catch (_e) {
    if (requestId === sharesRequestId) {
      error(t('common.loadFailed'));
    }
  } finally {
    if (requestId === sharesRequestId) {
      loading.value = false;
    }
  }
};

// 格式化过期时间类名
const getExpiryClass = (ts) => {
  if (!ts) return 'text-success';
  if (ts < Date.now()) return 'text-danger font-medium';
  if (ts - Date.now() < 24 * 60 * 60 * 1000 * 3) return 'text-warning'; // < 3 days
  return 'text-(--text-secondary)';
};

const copyLink = async (item) => {
  const url = `${window.location.origin}${item.shareUrl}`;
  await copy(url, { successMessage: t('common.copied') });
};

const revokeShare = (item) => {
  askConfirm({
    title: t('common.confirm'),
    message: t('common.cancelShareConfirm', { name: item.name }),
    type: 'danger',
    onConfirm: async () => {
      try {
        const res = await authFetchJson(API.FOLDER_BY_ID(item.id), {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ isPublic: false, shareToken: null }),
        });

        if (res.success) {
          success(t('common.shareRevoked'));
          fetchShares();
        } else {
          error(res.message || t('common.operationFailed'));
        }
      } catch (_err) {
        // 网络异常必须反馈，否则确认框已关但分享"看起来没取消"
        error(t('common.networkError'));
      }
    },
  });
};

const editShare = (item) => {
  // We can emit event to open parent's ShareFolderModal
  // But we need the full folder object.
  // Ideally we pass the ID to parent to fetch and open.
  emit('edit', item);
};

const close = () => {
  emit('update:modelValue', false);
};

watch(
  () => props.modelValue,
  (val) => {
    if (val) {
      page.value = 1;
      fetchShares();
    }
  }
);

watch(page, fetchShares);
</script>
