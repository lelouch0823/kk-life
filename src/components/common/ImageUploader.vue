<template>
  <div class="rounded-2xl border border-(--border-color) bg-(--bg-card) p-4">
    <label v-if="label" class="text-secondary mb-3 block text-sm font-medium">
      {{ label }}
    </label>

    <div :class="['grid', gridClass]">
      <!-- 已上传图片 (可拖拽) -->
      <UploadPreviewItem
        v-for="(file, index) in modelValue"
        :key="file.id"
        :file="file"
        :index="index"
        :drag-class="getDragClass(index)"
        :readonly="readonly"
        :is-cover="index === 0"
        :cover-text="coverText"
        @drag-start="handleDragStart(index, $event)"
        @drag-end="handleDragEnd"
        @drag-over="handleDragOver(index)"
        @drag-leave="handleDragLeave"
        @drop="handleDrop(index)"
        @touch-start="handleTouchStart(index, $event)"
        @touch-move="handleTouchMove"
        @touch-end="handleTouchEnd"
        @replace="(e) => replaceFile(index, e)"
        @remove="removeFile(index)"
      />

      <!-- 上传按钮（处理中保持占位但禁用，避免布局跳动） -->
      <UploadButton
        v-if="!readonly && modelValue.length < maxFiles"
        :text="uploadText"
        :disabled="isProcessing"
        @select="handleFileSelect"
      />

      <!-- 处理中状态 -->
      <UploadProcessingIndicator v-if="isProcessing" :status="processingStatus" />
    </div>

    <p v-if="hint" class="text-secondary mt-3 text-xs">{{ hint }}</p>
  </div>

  <!-- 已上传文件删除确认（物理删除服务端文件，按 ID 定位且带 loading 防重） -->
  <ConfirmDialog
    v-model="showDeleteConfirm"
    type="warning"
    :title="t('upload.deleteFileTitle', '删除文件')"
    :message="t('upload.deleteFileConfirm', '该文件已上传至服务器，删除后将无法恢复。确定要删除吗？')"
    :confirm-text="t('common.delete')"
    :cancel-text="t('common.cancel')"
    :loading="isDeletingRemote"
    @confirm="confirmRemoveFile"
  />
</template>

<script setup>
import { ref, computed, onUnmounted } from 'vue';
import { useI18n } from '@/composables/useI18n';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
import { useToast } from '@/composables/useToast';
import { useRequestAdapters } from '@/composables/useRequestAdapters';
import { useDragSort } from '@/composables/useDragSort';
import { useImageCompression } from '@/composables/useImageCompression';
import { API } from '@/utils/constants';
import { generateRandomId } from '@/utils/common';
import UploadPreviewItem from './uploader/UploadPreviewItem.vue';
import UploadProcessingIndicator from './uploader/UploadProcessingIndicator.vue';
import UploadButton from './uploader/UploadButton.vue';

const props = defineProps({
  modelValue: { type: Array, default: () => [] },
  label: { type: String, default: '' },
  hint: { type: String, default: '' },
  maxFiles: { type: Number, default: 9 },
  readonly: Boolean,
  uploadEndpoint: { type: String, default: '' },
  // 远程文件删除端点前缀（默认 /api/manage/files）
  deleteEndpoint: { type: String, default: '' },
  // 秒传预检查端点。空 = 跳过预检查直接上传
  checkHashEndpoint: { type: String, default: '' },
  // 自定义传输适配器：'auto' 自动按端点前缀区分 /api/sales 与管理端；也可传入自定义函数
  requestAdapter: { type: [String, Function], default: 'auto' },
  deferred: { type: Boolean, default: false },
  context: { type: String, default: '' },
  gridClass: { type: String, default: 'grid-cols-3 gap-3 sm:grid-cols-4 md:grid-cols-5' },
});

const emit = defineEmits(['update:modelValue']);

const { t } = useI18n();
const { addToast } = useToast();
const adapters = useRequestAdapters();

// 根据端点或调用方显式配置自动路由至 requestSales 或 requestAuth，彻底避免销售端误走管理端适配器
const sendRequest = (url, options = {}) => {
  if (typeof props.requestAdapter === 'function') {
    return props.requestAdapter(url, options);
  }
  if (
    props.requestAdapter === 'sales' ||
    (props.requestAdapter === 'auto' &&
      (String(url || '').startsWith('/api/sales') ||
        String(props.uploadEndpoint || '').startsWith('/api/sales')))
  ) {
    return (adapters.requestSales || adapters.requestAuth)(url, options);
  }
  return adapters.requestAuth(url, options);
};

// 处理状态
const isProcessing = ref(false);
const processingStatus = ref('');

// 追踪本组件创建的本地 Blob URL，组件卸载时自动释放防内存泄漏
const ownedBlobUrls = new Set();

const createTrackedBlobUrl = (file) => {
  const url = URL.createObjectURL(file);
  ownedBlobUrls.add(url);
  return url;
};

const revokeTrackedBlobUrl = (url) => {
  if (!url || !String(url).startsWith('blob:')) return;
  ownedBlobUrls.delete(url);
  try {
    URL.revokeObjectURL(url);
  } catch {
    // ignore
  }
};

onUnmounted(() => {
  for (const url of ownedBlobUrls) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // ignore
    }
  }
  ownedBlobUrls.clear();
});

const coverText = computed(() => t('spaceManager.cover'));
const uploadText = computed(() => t('common.addImage'));

const items = computed(() => props.modelValue);
const {
  getDragClass,
  handleDragStart,
  handleDragEnd,
  handleDragOver,
  handleDragLeave,
  handleDrop: originalHandleDrop,
  handleTouchStart,
  handleTouchMove,
  handleTouchEnd,
} = useDragSort(items, {
  onReorder: (newItems) => {
    emit('update:modelValue', newItems);
  },
});

const handleDrop = (targetIndex) => {
  originalHandleDrop(targetIndex);
};

const { compressImage, getFileHash } = useImageCompression();

const checkOriginalHash = async (originalHash) => {
  if (!props.checkHashEndpoint) return { exists: false };
  try {
    const response = await sendRequest(props.checkHashEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ original_hash: originalHash }),
    });
    const result = await response.json();
    return result.success ? result.data : { exists: false };
  } catch (e) {
    console.warn('[ImageUploader] Pre-check failed, will proceed with upload:', e);
    return { exists: false };
  }
};

// 上传图片 (支持 CAS + 原始 Hash 去重)
const uploadFile = async (file, hash, originalHash) => {
  const formData = new FormData();
  formData.append('file', file);

  let uploadUrl = props.uploadEndpoint;
  const params = [];
  if (hash) params.push(`contentHash=${encodeURIComponent(hash)}`);
  if (originalHash) params.push(`originalHash=${encodeURIComponent(originalHash)}`);
  if (props.context) params.push(`context=${encodeURIComponent(props.context)}`);

  if (params.length) {
    const separator = uploadUrl.includes('?') ? '&' : '?';
    uploadUrl = `${uploadUrl}${separator}${params.join('&')}`;
  }

  const response = await sendRequest(uploadUrl, {
    method: 'POST',
    body: formData,
  });

  const result = await response.json();
  if (!result.success) {
    throw new Error(result.error || result.message || t('uploadQueue.uploadFailed'));
  }

  return result.data;
};

// 并发安全：基于最新 props.modelValue 追加新项（防止批量处理期间用户删除/排序被旧快照覆盖）
const appendFileToLatestModel = (entry, fallbackList) => {
  const latest = Array.isArray(props.modelValue) ? props.modelValue : [];
  // 在未受控单测中 props.modelValue 不会随 emit 同步更新，故若 fallbackList 包含已追加项则以去重并集合并
  const existingIds = new Set(latest.map((item) => item?.id));
  const merged = [...latest];
  for (const prev of fallbackList) {
    if (prev && !existingIds.has(prev.id)) {
      merged.push(prev);
      existingIds.add(prev.id);
    }
  }
  if (!existingIds.has(entry.id)) {
    merged.push(entry);
  }
  fallbackList.push(entry);
  emit('update:modelValue', merged);
  return merged;
};

// 处理选择
const handleFileSelect = async (e) => {
  const files = Array.from(e.target.files || []);
  if (!files.length) return;

  const addedDuringBatch = [];
  let instantCount = 0;
  const currentLength = () => {
    const latest = Array.isArray(props.modelValue) ? props.modelValue : [];
    const ids = new Set(latest.map((item) => item?.id));
    for (const added of addedDuringBatch) ids.add(added.id);
    return ids.size;
  };
  const totalToProcess = Math.min(files.length, Math.max(0, props.maxFiles - currentLength()));

  for (const [fileIndex, file] of files.entries()) {
    if (currentLength() >= props.maxFiles) break;

    isProcessing.value = true;
    const progressPrefix = totalToProcess > 1 ? `${fileIndex + 1}/${totalToProcess} · ` : '';
    processingStatus.value = `${progressPrefix}${t('upload.checkingDuplicate')}`;

    let originalHash;
    try {
      originalHash = await getFileHash(file);

      if (props.checkHashEndpoint) {
        const checkResult = await checkOriginalHash(originalHash);
        if (checkResult.exists && checkResult.file) {
          instantCount++;
          appendFileToLatestModel(
            {
              id: checkResult.file.id,
              url: checkResult.file.url,
              hash: null,
              originalHash,
              instantUpload: true,
            },
            addedDuringBatch
          );
          addToast({ message: t('upload.instantUploadSuccess'), type: 'success' });
          continue;
        }
      }
    } catch (err) {
      console.warn('[ImageUploader] Pre-check error:', err);
    }

    processingStatus.value = `${progressPrefix}${t('upload.compressing')}`;

    let compressedFile;
    let hash;

    try {
      const result = await compressImage(file, (progress) => {
        processingStatus.value = `${progressPrefix}${t('upload.compressing')} ${progress}%`;
      });
      compressedFile = result.file;
      hash = result.hash;
      originalHash = result.originalHash || originalHash;
    } catch (compressErr) {
      console.error('[ImageUploader] Compression failed:', compressErr);
      addToast({
        message: t('upload.compressFailed', { message: compressErr.message }),
        type: 'error',
      });
      continue;
    }

    try {
      if (props.deferred) {
        const blobUrl = createTrackedBlobUrl(compressedFile);
        appendFileToLatestModel(
          {
            id: generateRandomId('local'),
            url: blobUrl,
            file: compressedFile,
            hash,
            originalHash,
            isLocal: true,
          },
          addedDuringBatch
        );
      } else {
        processingStatus.value = `${progressPrefix}${t('upload.uploading')}`;

        const uploaded = await uploadFile(compressedFile, hash, originalHash);
        if (uploaded.instantUpload) {
          instantCount++;
        }

        appendFileToLatestModel(
          {
            id: uploaded.id,
            url: `/file/${uploaded.storage_key || uploaded.storageKey}`,
            hash,
            originalHash,
            instantUpload: uploaded.instantUpload,
          },
          addedDuringBatch
        );
      }
    } catch (uploadErr) {
      console.error('[ImageUploader] Upload failed:', uploadErr);
      addToast({ message: t('upload.failed', { message: uploadErr.message }), type: 'error' });
    }
  }

  isProcessing.value = false;
  processingStatus.value = '';

  if (instantCount > 0) {
    addToast({
      message: `⚡ ${instantCount} ${t('upload.instantUpload')}`,
      type: 'success',
      duration: 2000,
    });
  }

  if (e.target) {
    e.target.value = '';
  }
};

// 已上传文件删除确认：按 file.id 定位且支持 loading 状态防重入，避免排序变化误删错图
const showDeleteConfirm = ref(false);
const isDeletingRemote = ref(false);
let pendingRemoveFileId = null;

const removeFile = (index) => {
  const file = props.modelValue[index];
  if (!file) return;

  if (!props.deferred && file.id && !file.isLocal) {
    pendingRemoveFileId = file.id;
    showDeleteConfirm.value = true;
    return;
  }

  doRemoveFileById(file.id, index);
};

const confirmRemoveFile = async () => {
  if (isDeletingRemote.value) return;
  const targetId = pendingRemoveFileId;
  if (!targetId) {
    showDeleteConfirm.value = false;
    return;
  }

  const currentIndex = props.modelValue.findIndex((item) => item?.id === targetId);
  const file = currentIndex >= 0 ? props.modelValue[currentIndex] : null;
  if (!file) {
    pendingRemoveFileId = null;
    showDeleteConfirm.value = false;
    return;
  }

  isDeletingRemote.value = true;
  try {
    if (!props.deferred && file.id && !file.isLocal) {
      const deleteBase = props.deleteEndpoint || API.FILES;
      await sendRequest(`${deleteBase}/${file.id}`, {
        method: 'DELETE',
      });
    }
    pendingRemoveFileId = null;
    showDeleteConfirm.value = false;
    doRemoveFileById(file.id, currentIndex);
  } catch (e) {
    console.warn('Failed to delete file from server', e);
    addToast({ message: t('upload.deleteFailed', '文件删除失败，已保留文件'), type: 'error' });
  } finally {
    isDeletingRemote.value = false;
  }
};

const doRemoveFileById = (fileId, fallbackIndex = -1) => {
  const index =
    fileId != null
      ? props.modelValue.findIndex((item) => item?.id === fileId)
      : fallbackIndex;
  if (index < 0 || index >= props.modelValue.length) return;

  const file = props.modelValue[index];
  if (file?.isLocal && file.url?.startsWith('blob:')) {
    revokeTrackedBlobUrl(file.url);
  }

  const newFiles = [...props.modelValue];
  newFiles.splice(index, 1);
  emit('update:modelValue', newFiles);
};

// 替换文件（保留 originalHash，按 ID 定位防异步错位）
const replaceFile = async (index, e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  if (e.target) e.target.value = '';

  const oldFile = props.modelValue[index];
  if (!oldFile) return;
  const oldFileId = oldFile.id;

  try {
    const { file: compressedFile, hash, originalHash } = await compressImage(file);

    let newFileData;

    if (props.deferred) {
      const blobUrl = createTrackedBlobUrl(compressedFile);
      newFileData = {
        id: generateRandomId('local'),
        url: blobUrl,
        file: compressedFile,
        hash,
        originalHash,
        isLocal: true,
      };
    } else {
      const uploaded = await uploadFile(compressedFile, hash, originalHash);
      newFileData = {
        id: uploaded.id,
        url: `/file/${uploaded.storage_key || uploaded.storageKey}`,
        hash,
        originalHash,
        instantUpload: uploaded.instantUpload,
      };

      if (!props.deferred && oldFile.id && !oldFile.isLocal) {
        try {
          const deleteBase = props.deleteEndpoint || API.FILES;
          await sendRequest(`${deleteBase}/${oldFile.id}`, {
            method: 'DELETE',
          });
        } catch (err) {
          console.warn('Failed to delete old file', err);
        }
      }
    }

    if (oldFile.isLocal && oldFile.url?.startsWith('blob:')) {
      revokeTrackedBlobUrl(oldFile.url);
    }

    const latestFiles = [...props.modelValue];
    const targetIdx = latestFiles.findIndex((item) => item?.id === oldFileId);
    if (targetIdx !== -1) {
      latestFiles[targetIdx] = newFileData;
    } else if (index >= 0 && index < latestFiles.length) {
      latestFiles[index] = newFileData;
    } else {
      latestFiles.push(newFileData);
    }
    emit('update:modelValue', latestFiles);
  } catch (err) {
    console.error(err);
    addToast({ message: t('uploadQueue.uploadFailed'), type: 'error' });
  }
};

// 批量上传待处理文件：保留 originalHash；即使中途失败也会先同步已成功项，避免已 revoke 裂图与重试重复上传
const uploadPendingFiles = async () => {
  const currentFiles = props.modelValue || [];
  const pendingIndices = [];

  currentFiles.forEach((f, index) => {
    if (f.isLocal && f.file) {
      pendingIndices.push(index);
    }
  });

  if (pendingIndices.length === 0) return true;

  isProcessing.value = true;
  const workingList = [...currentFiles];
  let uploadedAny = false;

  try {
    for (let i = 0; i < pendingIndices.length; i++) {
      const originalIndex = pendingIndices[i];
      const fileObj = workingList[originalIndex];

      processingStatus.value = `${t('upload.uploading')} ${i + 1}/${pendingIndices.length}`;

      try {
        const uploaded = await uploadFile(fileObj.file, fileObj.hash, fileObj.originalHash);

        if (fileObj.url && fileObj.url.startsWith('blob:')) {
          revokeTrackedBlobUrl(fileObj.url);
        }

        workingList[originalIndex] = {
          id: uploaded.id,
          url: `/file/${uploaded.storage_key || uploaded.storageKey}`,
          hash: fileObj.hash,
          originalHash: fileObj.originalHash,
          instantUpload: uploaded.instantUpload,
        };
        uploadedAny = true;
      } catch (e) {
        console.error(`Upload failed for file at index ${originalIndex}`, e);
        throw new Error(`${fileObj.file.name} ${t('uploadQueue.uploadFailed')}`);
      }
    }

    emit('update:modelValue', workingList);
    return true;
  } catch (err) {
    // 若前面已有文件上传成功，必须同步更新 modelValue 防止已释放 blob URL 裂图与重试重复上传
    if (uploadedAny) {
      emit('update:modelValue', workingList);
    }
    addToast({ message: err.message, type: 'error' });
    return false;
  } finally {
    isProcessing.value = false;
    processingStatus.value = '';
  }
};

defineExpose({
  uploadPendingFiles,
});
</script>
