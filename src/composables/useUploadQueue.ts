import { ref, computed, shallowRef, type Ref, type ComputedRef } from 'vue';
import { generateRandomId } from '@/utils/common';
import { useToast } from '@/composables/useToast';
import { useI18n } from '@/composables/useI18n';
import { useRequestAdapters } from '@/composables/useRequestAdapters';
import { useImageCompression } from '@/composables/useImageCompression';
import { API, MAX_UPLOAD_SIZE } from '@/utils/constants';
import { parseJsonObject } from '@/utils/json';
import { createIdempotencyKey } from '@/utils/idempotency';
import { registerSessionCleanup } from '@/utils/session-cleanup';

/** XHR 单文件上传超时时间（2 分钟，适配弱网大图上传同时防止连接永久挂起） */
const UPLOAD_XHR_TIMEOUT_MS = 120000;

interface UploadItem {
  id: string;
  file: File;
  name: string;
  size: number;
  folderId: string;
  progress: number;
  status: 'pending' | 'compressing' | 'hashing' | 'uploading' | 'success' | 'error';
  error: string | null;
  xhr: XMLHttpRequest | null;
  speed: number;
  lastLoaded: number;
  lastTime: number;
  hash: string | null;
  originalHash?: string | null;
  options?: Record<string, string>;
  /** 逻辑取消标记：在 compressing/hashing 阶段被移除时立即拦截后续上传 */
  cancelled?: boolean;
  /** 槽位占用标记：保证每个任务在任意退出/取消路径最多释放一次并发槽位 */
  slotAcquired?: boolean;
  /** 同一逻辑上传任务复用的幂等键 */
  idempotencyKey?: string;
}

interface AddFilesOptions {
  spaceId?: string;
  [key: string]: string | undefined;
}

// ============================================================
// 全局状态 - 保证组件切换时队列不丢失
// ============================================================
const queue: Ref<UploadItem[]> = ref([]);
const isUploading: Ref<boolean> = ref(false);
const isMinimized: Ref<boolean> = ref(false);
const concurrency = 3;
let activeUploads = 0;

// 用于通知特定文件夹刷新的回调 Map
const folderRefreshCallbacks: Ref<Map<string, () => void>> = shallowRef(new Map());

function releaseSlot(item: UploadItem): void {
  if (!item.slotAcquired) return;
  item.slotAcquired = false;
  activeUploads = Math.max(0, activeUploads - 1);
}

/**
 * 中止所有在途上传并清空队列（供 clearAll 及登出 / 401 全局会话清理调用）
 */
export function abortAndClearUploadQueue(): void {
  queue.value.forEach((item) => {
    item.cancelled = true;
    item.slotAcquired = false;
    if (item.xhr) {
      const xhr = item.xhr;
      item.xhr = null;
      xhr.abort();
    }
  });
  activeUploads = 0;
  queue.value = [];
  isUploading.value = false;
}

registerSessionCleanup(abortAndClearUploadQueue);

export function useUploadQueue() {
  const { addToast } = useToast();
  const { t } = useI18n();
  const { requestAuth } = useRequestAdapters();

  // 计算属性
  const hasItems: ComputedRef<boolean> = computed(() => queue.value.length > 0);

  const overallProgress: ComputedRef<number> = computed(() => {
    if (queue.value.length === 0) return 0;
    const totalProgress = queue.value.reduce((acc, item) => acc + item.progress, 0);
    return Math.floor(totalProgress / queue.value.length);
  });

  const activeCount: ComputedRef<number> = computed(
    () => queue.value.filter((item) => item.status === 'uploading').length
  );
  const pendingCount: ComputedRef<number> = computed(
    () => queue.value.filter((item) => item.status === 'pending').length
  );
  const completedCount: ComputedRef<number> = computed(
    () => queue.value.filter((item) => item.status === 'success').length
  );

  // 总速度 (所有正在上传文件的速度之和)
  const totalSpeed: ComputedRef<number> = computed(() => {
    return queue.value
      .filter((item) => item.status === 'uploading' && item.speed > 0)
      .reduce((acc, item) => acc + item.speed, 0);
  });

  // 预估剩余时间 (秒)
  const estimatedTimeRemaining: ComputedRef<number | null> = computed(() => {
    if (totalSpeed.value === 0) return null;
    const remainingBytes = queue.value
      .filter((item) => item.status === 'uploading' || item.status === 'pending')
      .reduce((acc, item) => {
        const uploaded = item.size * (item.progress / 100);
        return acc + (item.size - uploaded);
      }, 0);
    return Math.ceil(remainingBytes / totalSpeed.value);
  });

  /**
   * 注册文件夹刷新回调
   */
  const registerFolderRefresh = (folderId: string, callback: () => void): void => {
    if (!folderId) return;
    const newMap = new Map(folderRefreshCallbacks.value);
    newMap.set(folderId, callback);
    folderRefreshCallbacks.value = newMap;
  };

  /**
   * 注销文件夹刷新回调
   */
  const unregisterFolderRefresh = (folderId: string): void => {
    if (!folderId) return;
    const newMap = new Map(folderRefreshCallbacks.value);
    newMap.delete(folderId);
    folderRefreshCallbacks.value = newMap;
  };

  /**
   * 添加文件到上传队列
   * @param files 文件列表
   * @param folderId 目标文件夹ID
   * @param options 额外参数
   */
  const addFiles = (files: FileList | File[], folderId: string, options: AddFilesOptions = {}): void => {
    if (!folderId && !options.spaceId) {
      addToast({ message: t('uploadQueue.selectFolderFirst'), type: 'warning' });
      return;
    }

    const validFiles: File[] = [];
    const invalidFiles: string[] = [];

    Array.from(files).forEach((file) => {
      if (file.size > MAX_UPLOAD_SIZE) {
        invalidFiles.push(file.name);
      } else {
        validFiles.push(file);
      }
    });

    if (invalidFiles.length > 0) {
      addToast({
        message:
          t('uploadQueue.fileTooLarge', { count: invalidFiles.length }) +
          `: ${invalidFiles.slice(0, 2).join(', ')}${invalidFiles.length > 2 ? '...' : ''} `,
        type: 'error',
        duration: 5000,
      });
    }

    if (validFiles.length === 0) return;

    const newItems: UploadItem[] = validFiles.map((file) => ({
      id: generateRandomId('upload'),
      file,
      name: file.name,
      size: file.size,
      folderId,
      progress: 0,
      status: 'pending',
      error: null,
      xhr: null,
      speed: 0,
      lastLoaded: 0,
      lastTime: 0,
      hash: null,
      options,
      cancelled: false,
      slotAcquired: false,
      idempotencyKey: createIdempotencyKey(),
    }));

    queue.value.push(...newItems);

    if (isMinimized.value) {
      isMinimized.value = false;
    }

    processQueue();
  };

  /**
   * 处理上传队列 (调度器)
   */
  const processQueue = (): void => {
    if (activeUploads >= concurrency) return;

    const nextItem = queue.value.find((item) => item.status === 'pending' && !item.cancelled);
    if (!nextItem) {
      if (activeUploads === 0 && pendingCount.value === 0) {
        isUploading.value = false;
      }
      return;
    }

    nextItem.slotAcquired = true;
    activeUploads += 1;
    isUploading.value = true;
    void handleUpload(nextItem);
  };

  // ============================================================
  // SOTA: 哈希计算 + 秒传预检
  // ============================================================

  /**
   * 使用 Web Crypto API 计算 SHA-256
   */
  async function computeHash(file: File): Promise<string> {
    const buffer = await file.arrayBuffer();
    const hashBuffer = await crypto.subtle.digest('SHA-256', buffer);
    return Array.from(new Uint8Array(hashBuffer))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }

  /**
   * 检查哈希是否已存在（秒传预检）
   */
  async function checkHash(hash: string): Promise<Record<string, unknown> | null> {
    try {
      const res = await requestAuth(API.CHECK_HASH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ original_hash: hash }),
      });
      const data = await res.json();
      if (data.success && data.data?.exists) {
        return data.data.file;
      }
    } catch {
      // 预检失败不阻塞上传
    }
    return null;
  }

  /**
   * R2（审查 F-2）：秒传服务端认领
   */
  async function claimInstantUpload(
    originalHash: string,
    item: UploadItem
  ): Promise<Record<string, unknown> | null> {
    if (item.options?.spaceId) {
      return null;
    }
    try {
      const res = await requestAuth(API.INSTANT_UPLOAD, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          original_hash: originalHash,
          folderId: item.folderId || 'root',
          name: item.name,
        }),
      });
      const data = await res.json();
      if (data?.success && data.data?.exists && data.data?.file) {
        return data.data.file as Record<string, unknown>;
      }
    } catch {
      // 认领失败不阻塞：回退完整上传（服务端 CAS 兜底）
    }
    return null;
  }

  const abortIfCancelled = (item: UploadItem): boolean => {
    if (!item.cancelled) return false;
    releaseSlot(item);
    processQueue();
    return true;
  };

  /**
   * 完整上传流程：压缩/水印 → 哈希 → 预检 → 服务端认领 → 上传
   */
  async function handleUpload(item: UploadItem): Promise<void> {
    if (abortIfCancelled(item)) return;

    let finalFile = item.file;
    let finalHash: string | null = null;

    // ── 阶段 0: 尝试压缩和水印 (仅限图片) ──
    if (finalFile.type.startsWith('image/') && finalFile.type !== 'image/gif') {
      item.status = 'compressing';
      try {
        const { compressImage } = useImageCompression();

        // compressImage 内部包含了 drawWatermark 的逻辑
        const result = await compressImage(finalFile, (progress) => {
          if (!item.cancelled) {
            item.progress = progress;
          }
        });

        if (abortIfCancelled(item)) return;

        finalFile = result.file;
        finalHash = result.hash;
        item.originalHash = result.originalHash;
      } catch (e) {
        if (abortIfCancelled(item)) return;
        console.warn('Compression or watermark failed, falling back to original file', e);
      }
    }

    if (abortIfCancelled(item)) return;

    // 更新 item 以使用新文件
    item.file = finalFile;
    item.size = finalFile.size;
    item.progress = 0; // 重置进度供后续使用

    // ── 阶段 1: 哈希计算 (文件 < 50MB) ──
    if (item.size < 50 * 1024 * 1024) {
      item.status = 'hashing';
      try {
        // 如果前面压缩时已经计算过 hash，可以直接复用
        item.hash = finalHash || (await computeHash(item.file));
        if (abortIfCancelled(item)) return;

        // ── 阶段 2: 秒传预检 + 服务端认领（R2）──
        if (!item.options?.spaceId) {
          const checkHashStr = item.originalHash || item.hash;
          const existing = await checkHash(checkHashStr);
          if (abortIfCancelled(item)) return;

          if (existing) {
            const claimedFile = await claimInstantUpload(checkHashStr, item);
            if (abortIfCancelled(item)) return;

            if (claimedFile) {
              // 秒传成功（服务端已在目标目录建行）
              item.status = 'success';
              item.progress = 100;
              releaseSlot(item);

              addToast({
                message: `${item.name} ${t('uploadQueue.instantUpload')}`,
                type: 'success',
                duration: 2000,
              });

              // 触发文件夹刷新
              const callback = folderRefreshCallbacks.value.get(item.folderId);
              if (callback) callback();

              processQueue();
              return;
            }
            // 认领失败：同源内容不可复用（并发清理等），回退完整上传
          }
        }
      } catch {
        if (abortIfCancelled(item)) return;
        // 哈希失败不阻塞，继续正常上传
        if (!item.hash) item.hash = null;
      }
    }

    if (abortIfCancelled(item)) return;

    // ── 阶段 3: 实际上传 ──
    uploadFile(item);
  }

  /**
   * 上传单个文件 (XHR)
   */
  const uploadFile = (item: UploadItem): void => {
    if (abortIfCancelled(item)) return;

    item.status = 'uploading';
    item.progress = 0;
    item.lastLoaded = 0;
    item.lastTime = Date.now();
    if (!item.idempotencyKey) {
      item.idempotencyKey = createIdempotencyKey();
    }

    const formData = new FormData();
    formData.append('file', item.file);

    const xhr = new XMLHttpRequest();
    item.xhr = xhr;
    xhr.timeout = UPLOAD_XHR_TIMEOUT_MS;

    // 进度监听 + 速度计算
    xhr.upload.onprogress = (e) => {
      if (item.cancelled) return;
      if (e.lengthComputable) {
        item.progress = Math.round((e.loaded / e.total) * 100);

        const now = Date.now();
        const timeDiff = (now - item.lastTime) / 1000;
        if (timeDiff > 0.5) {
          const bytesDiff = e.loaded - item.lastLoaded;
          item.speed = Math.round(bytesDiff / timeDiff);
          item.lastLoaded = e.loaded;
          item.lastTime = now;
        }
      }
    };

    const finalizeXhrSlot = (): void => {
      item.xhr = null;
      item.speed = 0;
      releaseSlot(item);
    };

    xhr.onload = () => {
      finalizeXhrSlot();
      if (item.cancelled) {
        processQueue();
        return;
      }

      if (xhr.status >= 200 && xhr.status < 300) {
        const res = parseJsonObject(xhr.responseText, null);
        if (!res) {
          item.status = 'error';
          item.error = t('uploadQueue.parseError');
        } else if (res.success) {
          item.status = 'success';
          item.progress = 100;

          // 触发该文件夹的刷新回调
          const callback = folderRefreshCallbacks.value.get(item.folderId);
          if (callback) {
            callback();
          }
        } else {
          item.status = 'error';
          item.error = typeof res.message === 'string' ? res.message : t('uploadQueue.uploadFailed');
        }
      } else {
        item.status = 'error';
        item.error = `HTTP Error ${xhr.status} `;
      }
      processQueue();
    };

    xhr.onerror = () => {
      finalizeXhrSlot();
      if (!item.cancelled) {
        item.status = 'error';
        item.error = t('uploadQueue.networkError');
      }
      processQueue();
    };

    xhr.ontimeout = () => {
      finalizeXhrSlot();
      if (!item.cancelled) {
        item.status = 'error';
        item.error = t('common.error.requestTimeout', '请求超时');
      }
      processQueue();
    };

    xhr.onabort = () => {
      finalizeXhrSlot();
      processQueue();
    };

    // 构建上传 URL
    let url = API.FOLDER_UPLOAD(item.folderId || 'root');

    // 如果有额外参数 (如 spaceId)，我们可以直接覆写为 MANAGE_UPLOAD (基础上传接口)
    if (item.options?.spaceId) {
      url = API.MANAGE_UPLOAD;
    }

    const params = new URLSearchParams();
    if (item.hash) {
      params.set('contentHash', item.hash);
      // originalHash 包含用户指定的未打水印大图源的Hash，用于服务端真正的判重
      params.set('originalHash', item.originalHash || item.hash);
    }

    // 注入额外参数
    if (item.options) {
      Object.keys(item.options).forEach((k) => {
        if (item.options![k]) {
          params.set(k, item.options![k]);
        }
      });
    }

    const queryStr = params.toString();
    if (queryStr) {
      url += `?${queryStr}`;
    }

    xhr.open('POST', url, true);
    xhr.withCredentials = true;
    xhr.setRequestHeader?.('Idempotency-Key', item.idempotencyKey);
    xhr.send(formData);

    processQueue();
  };

  /**
   * 移除/取消文件（兼容 pending / compressing / hashing / uploading 全阶段，绝不泄露并发槽位）
   */
  const removeFile = (id: string): void => {
    const index = queue.value.findIndex((item) => item.id === id);
    if (index !== -1) {
      const item = queue.value[index];
      item.cancelled = true;
      if (item.xhr) {
        const xhr = item.xhr;
        item.xhr = null;
        xhr.abort();
      }
      releaseSlot(item);
      queue.value.splice(index, 1);
      processQueue();
    }
  };

  /**
   * 重试失败的文件（复用原 idempotencyKey 便于服务端去重）
   */
  const retryFile = (id: string): void => {
    const item = queue.value.find((item) => item.id === id);
    if (item && item.status === 'error') {
      item.cancelled = false;
      item.status = 'pending';
      item.progress = 0;
      item.error = null;
      item.speed = 0;
      item.hash = null;
      processQueue();
    }
  };

  /**
   * 重试所有失败的文件
   */
  const retryAllFailed = (): void => {
    queue.value
      .filter((item) => item.status === 'error')
      .forEach((item) => {
        item.cancelled = false;
        item.status = 'pending';
        item.progress = 0;
        item.error = null;
        item.speed = 0;
        item.hash = null;
      });
    processQueue();
  };

  /**
   * 清除已完成的项目
   */
  const clearCompleted = (): void => {
    queue.value = queue.value.filter((item) => item.status !== 'success');
  };

  /**
   * 清空整个队列
   */
  const clearAll = (): void => {
    abortAndClearUploadQueue();
  };

  return {
    queue,
    isUploading,
    isMinimized,
    overallProgress,
    hasItems,
    activeCount,
    pendingCount,
    completedCount,
    totalSpeed,
    estimatedTimeRemaining,

    addFiles,
    removeFile,
    retryFile,
    retryAllFailed,
    clearCompleted,
    clearAll,
    registerFolderRefresh,
    unregisterFolderRefresh,
  };
}
