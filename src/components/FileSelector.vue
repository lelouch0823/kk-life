<template>
  <Modal
    :model-value="true"
    size="2xl"
    body-class="flex flex-col p-0 h-[80dvh] overflow-hidden"
    :close-on-backdrop="false"
    @update:model-value="$emit('close')"
  >
    <template #header="{ titleId }">
      <div>
        <h2 :id="titleId" class="text-lg font-semibold text-(--text-main)">{{ t('fileSelector.title') }}</h2>
        <p class="mt-0.5 text-sm text-(--text-secondary)">
          {{
            t('fileSelector.selectedCount', {
              count: selectedIds.length + selectedFolderIds.length,
            })
          }}
        </p>
      </div>
    </template>

    <!-- 路径导航 (Fixed at top of body) -->
    <div
      class="flex shrink-0 items-center gap-2 overflow-x-auto border-b border-(--border-color) bg-(--bg-muted)/30 px-6 py-3 text-sm whitespace-nowrap backdrop-blur-sm"
    >
      <AppButton
        variant="link"
        size="sm"
        class="hover:text-primary flex items-center gap-1 no-underline"
        :class="!currentFolderId ? 'text-primary font-semibold' : 'text-secondary'"
        @click="navigateTo(null)"
      >
        <template #icon-left>
          <AppIcon name="home" class="size-4" />
        </template>
        {{ t('fileSelector.allFiles') }}
      </AppButton>
      <template v-for="folder in breadcrumbs" :key="folder.id">
        <span class="text-(--border-color)">/</span>
        <AppButton
          variant="link"
          size="sm"
          class="hover:text-primary no-underline"
          :class="currentFolderId === folder.id ? 'text-primary font-semibold' : 'text-secondary'"
          @click="navigateTo(folder.id)"
        >
          {{ folder.name }}
        </AppButton>
      </template>
    </div>

    <!-- 文件列表 (Scrollable) -->
    <div class="content-area flex-1 overflow-y-auto p-4">
      <div v-if="loading" class="flex justify-center py-10">
        <AppIcon name="spinner" class="text-primary size-8 animate-spin" />
      </div>

      <!-- 加载失败：与空目录区分，提供重试 -->
      <div
        v-else-if="loadError"
        class="flex h-full flex-col items-center justify-center pb-10 text-(--text-secondary)"
      >
        <div
          class="mb-4 flex size-16 items-center justify-center rounded-full bg-(--color-danger-bg)"
        >
          <AppIcon name="exclamation-triangle" class="size-8 text-(--color-danger-text)" />
        </div>
        <p class="mb-4">{{ loadError }}</p>
        <AppButton variant="outline" size="sm" @click="loadFiles">
          <template #icon-left>
            <AppIcon name="arrow-path" class="size-4" />
          </template>
          {{ t('common.retry') }}
        </AppButton>
      </div>

      <div v-else class="grid grid-cols-2 content-start gap-3 sm:grid-cols-3 md:grid-cols-4">
        <!-- 文件夹列表 -->
        <div
          v-for="folder in currentFolders"
          :key="'f-' + folder.id"
          class="group relative flex aspect-square cursor-pointer flex-col items-center justify-center rounded-xl border-2 bg-(--color-info-bg) transition-all hover:opacity-80"
          :class="
            selectedFolderIds.includes(folder.id)
              ? 'border-primary ring-2 ring-(--color-primary-light)'
              : 'border-transparent'
          "
          role="button"
          tabindex="0"
          :aria-label="t('fileManager.openFolder', { name: folder.name })"
          @click="navigateTo(folder.id, folder)"
          @keydown.enter.prevent="navigateTo(folder.id, folder)"
          @keydown.space.prevent="navigateTo(folder.id, folder)"
        >
          <AppButton
            type="button"
            variant="ghost"
            class="absolute top-2 right-2 z-10 !size-7 !rounded-full !p-0 transition-opacity"
            :class="
              selectedFolderIds.includes(folder.id) ? 'opacity-100' : 'opacity-70 hover:opacity-100'
            "
            :aria-pressed="selectedFolderIds.includes(folder.id)"
            :aria-label="t('fileManager.selectFolder', { name: folder.name })"
            @click="(e) => toggleFolderSelect(folder.id, e)"
          >
            <span
              class="flex size-6 items-center justify-center rounded-full border shadow-sm transition-all"
              :class="
                selectedFolderIds.includes(folder.id)
                  ? 'bg-primary border-primary'
                  : 'hover:border-primary border-border bg-surface'
              "
            >
              <AppIcon
                v-if="selectedFolderIds.includes(folder.id)"
                name="check"
                class="size-3.5 stroke-3 text-(--text-inverse)"
              />
            </span>
          </AppButton>
          <AppIcon
            name="folder-solid"
            class="text-info mb-2 size-12 transition-transform duration-200 group-hover:scale-110"
          />
          <span class="w-full truncate px-2 text-center text-xs font-medium text-(--text-main)">{{
            folder.name
          }}</span>
        </div>

        <!-- 文件列表 -->
        <div
          v-for="file in files"
          :key="file.id"
          class="group relative aspect-square cursor-pointer overflow-hidden rounded-xl border-2 transition-all hover:shadow-lg"
          :class="
            selectedIds.includes(file.id)
              ? 'border-primary ring-primary/20 ring-2'
              : 'border-transparent'
          "
          role="checkbox"
          tabindex="0"
          :aria-checked="selectedIds.includes(file.id)"
          :aria-label="file.originalName || file.name"
          @click="toggleSelect(file.id)"
          @keydown.enter.prevent="toggleSelect(file.id)"
          @keydown.space.prevent="toggleSelect(file.id)"
        >
          <!-- 图片预览 -->
          <AppImage
            v-if="isImage(file)"
            :src="file.url"
            :alt="file.name"
            :blurhash="file.blurhash"
            class="size-full transition-transform duration-300 group-hover:scale-105"
            fit="cover"
            rounded="none"
          />
          <!-- 非图片 -->
          <div v-else class="flex size-full flex-col items-center justify-center bg-(--bg-muted)">
            <span class="text-xs font-bold text-(--text-muted) uppercase">{{
              file.name?.split('.').pop()
            }}</span>
            <span class="mt-1 w-full truncate px-2 text-center text-xs text-(--text-muted)">{{
              file.originalName || file.name
            }}</span>
          </div>
          <!-- 选中标记 -->
          <div
            v-if="selectedIds.includes(file.id)"
            class="bg-primary animate-in zoom-in absolute top-2 right-2 flex size-6 items-center justify-center rounded-full shadow-md duration-200"
          >
            <AppIcon name="check" class="size-3.5 stroke-3 text-(--text-inverse)" />
          </div>
        </div>
      </div>

      <div
        v-if="!loading && currentFolders.length === 0 && files.length === 0"
        class="flex h-full flex-col items-center justify-center pb-10 text-(--text-secondary)"
      >
        <div class="mb-4 flex size-16 items-center justify-center rounded-full bg-(--bg-muted)">
          <AppIcon name="archive-box" class="size-8 text-(--text-muted)" />
        </div>
        <p>{{ t('fileSelector.empty') }}</p>
      </div>
    </div>

    <!-- Footer -->
    <template #footer>
      <ActionBar class="w-full border-none bg-transparent px-0 py-0 shadow-none">
        <AppButton variant="secondary" @click="$emit('close')">
          {{ t('fileSelector.cancel') }}
        </AppButton>
        <AppButton
          variant="primary"
          :disabled="selectedIds.length === 0 && selectedFolderIds.length === 0"
          @click="confirmSelect"
        >
          {{ t('fileSelector.add') }}
          {{
            selectedIds.length + selectedFolderIds.length > 0
              ? `(${selectedIds.length + selectedFolderIds.length})`
              : ''
          }}
        </AppButton>
      </ActionBar>
    </template>
  </Modal>
</template>

<script setup>
import { ref, onMounted, computed } from 'vue';
import { API } from '@/utils/constants';
import { isImage } from '@/utils/formatters';
import { useI18n } from '@/composables/useI18n';
import { useAuth } from '@/composables/useAuth';
import ActionBar from '@/design-system/composed/ActionBar.vue';
import AppButton from '@/components/ui/AppButton.vue';
import Modal from '@/components/ui/Modal.vue';
import AppImage from '@/components/ui/AppImage.vue';
import AppIcon from '@/components/ui/AppIcon.vue';

const emit = defineEmits(['close', 'select']);
const { t } = useI18n();
const { authFetch } = useAuth();

const allFolders = ref([]); // 所有文件夹扁平列表
const files = ref([]);
const loading = ref(false);
const currentFolderId = ref(null);
const breadcrumbs = ref([]);
const selectedIds = ref([]);
const folderAccessDenied = ref(false);
// 目录导航竞态守卫：快速连续切换文件夹时，只采纳最后一次请求的响应，
// 避免慢目录的迟到响应覆盖新目录的数据（面包屑与列表错位）
let loadRequestId = 0;
// 加载失败信息：非空时展示错误态 + 重试，而不是把失败伪装成空目录
const loadError = ref('');

// 计算当前目录下的子文件夹
const currentFolders = computed(() => {
  // 确保类型一致性，parentId 为 null 或 'root' 时处理根目录
  const currentId = currentFolderId.value;
  return allFolders.value.filter((f) => {
    if (currentId === null || currentId === 'root') {
      return !f.parent_id || f.parent_id === 'root';
    }
    return f.parent_id === currentId;
  });
});

// 加载所有文件夹结构
const loadFoldersStructure = async () => {
  try {
    // 使用 ?all=true 获取完整文件夹树
    const response = await authFetch(`${API.FOLDERS}?all=true`);
    const result = await response.json();
    if (result.success) {
      folderAccessDenied.value = false;
      allFolders.value = result.data || [];
    }
  } catch (err) {
    const message = err?.data?.error || err?.message || '';
    if (Number(err?.status) === 403 || message.includes('权限不足')) {
      folderAccessDenied.value = true;
      allFolders.value = [];
      return;
    }
    console.error(t('common.loadFailed'), err);
  }
};

const navigateTo = (folderId, _folderObj = null) => {
  currentFolderId.value = folderId;

  if (folderId === null) {
    breadcrumbs.value = [];
  } else {
    // 鲁棒的面包屑逻辑：根据当前文件夹回溯所有父级
    const crumbs = [];
    let tempId = folderId;
    while (tempId) {
      const folder = allFolders.value.find((f) => f.id === tempId);
      if (folder) {
        crumbs.unshift({ id: folder.id, name: folder.name });
        tempId = folder.parent_id;
      } else {
        break;
      }
    }
    breadcrumbs.value = crumbs;
  }
  loadFiles();
};

const loadFiles = async () => {
  const requestId = ++loadRequestId;
  loading.value = true;
  loadError.value = '';
  try {
    // 根目录走分页列表接口：不带 limit 时后端默认 20 条，
    // 第 21 个文件起在文件选择器里"消失"（与 useFileManager F4 同源问题）
    const url = currentFolderId.value
      ? API.FOLDER_BY_ID(currentFolderId.value)
      : `${API.FILES}?limit=100`;

    const response = await authFetch(url);
    const result = await response.json();

    // 响应返回时若用户已切到其它目录，丢弃本次结果
    if (requestId !== loadRequestId) return;

    if (result.success) {
      // 文件夹详情接口返回结构: data: { ...folderInfo, files: [] }
      // 列表接口返回结构: data: [...]

      if (currentFolderId.value) {
        files.value = result.data.files || [];
      } else {
        files.value = Array.isArray(result.data) ? result.data : result.data?.data || [];
      }
    } else {
      files.value = [];
      loadError.value = result.error || t('common.loadFailed');
    }
  } catch (err) {
    if (requestId !== loadRequestId) return;
    const message = err?.data?.error || err?.message || '';
    if (!folderAccessDenied.value || currentFolderId.value) {
      console.error(t('common.loadFailed'), err);
    } else if (Number(err?.status) !== 403 && !message.includes('权限不足')) {
      console.error(t('common.loadFailed'), err);
    }
    files.value = [];
    loadError.value = message || t('common.loadFailed');
  } finally {
    if (requestId === loadRequestId) {
      loading.value = false;
    }
  }
};

const toggleSelect = (fileId) => {
  const index = selectedIds.value.indexOf(fileId);
  if (index >= 0) {
    selectedIds.value.splice(index, 1);
  } else {
    selectedIds.value.push(fileId);
  }
};

const selectedFolderIds = ref([]);

const toggleFolderSelect = (folderId, event) => {
  event.stopPropagation(); // 防止触发进入文件夹
  const index = selectedFolderIds.value.indexOf(folderId);
  if (index >= 0) {
    selectedFolderIds.value.splice(index, 1);
  } else {
    selectedFolderIds.value.push(folderId);
  }
};

const confirmSelect = () => {
  // 传递对象格式，包含文件和文件夹
  emit('select', {
    fileIds: selectedIds.value,
    folderIds: selectedFolderIds.value,
  });
};

onMounted(() => {
  loadFoldersStructure();
  loadFiles();
});
</script>
