<template>
  <div class="contents">
    <ManagementListShell :title="t('sidebar.files')" :description="t('fileManager.filesHeader')">
      <template #content>
        <div
          class="relative flex min-h-[calc(100dvh-8rem)] flex-col overflow-hidden"
          @dragenter="onDragEnter"
          @dragleave="onDragLeave"
          @dragover="onDragOver"
          @drop="onDrop"
        >
          <!-- Drag & Drop Overlay -->
          <transition name="fade">
            <div
              v-if="isDragging"
              class="border-info bg-info/10 pointer-events-none absolute inset-0 z-50 flex flex-col items-center justify-center rounded-xl border-2 border-dashed backdrop-blur-sm dark:bg-info/20"
            >
              <div class="mb-4 animate-bounce rounded-full bg-(--bg-card) p-6 shadow-lg">
                <AppIcon name="cloud-arrow-up" class="text-info size-12" />
              </div>
              <h3 class="text-2xl font-bold text-(--color-info-text)">
                {{ t('fileManager.dragDropTitle') }}
              </h3>
              <p class="text-info mt-2">{{ t('fileManager.dragDropDesc') }}</p>
            </div>
          </transition>

          <!-- Toolbar -->
          <FileManagerToolbar
            ref="toolbarRef"
            v-model:view-mode="viewMode"
            :breadcrumbs="breadcrumbs"
            :current-folder="currentFolder"
            :selected-count="selectedIds.size"
            :can-write-files="canWriteFiles"
            :can-delete-files="canDeleteFiles"
            :can-manage-folders="canManageFolders"
            :can-move-files="canMoveFiles"
            @navigate="handleNavigateTo"
            @upload="handleFileSelect"
            @create-folder="openCreateFolderModal"
            @share-folder="openShareFolderModal"
            @batch-move="handleBatchMove"
            @batch-delete="handleBatchDelete"
            @batch-tag="handleBatchTag"
            @clear-selection="clearSelection"
            @open-trash="showTrashModal = true"
          />

          <!-- Error State -->
          <div
            v-if="errorCode === ErrorCode.FORBIDDEN"
            class="flex flex-1 flex-col items-center justify-center p-6"
          >
            <PermissionDeniedState
              :title="t('fileManager.permissionDenied')"
              :description="error || t('fileManager.permissionDeniedDesc')"
              required-permission="files:read"
              @retry="loadFolderData(currentFolder?.id)"
            />
          </div>
          <div v-else-if="error" class="flex flex-1 flex-col items-center justify-center p-6">
            <EmptyState
              tone="danger"
              :title="t('common.operationFailed')"
              :description="error"
            >
              <template #action>
                <AppButton
                  variant="primary"
                  :text="t('common.retry')"
                  @click="loadFolderData(currentFolder?.id)"
                />
              </template>
            </EmptyState>
          </div>

          <!-- Folder Info & Select All（根目录与子目录均显示） -->
          <div
            v-if="
              !loading &&
              !error &&
              (currentFolder || displayedFiles.length > 0 || displayedSubfolders.length > 0)
            "
            class="flex items-center justify-between border-b border-(--border-color) bg-(--bg-muted) px-6 py-3 text-sm"
          >
            <div class="text-secondary flex items-center gap-4">
              <span>{{ t('fileManager.totalFiles', { count: displayedFiles.length }) }}</span>
              <span v-if="canBrowseFolders">{{
                t('fileManager.totalFolders', { count: displayedSubfolders.length })
              }}</span>
            </div>
            <div v-if="displayedFiles.length > 0" class="hidden lg:block">
              <label class="text-secondary flex cursor-pointer items-center gap-2 hover:text-(--color-primary-text)">
                <AppCheckbox
                  :checked="
                    displayedFiles.length > 0 && selectedIds.size === displayedFiles.length
                  "
                  @change="selectAll"
                />
                <span>{{ t('fileManager.manage.selectAll') }}</span>
              </label>
            </div>
          </div>

          <!-- Loading State -->
          <div v-if="loading" class="p-6">
            <div v-if="viewMode === 'list'" class="space-y-4">
              <Skeleton v-for="i in 5" :key="i" container-class="h-12 w-full rounded-lg" />
            </div>
            <div v-else class="grid grid-cols-2 gap-4 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
              <Skeleton
                v-for="i in 10"
                :key="i"
                container-class="aspect-square w-full rounded-xl"
              />
            </div>
          </div>

          <!-- Content Area -->
          <div
            v-else-if="!loading && !error"
            class="flex flex-1 flex-col"
            @contextmenu.prevent="openBackgroundContextMenu($event)"
          >
            <!-- Subfolders（按 folders:read 门控展示） -->
            <div
              v-if="canBrowseFolders && displayedSubfolders.length > 0"
              class="p-4 pb-0 lg:p-6 lg:pb-0"
            >
              <FolderGrid
                :folders="displayedSubfolders"
                :selected-ids="selectedIds"
                @navigate="handleNavigateTo"
                @delete="handleDeleteFolder"
                @context-menu="(e, folder) => openContextMenu(e, folder, 'folder')"
              />
            </div>

            <!-- Divider -->
            <div
              v-if="canBrowseFolders && displayedSubfolders.length > 0 && displayedFiles.length > 0"
              class="m-4 h-px bg-(--border-color) lg:m-6"
            ></div>

            <!-- Files：仅点击空白背景本身（.self）时清空多选，避免行/卡片/按钮冒泡误清 -->
            <div
              v-if="displayedFiles.length > 0"
              class="flex-1 px-4 pt-0 pb-4 lg:px-6 lg:pb-6"
              @click.self="clearSelection"
            >
              <h3
                v-if="canBrowseFolders && displayedSubfolders.length > 0"
                class="text-secondary my-4 text-sm font-semibold lg:mt-6"
              >
                {{ t('fileManager.filesHeader') }}
              </h3>

              <!-- Desktop View -->
              <div class="hidden lg:block">
                <template v-if="viewMode === 'list'">
                  <FileTable
                    :files="displayedFiles"
                    :selected-ids="selectedIds"
                    @share="handleShareFile"
                    @move="handleMoveFile"
                    @delete="handleDeleteFile"
                    @context-menu="(e, file) => openContextMenu(e, file, 'file')"
                    @toggle-select="toggleSelect"
                    @preview="openPreview"
                  />
                </template>
                <template v-else>
                  <div class="grid grid-cols-2 gap-4 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
                    <article
                      v-for="file in displayedFiles"
                      :key="file.id"
                      class="kk-hover-lift group relative cursor-pointer rounded-xl border p-4 transition-[border-color,background-color,box-shadow,transform] hover:shadow-md"
                      :class="[
                        selectedIds.has(file.id)
                          ? 'border-primary bg-primary/10 ring-primary ring-1 dark:bg-primary/20'
                          : 'border-(--border-color) bg-(--bg-card) hover:border-(--border-hover)',
                      ]"
                      @click.stop="toggleSelect(file)"
                      @dblclick="isImage(file) ? openPreview(file) : openInNewTab(file.url)"
                      @contextmenu.prevent.stop="openContextMenu($event, file, 'file')"
                    >
                      <!-- 独立无障碍勾选控件（与内部预览按钮同级，杜绝 role="checkbox" 嵌套交互按钮） -->
                      <div
                        role="checkbox"
                        tabindex="0"
                        :aria-checked="selectedIds.has(file.id) ? 'true' : 'false'"
                        :aria-label="file.originalName || file.name"
                        class="absolute top-2.5 left-2.5 z-10 flex size-5 items-center justify-center rounded border transition-colors focus-visible:ring-2 focus-visible:ring-(--color-focus-ring,var(--color-primary))/40 focus:outline-none"
                        :class="
                          selectedIds.has(file.id)
                            ? 'border-(--color-primary) bg-(--color-primary) text-(--text-inverse)'
                            : 'border-(--border-control) bg-(--bg-card) opacity-0 group-hover:opacity-100 focus-visible:opacity-100'
                        "
                        @click.stop="toggleSelect(file)"
                        @keydown.enter.prevent.stop="toggleSelect(file)"
                        @keydown.space.prevent.stop="toggleSelect(file)"
                      >
                        <AppIcon
                          v-if="selectedIds.has(file.id)"
                          name="check"
                          class="size-3.5"
                          aria-hidden="true"
                        />
                      </div>

                      <div class="flex flex-col items-center">
                        <div class="relative">
                          <AppImage
                            v-if="isImage(file)"
                            :src="file.url"
                            :alt="file.originalName || file.name"
                            class="mb-2 size-20 shadow-sm"
                            fit="cover"
                          />
                          <div
                            v-else
                            class="mb-2 flex size-20 items-center justify-center rounded bg-(--bg-muted) text-sm font-bold text-(--text-secondary) uppercase"
                          >
                            {{ getFileExtension(file.name) }}
                          </div>
                          <AppButton
                            v-if="isImage(file)"
                            variant="white"
                            size="xs"
                            shape="circle"
                            icon-only
                            class="absolute right-1 bottom-3 opacity-0 shadow-md transition-opacity group-hover:opacity-100 group-focus-within:opacity-100"
                            :aria-label="t('fileManager.preview')"
                            :title="t('fileManager.preview')"
                            @click.stop="openPreview(file)"
                          >
                            <template #icon-left>
                              <AppIcon name="eye" class="size-4" />
                            </template>
                          </AppButton>
                        </div>

                        <div
                          class="w-full truncate px-2 text-center text-sm font-medium text-(--text-main)"
                          :title="file.originalName || file.name"
                        >
                          {{ file.originalName || file.name }}
                        </div>
                        <div class="text-secondary mt-1 text-xs">{{ formatSize(file.size) }}</div>
                      </div>
                    </article>
                  </div>
                </template>
              </div>

              <!-- Mobile View -->
              <div class="lg:hidden">
                <FileCards
                  :files="displayedFiles"
                  :selected-ids="selectedIds"
                  @share="handleShareFile"
                  @delete="handleDeleteFile"
                  @select="toggleSelect"
                  @context-menu="(e, file) => openContextMenu($event, file, 'file')"
                  @preview="openPreview"
                />
              </div>

              <!-- F4：根目录分页加载 -->
              <div v-if="hasMoreRootFiles" class="mt-6 flex justify-center" @click.stop>
                <AppButton
                  variant="secondary"
                  :text="loadingMoreRootFiles ? t('common.loading') : t('common.loadMore')"
                  :disabled="loadingMoreRootFiles"
                  @click="loadMoreRootFiles"
                />
              </div>
            </div>

            <!-- Empty State -->
            <EmptyState
              v-if="displayedSubfolders.length === 0 && displayedFiles.length === 0"
              :icon="searchQuery ? 'search' : 'folder'"
              :title="searchQuery ? t('common.noSearchResults') : t('fileManager.emptyFolder')"
              :description="
                searchQuery
                  ? t('common.noResultsDesc', { query: searchQuery })
                  : t('fileManager.emptyDesc')
              "
            >
              <template v-if="searchQuery" #action>
                <AppButton
                  variant="secondary"
                  :text="t('common.clearSearch')"
                  @click="searchQuery = ''"
                />
              </template>
            </EmptyState>
          </div>

          <!-- Modals Wrapper -->
          <FileManagerModals
            ref="modals"
            :current-folder="currentFolder"
            :items-to-move="itemsToMove"
            :items-to-tag="itemsToTag"
            :share-file="currentShareFile"
            :creating-folder="creatingFolder"
            :renaming="renaming"
            @create-folder="handleCreateFolder"
            @rename="handleRenameSubmit"
            @moved="handleMoved"
            @tagged="handleTagged"
            @share-updated="handleShareUpdated"
          />

          <!-- Confirm Dialog -->
          <ConfirmDialog
            v-model="confirmData.show"
            :title="confirmData.title"
            :message="confirmData.message"
            :type="confirmData.type"
            :loading="confirmData.loading"
            @confirm="handleConfirm"
          />

          <!-- Context Menu -->
          <ContextMenu
            v-model="contextMenuData.show"
            :x="contextMenuData.x"
            :y="contextMenuData.y"
            :items="contextMenuData.items"
          />

          <!-- Recycling Bin Modal -->
          <TrashModal v-model="showTrashModal" @change="loadFolderData(currentFolder?.id)" />
        </div>
      </template>
    </ManagementListShell>

    <!-- 文件预览灯箱：位于单根容器内部，保障 Keep-Alive <transition> 正常动画 -->
    <Lightbox
      :visible="lightboxVisible"
      :current-file="previewFile"
      :current-index="previewIndex"
      :total="previewableFiles.length"
      @close="lightboxVisible = false"
      @prev="stepPreview(-1)"
      @next="stepPreview(1)"
    />
  </div>
</template>

<script setup>
import {
  ref,
  onUnmounted,
  watch,
  computed,
  useTemplateRef,
  onWatcherCleanup,
  h,
} from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useKeepAliveRouteQuery } from '@/composables/useRouteQueryScope';
import EmptyState from '@/components/ui/EmptyState.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import ContextMenu from '@/components/ui/ContextMenu.vue';
import FolderGrid from './FolderGrid.vue';
import FileTable from './FileTable.vue';
import FileCards from './FileCards.vue';
import Skeleton from '@/components/ui/Skeleton.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
import FileManagerToolbar from './FileManagerToolbar.vue';
import Lightbox from '@/components/ui/Lightbox.vue';
import FileManagerModals from './FileManagerModals.vue';
import TrashModal from './TrashModal.vue';
import AppImage from '@/components/ui/AppImage.vue';
import AppCheckbox from '@/components/ui/AppCheckbox.vue';
import PermissionDeniedState from '@/components/ui/PermissionDeniedState.vue';
import ManagementListShell from '@/design-system/patterns/ManagementListShell.vue';

import { useFileManager } from '@/composables/useFileManager';
import { useAuth } from '@/composables/useAuth';
import { useI18n } from '@/composables/useI18n';
import { useSearch } from '@/composables/useSearch';
import { useToast } from '@/composables/useToast';
import { useUploadQueue } from '@/composables/useUploadQueue';
import { useAccessControl } from '@/composables/useAccessControl';
import { useKeepAliveRefresh } from '@/composables/useAsyncView';
import { useFileDrag } from '@/composables/file-manager/useFileDrag';
import { useFileSelection } from '@/composables/file-manager/useFileSelection';
import { useFileNavigation } from '@/composables/file-manager/useFileNavigation';
import { normalizeFileItem } from '@/adapters/files-ops';
import { triggerBlobDownload } from '@/utils/download';
import { openInNewTab } from '@/utils/browser';
import { ErrorCode } from '@/utils/error-codes';
import { useConfirmDialog } from '@/composables/useConfirmDialog';

const { addToast } = useToast();
const { authFetch } = useAuth();
const { addFiles, registerFolderRefresh, unregisterFolderRefresh } = useUploadQueue();
const { t } = useI18n();
const { hasPermission, loadPermissions } = useAccessControl();

const toolbarRef = ref(null);

// Setup FileManager Composable
const {
  loading,
  currentFolder,
  subfolders,
  files,
  breadcrumbs,
  loadFolderData,
  createFolder,
  deleteFolder,
  deleteFile,
  renameFile,
  renameFolder,
  batchDeleteFiles,
  formatSize,
  getFileExtension,
  isImage,
  error,
  errorCode,
  hasMoreRootFiles,
  loadingMoreRootFiles,
  loadMoreRootFiles,
} = useFileManager();

const { searchQuery, searchResults } = useSearch();
const route = useRoute();
const router = useRouter();
const routeQueryScope = useKeepAliveRouteQuery({
  routePath: '/admin/files',
  route,
  router,
});

// SOTA: 仅在文件管理视图活跃且路径匹配时同步 ?q=，杜绝离开后清空全局 searchQuery 或被他页 ?q= 触发后台搜索
routeQueryScope.watchQueryParam(
  'q',
  (q) => {
    if (q !== searchQuery.value) {
      searchQuery.value = q;
    }
  },
  { immediate: true }
);

// Computed Data（统一经 files-ops adapter 归一普通列表与全局搜索响应）
const displayedSubfolders = computed(() => {
  if (!canBrowseFolders.value) return [];
  if (!searchQuery.value) return subfolders.value;
  const query = searchQuery.value.toLowerCase();
  return subfolders.value.filter((f) => String(f.name || '').toLowerCase().includes(query));
});

const displayedFiles = computed(() => {
  if (!searchQuery.value) {
    return (files.value || []).map((file) => normalizeFileItem(file, 'manage'));
  }
  return (searchResults.value || []).map((file) => normalizeFileItem(file, 'search'));
});

// ===== 文件预览灯箱 =====
const lightboxVisible = ref(false);
const previewFile = ref(null);
const previewableFiles = computed(() => displayedFiles.value.filter((file) => isImage(file)));
const previewIndex = computed(() => {
  if (!previewFile.value) return 0;
  const idx = previewableFiles.value.findIndex((f) => f.id === previewFile.value.id);
  return idx >= 0 ? idx : 0;
});

watch(previewableFiles, (list) => {
  if (!lightboxVisible.value) return;
  if (list.length === 0) {
    lightboxVisible.value = false;
    previewFile.value = null;
    return;
  }
  if (previewFile.value && !list.some((f) => f.id === previewFile.value.id)) {
    previewFile.value = list[0];
  }
});

const openPreview = (file) => {
  if (!file || !isImage(file)) return;
  previewFile.value = file;
  lightboxVisible.value = true;
};

const stepPreview = (delta) => {
  const list = previewableFiles.value;
  if (list.length === 0) return;
  const index = previewFile.value ? list.findIndex((f) => f.id === previewFile.value.id) : 0;
  const next = (Math.max(0, index) + delta + list.length) % list.length;
  previewFile.value = list[next];
};

const { selectedIds, toggleSelect, selectAll, clearSelection } = useFileSelection(displayedFiles);
const { navigateTo } = useFileNavigation(loadFolderData, clearSelection);

const handleNavigateTo = (folderId) => {
  if (folderId && !canBrowseFolders.value) return;
  navigateTo(folderId);
};

const handleFilesDropped = (droppedFiles) => {
  addFiles(droppedFiles, currentFolder.value?.id);
};

const { isDragging, onDragEnter, onDragLeave, onDragOver, onDrop } = useFileDrag(
  currentFolder,
  handleFilesDropped
);

// UI State
const viewMode = ref('list');
const modals = useTemplateRef('modals');
const showTrashModal = ref(false);
const creatingFolder = ref(false);
const renaming = ref(false);
const itemsToMove = ref([]);
const itemsToTag = ref([]);
const currentShareFile = ref(null);
const canWriteFiles = ref(false);
const canDeleteFiles = ref(false);
const canBrowseFolders = ref(false);
const canManageFolders = ref(false);
const canDeleteFolders = ref(false);
const canMoveFiles = ref(false);

const { confirmData, askConfirm, handleConfirm } = useConfirmDialog();

const contextMenuData = ref({
  show: false,
  x: 0,
  y: 0,
  items: [],
});

// Handlers
const handleCreateFolder = async (name) => {
  if (!canManageFolders.value || creatingFolder.value) return;
  creatingFolder.value = true;
  try {
    const ok = await createFolder({ name });
    if (ok) {
      modals.value?.closeCreateFolder?.();
    }
  } finally {
    creatingFolder.value = false;
  }
};

const openCreateFolderModal = () => {
  if (!canManageFolders.value) return;
  modals.value?.openCreateFolder();
};

const openShareFolderModal = (folder = null) => {
  if (!canManageFolders.value) return;
  modals.value?.openShareFolder(folder);
};

const handleRenameSubmit = async ({ id, type, newName }) => {
  if (renaming.value) return;
  if (type === 'file' && !canWriteFiles.value) return;
  if (type !== 'file' && !canManageFolders.value) return;

  renaming.value = true;
  try {
    const ok = type === 'file' ? await renameFile(id, newName) : await renameFolder(id, newName);
    if (ok) {
      modals.value?.closeRename?.();
    }
  } finally {
    renaming.value = false;
  }
};

// Batch Actions
const handleBatchDelete = () => {
  if (!canDeleteFiles.value || selectedIds.value.size === 0) return;

  askConfirm({
    title: t('common.delete'),
    message: t('fileManager.deleteConfirm', { count: selectedIds.value.size }),
    type: 'danger',
    onConfirm: async () => {
      const ids = Array.from(selectedIds.value);
      const ok = await batchDeleteFiles(ids);
      if (ok) {
        clearSelection();
      }
    },
  });
};

const handleBatchMove = () => {
  if (!canMoveFiles.value || selectedIds.value.size === 0) return;
  itemsToMove.value = Array.from(selectedIds.value).map((id) => ({ id, type: 'file' }));
  modals.value?.openMove();
};

const handleBatchTag = () => {
  if (!canWriteFiles.value || selectedIds.value.size === 0) return;
  itemsToTag.value = Array.from(selectedIds.value).map((id) => {
    const file = displayedFiles.value.find((f) => f.id === id);
    return file || { id, type: 'file' };
  });
  modals.value?.openTag();
};

const handleMoveFile = (file) => {
  if (!canMoveFiles.value) return;
  itemsToMove.value = [{ id: file.id, type: 'file' }];
  modals.value?.openMove();
};

const handleMoveFolder = (folder) => {
  if (!canManageFolders.value) return;
  itemsToMove.value = [{ id: folder.id, type: 'folder' }];
  modals.value?.openMove();
};

const handleMoved = () => {
  loadFolderData(currentFolder.value?.id);
  clearSelection();
};

const handleTagged = () => {
  loadFolderData(currentFolder.value?.id);
  clearSelection();
};

const handleDeleteFile = (file) => {
  if (!canDeleteFiles.value) return;
  askConfirm({
    title: t('common.delete'),
    message: t('fileManager.deleteFileConfirm', { name: file.originalName || file.name }),
    type: 'danger',
    onConfirm: async () => {
      const ok = await deleteFile(file.id);
      if (ok && selectedIds.value.has(file.id)) {
        toggleSelect(file);
      }
    },
  });
};

const handleDeleteFolder = (folder) => {
  if (!canDeleteFolders.value) return;
  askConfirm({
    title: t('common.delete'),
    message: t('fileManager.deleteFolderConfirm', { name: folder.name }),
    type: 'danger',
    onConfirm: async () => {
      await deleteFolder(folder.id);
    },
  });
};

const handleShareFile = (file) => {
  currentShareFile.value = file;
  modals.value?.openShareFile();
};

const handleShareUpdated = () => {
  loadFolderData(currentFolder.value?.id);
};

const handleDownloadFile = async (file) => {
  if (!file?.url) return;
  const fallbackName = file.originalName || file.name || 'download';
  try {
    const res = await authFetch(file.url);
    const blob = await res.blob();
    triggerBlobDownload(blob, res.headers?.get?.('Content-Disposition'), fallbackName);
  } catch {
    openInNewTab(file.url);
  }
};

const handleFileSelect = (selectedFiles) => {
  if (!canWriteFiles.value) return;
  if (!currentFolder.value) {
    addToast({ message: t('fileManager.selectFolderFirst'), type: 'warning' });
    return;
  }
  addFiles(Array.from(selectedFiles), currentFolder.value.id);
};

// Keep-Alive 活跃状态守卫：失活期间收到上传刷新事件仅记脏，切回后再拉取
const isViewActive = ref(true);
let pendingUploadRefresh = false;

watch(
  currentFolder,
  (newFolder) => {
    clearSelection();
    if (newFolder?.id) {
      registerFolderRefresh(newFolder.id, () => {
        if (!isViewActive.value) {
          pendingUploadRefresh = true;
          return;
        }
        loadFolderData(newFolder.id, { silent: true });
      });
      onWatcherCleanup(() => {
        unregisterFolderRefresh(newFolder.id);
      });
    }
  },
  { immediate: true }
);

const handleClickOutside = () => {
  contextMenuData.value.show = false;
};

let clickOutsideAttached = false;
const attachClickOutside = () => {
  if (clickOutsideAttached) return;
  window.addEventListener('click', handleClickOutside);
  clickOutsideAttached = true;
};
const detachClickOutside = () => {
  if (!clickOutsideAttached) return;
  window.removeEventListener('click', handleClickOutside);
  clickOutsideAttached = false;
};

const syncPermissions = async () => {
  try {
    await loadPermissions();
    canWriteFiles.value = hasPermission('files:write');
    canDeleteFiles.value = hasPermission('files:delete');
    canBrowseFolders.value = hasPermission('folders:read');
    canManageFolders.value = hasPermission('folders:write');
    canDeleteFolders.value = hasPermission('folders:delete');
    canMoveFiles.value = canWriteFiles.value && canBrowseFolders.value;
  } catch (err) {
    console.error(err);
  }
};

useKeepAliveRefresh({
  topics: ['files'],
  load: async (isInitial) => {
    // 严格先水合权限再发起列表加载，确保无 folders:read 角色前置跳过目录树与 /folders 请求零 403
    await syncPermissions();
    pendingUploadRefresh = false;
    const targetFolderId = isInitial || !canBrowseFolders.value ? null : currentFolder.value?.id;
    await loadFolderData(targetFolderId);
  },
  onActivate: () => {
    isViewActive.value = true;
    attachClickOutside();
    if (pendingUploadRefresh) {
      pendingUploadRefresh = false;
      const targetFolderId = canBrowseFolders.value ? currentFolder.value?.id : null;
      loadFolderData(targetFolderId, { silent: true });
    }
  },
  onDeactivate: () => {
    isViewActive.value = false;
    contextMenuData.value.show = false;
    detachClickOutside();
  },
});

onUnmounted(() => {
  detachClickOutside();
});

// Context Menu Logic
const createIcon = (name) => ({
  render: () => h(AppIcon, { name, class: 'size-4' }),
});

const Icons = {
  upload: createIcon('arrow-up-tray'),
  folderPlus: createIcon('folder-plus'),
  refresh: createIcon('arrow-path'),
  list: createIcon('bars-3'),
  grid: createIcon('squares-2x2'),
  open: createIcon('eye'),
  rename: createIcon('pencil-alt'),
  move: createIcon('arrows-right-left'),
  share: createIcon('share'),
  download: createIcon('arrow-down-tray'),
  delete: createIcon('trash'),
};

const openBackgroundContextMenu = (e) => {
  const menuItems = [
    {
      label: t('header.refresh'),
      icon: Icons.refresh,
      action: () => loadFolderData(currentFolder.value?.id),
    },
    {
      label:
        viewMode.value === 'list' ? t('fileManager.viewMode.grid') : t('fileManager.viewMode.list'),
      icon: viewMode.value === 'list' ? Icons.grid : Icons.list,
      action: () => (viewMode.value = viewMode.value === 'list' ? 'grid' : 'list'),
    },
  ];

  const showUploadAction = canWriteFiles.value && Boolean(currentFolder.value);
  if (showUploadAction) {
    menuItems.unshift({
      label: t('fileManager.upload'),
      icon: Icons.upload,
      action: () => toolbarRef.value?.triggerUpload?.('desktop'),
    });
  }

  if (canManageFolders.value) {
    menuItems.splice(showUploadAction ? 1 : 0, 0, {
      label: t('fileManager.newFolder'),
      icon: Icons.folderPlus,
      action: () => modals.value?.openCreateFolder(),
    });
  }

  if (showUploadAction || canManageFolders.value) {
    menuItems.splice((showUploadAction ? 1 : 0) + (canManageFolders.value ? 1 : 0), 0, {
      type: 'separator',
    });
  }

  contextMenuData.value = {
    show: true,
    x: e.clientX,
    y: e.clientY,
    items: menuItems,
  };
};

const openContextMenu = (e, item, type) => {
  const menuItems = [
    {
      label: t('fileManager.contextMenu.open'),
      icon: Icons.open,
      action: () =>
        type === 'folder'
          ? navigateTo(item.id)
          : isImage(item)
            ? openPreview(item)
            : openInNewTab(item.url),
    },
  ];

  if (type === 'file') {
    if (canWriteFiles.value) {
      menuItems.push({
        label: t('fileManager.contextMenu.rename'),
        icon: Icons.rename,
        action: () =>
          modals.value?.openRename({
            id: item.id,
            type,
            name: item.originalName || item.name,
          }),
      });
    }
    if (canMoveFiles.value) {
      menuItems.push({
        label: t('fileManager.contextMenu.move'),
        icon: Icons.move,
        action: () => handleMoveFile(item),
      });
    }
    menuItems.push({
      label: t('fileManager.contextMenu.share'),
      icon: Icons.share,
      action: () => handleShareFile(item),
    });
    menuItems.push({
      label: t('fileManager.contextMenu.download'),
      icon: Icons.download,
      action: () => handleDownloadFile(item),
    });
  } else if (canManageFolders.value) {
    menuItems.push({
      label: t('fileManager.contextMenu.rename'),
      icon: Icons.rename,
      action: () => modals.value?.openRename({ id: item.id, type, name: item.name }),
    });
    menuItems.push({
      label: t('fileManager.contextMenu.move'),
      icon: Icons.move,
      action: () => handleMoveFolder(item),
    });
    menuItems.push({
      label: t('fileManager.contextMenu.share'),
      icon: Icons.share,
      action: () => openShareFolderModal(item),
    });
  }

  if ((type === 'file' && canDeleteFiles.value) || (type === 'folder' && canDeleteFolders.value)) {
    menuItems.push({ type: 'separator' });
    menuItems.push({
      label: t('fileManager.contextMenu.delete'),
      icon: Icons.delete,
      danger: true,
      action: () => (type === 'folder' ? handleDeleteFolder(item) : handleDeleteFile(item)),
    });
  }

  contextMenuData.value = {
    show: true,
    x: e.clientX,
    y: e.clientY,
    items: menuItems,
  };
};
</script>
