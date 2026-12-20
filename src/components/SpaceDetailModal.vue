<template>
  <OverlayScaffold
    :model-value="true"
    size="3xl"
    placement="bottom-sheet"
    body-class="flex h-[75dvh] flex-col overflow-hidden !p-0"
    @update:model-value="$emit('close')"
  >
    <!-- Custom Header -->
    <template #header="{ titleId }">
      <div class="flex min-w-0 items-center gap-3">
        <div class="min-w-0">
          <div class="flex items-center gap-2">
            <h2
              :id="titleId"
              class="max-w-[16rem] truncate text-lg font-semibold text-(--text-main) sm:max-w-[26rem]"
              :title="spaceData?.name || t('spaceManager.detailTitle')"
            >
              {{ spaceData?.name || t('spaceManager.detailTitle') }}
            </h2>
            <StatusBadge v-if="spaceData?.isPublic" variant="success" dot>
              {{ t('spaceManager.publicOn') }}
            </StatusBadge>
            <StatusBadge v-else variant="default" dot>
              {{ t('spaceManager.publicOff') }}
            </StatusBadge>
          </div>
          <p class="mt-0.5 text-sm text-(--text-secondary)">
            {{ getTemplateLabel(spaceData?.template) }} ·
            {{ t('fileManager.totalFiles', { count: spaceData?.files?.length || 0 }) }}
          </p>
        </div>
      </div>
    </template>

    <!-- Content -->
    <div class="flex min-h-0 flex-1 flex-col overflow-hidden">
      <!-- Tabs Header：标准 WAI-ARIA AppTabs 原语（支持 Left/Right/Home/End 与平滑指示条） -->
      <AppTabs
        v-model="activeTab"
        :tabs="spaceTabs"
        :aria-label="t('spaceManager.tabs.files')"
        class="shrink-0 bg-(--bg-card) px-5 sm:px-6"
      />

      <!-- CONTENT: SUBSPACES (for collection template) -->
      <SubspaceList
        v-if="activeTab === 'files' && isCollectionTemplate"
        :space-id="props.space.id"
        :can-manage="props.canManage"
        @open-subspace="openSubspaceDetail"
        @updated="onSubspaceUpdated"
      />

      <!-- CONTENT: FILES (for non-collection templates) -->
      <SpaceFilesTab
        v-else-if="activeTab === 'files'"
        :files="spaceData?.files"
        :cover-file-id="spaceData?.coverFileId"
        :can-manage="props.canManage"
        @add-files="showFileSelector = true"
        @set-cover="setCover"
        @remove="removeFile"
      />

      <!-- CONTENT: SETTINGS -->
      <SpaceSettingsTab
        v-show="activeTab === 'settings'"
        :is-public="spaceData?.isPublic"
        :share-url="shareUrl"
        :view-count="spaceData?.viewCount"
        :publishing="publishing"
        :share-mode="spaceData?.shareMode || 'none'"
        :shared-salespersons="spaceData?.sharedSalespersons || []"
        :can-manage="props.canManage"
        @publish="publishSpace"
        @unpublish="unpublishSpace"
        @update-share-settings="handleUpdateShareSettings"
      />

      <!-- CONTENT: ANALYTICS -->
      <div v-show="activeTab === 'analytics'" class="flex-1 overflow-y-auto p-6">
        <SpaceAnalytics v-if="activeTab === 'analytics'" :space-id="space.id" />
      </div>
    </div>

    <!-- Footer：统一左次要 secondary、右主操作 primary 秩序 -->
    <template #footer>
      <AppButton variant="secondary" @click="$emit('close')">
        {{ t('spaceManager.close') }}
      </AppButton>
      <AppButton variant="primary" @click="openPreview">
        {{ t('spaceManager.preview') }}
      </AppButton>
    </template>

    <!-- 文件选择器 -->
    <FileSelector
      v-if="showFileSelector && props.canManage"
      @close="showFileSelector = false"
      @select="addFiles"
    />
  </OverlayScaffold>

    <!-- 移除文件确认：与 SpaceProductEditor 的交互保持一致 -->
    <ConfirmDialog
      v-model="showRemoveFileConfirm"
      type="warning"
      :title="t('common.confirm')"
      :message="t('spaceManager.removeFileConfirm')"
      :confirm-text="t('common.confirm')"
      :cancel-text="t('common.cancel')"
      :loading="removingFile"
      @confirm="confirmRemoveFile"
    />
</template>

<script setup>
import { ref, computed, onMounted, onUnmounted, watch } from 'vue';
import { useSpaces } from '@/composables/useSpaces';
import { useToast } from '@/composables/useToast';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
import { useI18n } from '@/composables/useI18n';

// Components
import FileSelector from '@/components/FileSelector.vue';
import SpaceAnalytics from './SpaceAnalytics.vue';
import SubspaceList from '@/components/SubspaceList.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppTabs from '@/components/ui/AppTabs.vue';
import OverlayScaffold from '@/design-system/composed/OverlayScaffold.vue';
import StatusBadge from '@/components/ui/StatusBadge.vue';
import SpaceFilesTab from './space/SpaceFilesTab.vue';
import SpaceSettingsTab from './space/SpaceSettingsTab.vue';
import { openInNewTab } from '@/utils/browser';
import { formatReadableLabel } from '@/utils/event-display';

const props = defineProps({
  space: { type: Object, required: true },
  canManage: { type: Boolean, default: false },
});

const emit = defineEmits(['close', 'updated', 'openSubspace']);

const { loadSpace, updateSpace, addFilesToSpace, removeFilesFromSpace } = useSpaces();
const { addToast } = useToast();
const { t } = useI18n();

const spaceData = ref(null);
const showFileSelector = ref(false);
const activeTab = ref('files');

const isCollectionTemplate = computed(() => spaceData.value?.template === 'collection');

const spaceTabs = computed(() => [
  {
    value: 'files',
    label: isCollectionTemplate.value
      ? t('spaceManager.tabs.subspaces')
      : t('spaceManager.tabs.files'),
  },
  { value: 'settings', label: t('spaceManager.tabs.settings') },
  { value: 'analytics', label: t('spaceManager.tabs.analytics') },
]);
const publishing = ref(false);
let loadRequestId = 0;

const getTemplateLabel = (key) => {
  const labels = {
    gallery: t('spaceManager.templates.gallery'),
    product: t('spaceManager.templates.product'),
    portfolio: t('spaceManager.templates.portfolio'),
    document: t('spaceManager.templates.document'),
    collection: t('spaceManager.templates.collection'),
    custom: t('spaceManager.templates.custom'),
  };
  return labels[key] || formatReadableLabel(key);
};

const shareUrl = computed(() => {
  if (!spaceData.value?.shareToken) return '';
  return `${window.location.origin}/space/${spaceData.value.shareToken}`;
});

const openSubspaceDetail = (subspace) => {
  emit('openSubspace', subspace);
};

const onSubspaceUpdated = () => {
  emit('updated');
};

const setCover = async (fileId) => {
  if (!props.canManage) return;
  const updated = await updateSpace(props.space.id, { coverFileId: fileId });
  if (!updated) return;
  await loadData();
  addToast({ message: t('spaceManager.coverSet'), type: 'success' });
  emit('updated');
};

const loadData = async () => {
  const spaceId = props.space.id;
  const requestId = ++loadRequestId;
  if (spaceData.value?.id !== spaceId) {
    spaceData.value = null;
  }
  const data = await loadSpace(spaceId);
  if (requestId !== loadRequestId || props.space.id !== spaceId) return;
  spaceData.value = data || null;
};

const publishSpace = async () => {
  if (!props.canManage) return;
  publishing.value = true;
  try {
    const updated = await updateSpace(props.space.id, { isPublic: true });
    if (!updated) return;
    await loadData();
    addToast({ message: t('spaceManager.shareCard.publishSuccess'), type: 'success' });
    emit('updated');
  } finally {
    publishing.value = false;
  }
};

const unpublishSpace = async () => {
  if (!props.canManage) return;
  publishing.value = true;
  try {
    const updated = await updateSpace(props.space.id, { isPublic: false });
    if (!updated) return;
    await loadData();
    addToast({ message: t('spaceManager.shareCard.unpublishSuccess'), type: 'success' });
    emit('updated');
  } finally {
    publishing.value = false;
  }
};

const handleUpdateShareSettings = async (settings) => {
  if (!props.canManage) return;
  publishing.value = true;
  try {
    const updated = await updateSpace(props.space.id, settings);
    if (!updated) return;
    await loadData();
    addToast({ message: t('common.saveSuccess'), type: 'success' });
    emit('updated');
  } finally {
    publishing.value = false;
  }
};

const addFiles = async (payload) => {
  if (!props.canManage) return;
  showFileSelector.value = false;
  const added = await addFilesToSpace(props.space.id, payload);
  if (!added) return;
  await loadData();
  emit('updated');
};

const showRemoveFileConfirm = ref(false);
const pendingRemoveFileId = ref(null);

const removeFile = (fileId) => {
  if (!props.canManage) return;
  pendingRemoveFileId.value = fileId;
  showRemoveFileConfirm.value = true;
};

const removingFile = ref(false);
const confirmRemoveFile = async () => {
  const fileId = pendingRemoveFileId.value;
  if (!fileId || removingFile.value) return;
  removingFile.value = true;
  try {
    const removed = await removeFilesFromSpace(props.space.id, [fileId]);
    showRemoveFileConfirm.value = false;
    pendingRemoveFileId.value = null;
    if (!removed) return;
    await loadData();
    emit('updated');
  } finally {
    removingFile.value = false;
  }
};

const openPreview = () => {
  if (spaceData.value?.shareToken) {
    openInNewTab(`/space/${spaceData.value.shareToken}`);
  } else {
    addToast({ message: t('spaceManager.pleasePublicFirst'), type: 'warning' });
  }
};

onMounted(loadData);
watch(
  () => props.space.id,
  () => {
    activeTab.value = 'files';
    showFileSelector.value = false;
    loadData();
  }
);
onUnmounted(() => {
  loadRequestId += 1;
});
</script>
