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

    <!-- 已上传文件删除确认（物理删除服务端文件） -->
    <ConfirmDialog
      v-model="showDeleteConfirm"
      type="warning"
      :title="t('upload.deleteFileTitle', '删除文件')"
      :message="t('upload.deleteFileConfirm', '该文件已上传至服务器，删除后将无法恢复。确定要删除吗？')"
      :confirm-text="t('common.delete')"
      :cancel-text="t('common.cancel')"
      @confirm="confirmRemoveFile"
    />
</template>

<script setup>
import { ref, computed } from 'vue';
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
  // F8：秒传预检查端点。空 = 当前上传端点没有对应的 check-hash
  // 接口（如销售端），跳过预检查直接上传
  checkHashEndpoint: { type: String, default: '' },
  deferred: { type: Boolean, default: false },
  context: { type: String, default: '' }, // e.g. 'product', 'order'
  gridClass: { type: String, default: 'grid-cols-3 gap-3 sm:grid-cols-4 md:grid-cols-5' },
});

const emit = defineEmits(['update:modelValue']);

const { t } = useI18n();
const { addToast } = useToast();
const { requestAuth } = useRequestAdapters();

// 处理状态
const isProcessing = ref(false);
const processingStatus = ref('');

// computed 保证运行时切换语言后按钮文案同步更新
const coverText = computed(() => t('spaceManager.cover'));
const uploadText = computed(() => t('common.addImage'));

// 使用 computed 确保响应式同步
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

// 包装 handleDrop 以更新数据
const handleDrop = (targetIndex) => {
  originalHandleDrop(targetIndex);
};

// 使用 SOTA 图片压缩 composable
const { compressImage, getFileHash } = useImageCompression();

/**
 * 预检查原始文件 hash 是否已存在
 * @param {string} originalHash - 原始文件的 SHA-256
 * @returns {Promise<{exists: boolean, file?: object}>}
 */
const checkOriginalHash = async (originalHash) => {
  if (!props.checkHashEndpoint) return { exists: false };
  try {
    const response = await requestAuth(props.checkHashEndpoint, {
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

  // 构建 URL，附加 contentHash 和 originalHash 参数
  let uploadUrl = props.uploadEndpoint;
  const params = [];
  if (hash) params.push(`contentHash=${hash}`);
  if (originalHash) params.push(`originalHash=${originalHash}`);

  if (params.length) {
    const separator = uploadUrl.includes('?') ? '&' : '?';
    // Add context if prop provided
    if (props.context) params.push(`context=${props.context}`);
    uploadUrl = `${uploadUrl}${separator}${params.join('&')}`;
  } else if (props.context) {
    const separator = uploadUrl.includes('?') ? '&' : '?';
    uploadUrl = `${uploadUrl}${separator}context=${props.context}`;
  }

  const response = await requestAuth(uploadUrl, {
    method: 'POST',
    body: formData,
  });

  const result = await response.json();
  if (!result.success) {
    throw new Error(result.message);
  }

  return result.data;
};

// 处理选择
const handleFileSelect = async (e) => {
  const files = Array.from(e.target.files);

  if (!files.length) return;

  const newFiles = [...props.modelValue];
  let instantCount = 0;
  const totalToProcess = Math.min(files.length, Math.max(0, props.maxFiles - newFiles.length));

  for (const [fileIndex, file] of files.entries()) {
    if (newFiles.length >= props.maxFiles) break;

    isProcessing.value = true;
    const progressPrefix =
      totalToProcess > 1 ? `${fileIndex + 1}/${totalToProcess} · ` : '';
    processingStatus.value = `${progressPrefix}${t('upload.checkingDuplicate')}`;

    // ⚡ SOTA: 先计算原始文件 hash 并预检查
    let originalHash;
    try {
      originalHash = await getFileHash(file);

      // F8：预检查只在提供了 check-hash 端点时进行。销售端上传走
      // SALES_UPLOAD（销售 token 鉴权），而 CHECK_HASH 固定指向管理端
      // 接口——销售端调用必然 401/403，产生无效请求与审计噪音
      //（且会误翻同浏览器管理员会话的登录态），秒传降级为直接上传
      if (props.checkHashEndpoint) {
        const checkResult = await checkOriginalHash(originalHash);
        if (checkResult.exists && checkResult.file) {
          instantCount++;
          newFiles.push({
            id: checkResult.file.id,
            url: checkResult.file.url,
            hash: null,
            originalHash,
            instantUpload: true,
          });
          addToast({ message: t('upload.instantUploadSuccess'), type: 'success' });
          // 逐文件同步，秒传结果立即可见，不必等全部处理完
          emit('update:modelValue', [...newFiles]);
          continue; // 跳过压缩和上传
        }
      }
    } catch (e) {
      console.warn('[ImageUploader] Pre-check error:', e);
    }

    // 预检查未命中，继续压缩流程
    processingStatus.value = `${progressPrefix}${t('upload.compressing')}`;

    let compressedFile, hash;

    // 压缩步骤
    try {
      const result = await compressImage(file, (progress) => {
        processingStatus.value = `${progressPrefix}${t('upload.compressing')} ${progress}%`;
      });
      compressedFile = result.file;
      hash = result.hash;
      originalHash = result.originalHash; // 压缩时已计算的原始 hash
    } catch (compressErr) {
      console.error('[ImageUploader] Compression failed:', compressErr);
      addToast({
        message: t('upload.compressFailed', { message: compressErr.message }),
        type: 'error',
      });
      continue;
    }

    // 上传步骤
    try {
      if (props.deferred) {
        const blobUrl = URL.createObjectURL(compressedFile);
        newFiles.push({
          id: generateRandomId('local'),
          url: blobUrl,
          file: compressedFile,
          hash,
          originalHash,
          isLocal: true,
        });
      } else {
        processingStatus.value = `${progressPrefix}${t('upload.uploading')}`;

        const uploaded = await uploadFile(compressedFile, hash, originalHash);

        if (uploaded.instantUpload) {
          instantCount++;
        }

        newFiles.push({
          id: uploaded.id,
          url: `/file/${uploaded.storage_key || uploaded.storageKey}`,
          hash,
          originalHash,
          instantUpload: uploaded.instantUpload,
        });
      }
      // 逐文件同步：每个成功的文件立即出现在预览区，处理中断也不丢已完成的
      emit('update:modelValue', [...newFiles]);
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

  e.target.value = '';
};

// 已上传文件的移除 = 物理删除服务端文件（结合秒传去重可能删除共享素材），
// 必须二次确认；本地未上传文件直接移除即可
const showDeleteConfirm = ref(false);
let pendingRemoveIndex = -1;

const removeFile = (index) => {
  const file = props.modelValue[index];
  if (!file) return;

  if (!props.deferred && file.id && !file.isLocal) {
    pendingRemoveIndex = index;
    showDeleteConfirm.value = true;
    return;
  }

  doRemoveFile(index);
};

const confirmRemoveFile = async () => {
  showDeleteConfirm.value = false;
  const index = pendingRemoveIndex;
  pendingRemoveIndex = -1;
  if (index < 0) return;

  const file = props.modelValue[index];
  if (file && !props.deferred && file.id && !file.isLocal) {
    try {
      await requestAuth(`${API.FILES}/${file.id}`, {
        method: 'DELETE',
      });
    } catch (e) {
      console.warn('Failed to delete file from server', e);
      addToast({ message: t('upload.deleteFailed', '文件删除失败，已保留文件'), type: 'error' });
      return;
    }
  }
  doRemoveFile(index);
};

const doRemoveFile = (index) => {
  const file = props.modelValue[index];

  if (file?.isLocal && file.url?.startsWith('blob:')) {
    URL.revokeObjectURL(file.url);
  }

  const newFiles = [...props.modelValue];
  newFiles.splice(index, 1);
  emit('update:modelValue', newFiles);
};

// 替换文件
const replaceFile = async (index, e) => {
  const file = e.target.files[0];
  if (!file) return;
  e.target.value = '';

  const oldFile = props.modelValue[index];

  try {
    const { file: compressedFile, hash } = await compressImage(file);

    let newFileData;

    if (props.deferred) {
      const blobUrl = URL.createObjectURL(compressedFile);
      newFileData = {
        id: generateRandomId('local'),
        url: blobUrl,
        file: compressedFile,
        hash,
        isLocal: true,
      };
    } else {
      const uploaded = await uploadFile(compressedFile, hash);
      newFileData = {
        id: uploaded.id,
        url: `/file/${uploaded.storage_key || uploaded.storageKey}`,
        hash,
        instantUpload: uploaded.instantUpload,
      };

      // 非延迟模式下才物理删除旧文件
      if (!props.deferred && oldFile.id && !oldFile.isLocal) {
        try {
          await requestAuth(`${API.FILES}/${oldFile.id}`, {
            method: 'DELETE',
          });
        } catch (e) {
          console.warn('Failed to delete old file', e);
        }
      }
    }

    if (oldFile.isLocal && oldFile.url.startsWith('blob:')) {
      URL.revokeObjectURL(oldFile.url);
    }

    const newFiles = [...props.modelValue];
    newFiles[index] = newFileData;
    emit('update:modelValue', newFiles);
  } catch (err) {
    console.error(err);
    addToast({ message: t('uploadQueue.uploadFailed'), type: 'error' });
  }
};
// 批量上传待处理文件 (供父组件调用) - 并发优化版 SOTA
const uploadPendingFiles = async () => {
  // 直接从 props 获取最新值，确保响应式同步
  const currentFiles = props.modelValue || [];
  const pendingIndices = [];

  // 记录需要上传的文件索引
  currentFiles.forEach((f, index) => {
    if (f.isLocal && f.file) {
      pendingIndices.push(index);
    }
  });

  if (pendingIndices.length === 0) return true;

  isProcessing.value = true;

  // 创建工作副本
  let workingList = [...currentFiles];

  try {
    // 顺序上传每个待处理文件（避免并发时的状态问题）
    for (let i = 0; i < pendingIndices.length; i++) {
      const originalIndex = pendingIndices[i];
      const fileObj = currentFiles[originalIndex];

      processingStatus.value = `${t('upload.uploading')} ${i + 1}/${pendingIndices.length}`;

      try {
        const uploaded = await uploadFile(fileObj.file, fileObj.hash);

        if (fileObj.url && fileObj.url.startsWith('blob:')) {
          URL.revokeObjectURL(fileObj.url);
        }

        // 更新工作副本中的对应项
        workingList[originalIndex] = {
          id: uploaded.id,
          url: `/file/${uploaded.storage_key || uploaded.storageKey}`,
          hash: fileObj.hash,
          instantUpload: uploaded.instantUpload,
        };
      } catch (e) {
        console.error(`Upload failed for file at index ${originalIndex}`, e);
        throw new Error(`${fileObj.file.name} ${t('uploadQueue.uploadFailed')}`);
      }
    }

    // 所有上传完成后，一次性发送更新

    emit('update:modelValue', workingList);

    return true;
  } catch (err) {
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
