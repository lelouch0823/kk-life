<template>
  <Modal
    :model-value="modelValue"
    :title="t('moveFile.title')"
    size="md"
    body-class="p-0 flex flex-col h-[60dvh] min-h-[300px]"
    :close-on-backdrop="!moving"
    @update:model-value="close"
  >
    <!-- Tree Content -->
    <div class="flex-1 overflow-y-auto p-4">
      <div v-if="loading" class="flex justify-center py-8">
        <AppIcon name="spinner" class="text-primary size-8 animate-spin" />
      </div>
      <div v-else class="space-y-1">
        <!-- Root Option -->
        <div
          class="flex cursor-pointer items-center gap-2 rounded-lg px-3 py-2 transition-colors focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:outline-none"
          :class="
            selectedId === rootFolder.id
              ? 'bg-primary/10 text-primary'
              : 'text-(--text-main) hover:bg-(--bg-hover)'
          "
          role="button"
          tabindex="0"
          :aria-pressed="selectedId === rootFolder.id"
          @click="selectFolder(rootFolder)"
          @keydown.enter.prevent="selectFolder(rootFolder)"
          @keydown.space.prevent="selectFolder(rootFolder)"
        >
          <AppIcon
            name="home"
            class="size-5"
            :class="selectedId === rootFolder.id ? 'text-primary' : 'text-(--text-muted)'"
          />
          <span class="font-medium">{{ t('moveFile.root') }}</span>
        </div>

        <!-- Recursive Tree -->
        <div
          v-for="folder in flattenedFolders"
          :key="folder.id"
          class="flex cursor-pointer items-center gap-2 rounded-lg px-3 py-2 transition-colors focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:outline-none"
          :class="[
            selectedId === folder.id
              ? 'bg-primary/10 text-primary'
              : 'text-(--text-main) hover:bg-(--bg-hover)',
            isTargetDisabled(folder) ? 'cursor-not-allowed opacity-50' : '',
          ]"
          :style="{ paddingLeft: folder.level * 1.5 + 0.75 + 'rem' }"
          :role="isTargetDisabled(folder) ? undefined : 'button'"
          :tabindex="isTargetDisabled(folder) ? undefined : 0"
          :aria-pressed="selectedId === folder.id"
          :aria-disabled="isTargetDisabled(folder) || undefined"
          @click="!isTargetDisabled(folder) && selectFolder(folder)"
          @keydown.enter.prevent="!isTargetDisabled(folder) && selectFolder(folder)"
          @keydown.space.prevent="!isTargetDisabled(folder) && selectFolder(folder)"
        >
          <AppIcon name="folder" class="size-5 shrink-0 text-warning" />
          <span class="block truncate">{{ folder.name }}</span>
        </div>

        <div
          v-if="flattenedFolders.length === 0 && !loading"
          class="text-secondary py-4 text-center text-sm"
        >
          {{ t('moveFile.empty') }}
        </div>
      </div>
    </div>

    <!-- Footer -->
    <template #footer>
      <AppButton
        variant="secondary"
        :text="t('moveFile.cancel')"
        :disabled="moving"
        @click="close"
      />
      <AppButton
        variant="primary"
        :text="moving ? t('moveFile.moving') : t('moveFile.move')"
        :loading="moving"
        :disabled="!selectedId || moving"
        @click="confirmMove"
      />
    </template>
  </Modal>
</template>

<script setup>
import { ref, watch, computed, onUnmounted } from 'vue';
import { useToast } from '@/composables/useToast';
import { useAuth } from '@/composables/useAuth';
import { useAppRefreshBus } from '@/composables/useAppRefreshBus';
import { extractErrorMessage } from '@/utils/api-helpers';
import Modal from '@/components/ui/Modal.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import { useI18n } from '@/composables/useI18n';
import { API } from '@/utils/constants';

const props = defineProps({
  modelValue: Boolean,
  itemsToMove: { type: Array, default: () => [] },
});

const emit = defineEmits(['update:modelValue', 'moved']);

const { addToast } = useToast();
const { authFetch } = useAuth();
const { publishDomainRefresh } = useAppRefreshBus();
const { t } = useI18n();

const loading = ref(false);
const moving = ref(false);
const selectedId = ref(null);
const flattenedFolders = ref([]);
const rootFolder = computed(() => ({ id: 'root', name: t('moveFile.root') }));

let fetchController = null;

const abortFetch = () => {
  if (fetchController) {
    fetchController.abort();
    fetchController = null;
  }
};

onUnmounted(() => {
  abortFetch();
});

const close = () => {
  if (moving.value) return;
  abortFetch();
  emit('update:modelValue', false);
  selectedId.value = null;
  flattenedFolders.value = [];
};

const selectFolder = (folder) => {
  selectedId.value = folder.id;
};

// 禁止把文件夹移动到自身或其任意后代目录（基于完整祖先链判定）
const movingFolderIdSet = computed(
  () =>
    new Set(
      (props.itemsToMove || [])
        .filter((item) => item.type === 'folder')
        .map((item) => item.id)
    )
);

const isTargetDisabled = (targetFolder) => {
  if (!targetFolder || movingFolderIdSet.value.size === 0) return false;
  if (movingFolderIdSet.value.has(targetFolder.id)) return true;
  if (Array.isArray(targetFolder.ancestorIds)) {
    return targetFolder.ancestorIds.some((ancestorId) => movingFolderIdSet.value.has(ancestorId));
  }
  return false;
};

// Build Tree from Flat list with full ancestorIds chain
const buildTreeAndFlatten = (flatList) => {
  const list = Array.isArray(flatList) ? flatList : [];
  const map = new Map();
  const roots = [];

  list.forEach((item) => {
    map.set(item.id, { ...item, subfolders: [] });
  });

  list.forEach((item) => {
    const parentId = item.parent_id ?? item.parentId ?? null;
    if (parentId && map.has(parentId) && parentId !== item.id) {
      map.get(parentId).subfolders.push(map.get(item.id));
    } else {
      roots.push(map.get(item.id));
    }
  });

  const result = [];
  const visited = new Set();
  const traverse = (nodes, level, ancestorIds) => {
    nodes.forEach((node) => {
      if (visited.has(node.id)) return;
      visited.add(node.id);
      result.push({ ...node, level, ancestorIds });
      if (node.subfolders && node.subfolders.length) {
        traverse(node.subfolders, level + 1, [...ancestorIds, node.id]);
      }
    });
  };

  traverse(roots, 0, []);
  return result;
};

const fetchAllFolders = async () => {
  abortFetch();
  const controller = new AbortController();
  fetchController = controller;
  loading.value = true;
  try {
    const res = await authFetch(`${API.FOLDERS}?all=true`, {
      signal: controller.signal,
    }).then((r) => r.json());

    if (controller.signal.aborted) return;
    if (res.success) {
      flattenedFolders.value = buildTreeAndFlatten(res.data);
    }
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') return;
    addToast({ message: extractErrorMessage(err, t('moveFile.loadFailed')), type: 'error' });
  } finally {
    if (fetchController === controller) {
      fetchController = null;
      loading.value = false;
    }
  }
};

const confirmMove = async () => {
  if (!selectedId.value || moving.value) return;

  moving.value = true;
  const targetFolderId = selectedId.value === 'root' ? null : selectedId.value;

  const files = props.itemsToMove.filter((i) => i.type === 'file').map((i) => i.id);
  const folders = props.itemsToMove.filter((i) => i.type === 'folder').map((i) => i.id);

  try {
    if (files.length > 0) {
      const res = await authFetch(`${API.FILES}/batch/move`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ids: files,
          targetFolderId,
        }),
      }).then((r) => r.json());
      if (!res.success) throw new Error(res.message || t('moveFile.opFailed'));
    }

    if (folders.length > 0) {
      await Promise.all(
        folders.map((id) =>
          authFetch(`${API.FOLDERS}/${id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ parentId: targetFolderId }),
          })
            .then((r) => r.json())
            .then((res) => {
              if (!res.success) throw new Error(res.message || t('moveFile.opFailed'));
            })
        )
      );
    }

    addToast({ message: t('moveFile.moveSuccess'), type: 'success' });
    publishDomainRefresh('files');
    emit('moved');
    moving.value = false;
    close();
  } catch (err) {
    publishDomainRefresh('files');
    emit('moved');
    addToast({ message: extractErrorMessage(err, t('moveFile.opFailed')), type: 'error' });
  } finally {
    moving.value = false;
  }
};

watch(
  () => props.modelValue,
  (val) => {
    if (val) {
      fetchAllFolders();
      selectedId.value = null;
    } else {
      abortFetch();
    }
  }
);
</script>
