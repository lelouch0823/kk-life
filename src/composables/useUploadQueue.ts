import { ref, computed, shallowRef, type Ref, type ComputedRef } from 'vue';
import { generateRandomId } from '@/utils/common';
import { useAuth } from '@/composables/useAuth';
import { useToast } from '@/composables/useToast';
import { useI18n } from '@/composables/useI18n';
import { useRequestAdapters } from '@/composables/useRequestAdapters';
import { useImageCompression } from '@/composables/useImageCompression';
import { API, MAX_UPLOAD_SIZE } from '@/utils/constants';
import { parseJsonObject } from '@/utils/json';
import { createIdempotencyKey } from '@/utils/idempotency';
import { isAbortError } from '@/utils/app-error';
import { registerSessionCleanup } from '@/utils/session-cleanup';

/** XHR 单文件上传超时时间（2 分钟，适配弱网大图上传同时防止连接永久挂起） */
const UPLOAD_XHR_TIMEOUT_MS = 120000;

export interface UploadItem {
  id: string;
  /** 不可变原始文件引用：重试时始终基于原图重跑，严禁二次压缩或叠加双重水印 */
  originalFile?: File;
  /** 当前实际上传文件（压缩后产物或原文件） */
  file: File;
  /** 压缩/水印处理后的产物引用 */
  processedFile?: File | null;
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
  /** 任务级独立中止控制器：贯穿 checkHash / claimInstantUpload / XHR 上传全阶段 */
  abortController?: AbortController | null;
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
 * 解析 XHR 非 2xx 错误响应中的结构化业务消息
 */
function extractXhrErrorMessage(xhr: XMLHttpRequest, fallback: string): string {
  const parsed = parseJsonObject(xhr.responseText, null);
  if (parsed) {
    if (typeof parsed.error === 'string' && parsed.error.trim()) return parsed.error.trim();
    if (typeof parsed.message === 'string' && parsed.message.trim()) return parsed.message.trim();
  }
  return fallback;
}

function abortItemController(item: UploadItem): void {
  if (item.abortController) {
    const controller = item.abortController;
    item.abortController = null;
    try {
      controller.abort();
    } catch {
      // ignore
    }
  }
}

function ensureItemAbortController(item: UploadItem): AbortController | null {
  if (!item.abortController && typeof AbortController !== 'undefined') {
    item.abortController = new AbortController();
  }
  return item.abortController ?? null;
}

/**
 * 中止所有在途上传并清空队列（供 clearAll 及登出 / 401 全局会话清理调用）
 */
export function abortAndClearUploadQueue(): void {
  queue.value.forEach((item) => {
    item.cancelled = true;
    item.slotAcquired = false;
    abortItemController(item);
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
  const { refreshSession, clearSessionState, getAuthEpoch } = useAuth();

  // 计算属性
  const hasItems: ComputedRef<boolean> = computed(() => queue.value.length > 0);

  const overallProgress: ComputedRef<number> = computed(() => {
    if (queue.value.length === 0) return 0;
    const totalProgress = queue.value.reduce((acc, item) => acc + item.progress, 0);
    return Math.floor(totalProgress / queue.value.length);
  });

  // 统计所有活跃处理阶段（压缩 / 哈希 / 上传），避免压缩期显示“正在上传 (0)”
  const activeCount: ComputedRef<number> = computed(
    () =>
      queue.value.filter(
        (item) =>
          item.status === 'uploading' ||
          item.status === 'compressing' ||
          item.status === 'hashing'
      ).length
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
   */
  const addFiles = (
    files: FileList | File[],
    folderId: string,
    options: AddFilesOptions = {}
  ): void => {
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
      originalFile: file,
      file,
      processedFile: null,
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
      originalHash: null,
      options: options as Record<string, string>,
      cancelled: false,
      slotAcquired: false,
      idempotencyKey: createIdempotencyKey(),
      abortController: typeof AbortController !== 'undefined' ? new AbortController() : null,
    }));

    queue.value.push(...newItems);

    if (isMinimized.value) {
      isMinimized.value = false;
    }

    processQueue();
  };

  /**
   * 处理上传队列（while 循环填满并发池，确保压缩/哈希/上传全阶段维持真实 concurrency=3）
   */
  const processQueue = (): void => {
    while (activeUploads < concurrency) {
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
    }
  };

  // ============================================================
  // SOTA: 哈希计算 + 秒传预检
  // ============================================================

  async function computeHash(file: File): Promise<string> {
    const buffer = await file.arrayBuffer();
    const hashBuffer = await crypto.subtle.digest('SHA-256', buffer);
    return Array.from(new Uint8Array(hashBuffer))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }

  async function checkHash(
    hash: string,
    item: UploadItem
  ): Promise<Record<string, unknown> | null> {
    const controller = ensureItemAbortController(item);
    const signal = controller?.signal;
    if (item.cancelled || signal?.aborted) {
      return null;
    }
    try {
      const res = await requestAuth(API.CHECK_HASH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ original_hash: hash }),
        ...(signal ? { signal } : {}),
      });
      if (item.cancelled || signal?.aborted) {
        return null;
      }
      const data = await res.json();
      if (data.success && data.data?.exists) {
        return data.data.file;
      }
    } catch (err: unknown) {
      if (isAbortError(err) || item.cancelled || signal?.aborted) {
        return null;
      }
      // 预检失败不阻塞上传
    }
    return null;
  }

  async function claimInstantUpload(
    originalHash: string,
    item: UploadItem
  ): Promise<Record<string, unknown> | null> {
    if (item.options?.spaceId) {
      return null;
    }
    const controller = ensureItemAbortController(item);
    const signal = controller?.signal;
    if (item.cancelled || signal?.aborted) {
      return null;
    }
    if (!item.idempotencyKey) {
      item.idempotencyKey = createIdempotencyKey();
    }
    try {
      const res = await requestAuth(API.INSTANT_UPLOAD, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': item.idempotencyKey,
        },
        body: JSON.stringify({
          original_hash: originalHash,
          folderId: item.folderId || 'root',
          name: item.name,
        }),
        ...(signal ? { signal } : {}),
      });
      if (item.cancelled || signal?.aborted) {
        return null;
      }
      const data = await res.json();
      if (data?.success && data.data?.exists && data.data?.file) {
        return data.data.file as Record<string, unknown>;
      }
    } catch (err: unknown) {
      if (isAbortError(err) || item.cancelled || signal?.aborted) {
        return null;
      }
      // 认领失败不阻塞：回退完整上传（服务端 CAS 兜底）
    }
    return null;
  }

  const abortIfCancelled = (item: UploadItem): boolean => {
    if (!item.cancelled && !item.abortController?.signal.aborted) return false;
    item.cancelled = true;
    abortItemController(item);
    releaseSlot(item);
    processQueue();
    return true;
  };

  /**
   * 完整上传流程：始终从不可变 originalFile 出发（压缩/水印 → 哈希 → 预检 → 服务端认领 → 上传）
   */
  async function handleUpload(item: UploadItem): Promise<void> {
    if (abortIfCancelled(item)) return;

    // 固化不可变原图引用，重试时绝不对已压缩/已打水印的文件二次处理
    const sourceFile = item.originalFile || item.file;
    item.originalFile = sourceFile;

    let finalFile = sourceFile;
    let finalHash: string | null = null;

    // ── 阶段 0: 尝试压缩和水印 (仅限图片，且每次从不可变原图 sourceFile 处理) ──
    if (sourceFile.type.startsWith('image/') && sourceFile.type !== 'image/gif') {
      item.status = 'compressing';
      try {
        const { compressImage } = useImageCompression();

        const result = await compressImage(sourceFile, (progress) => {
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

    // 仅更新产物字段与当前上传引用，绝不覆写 item.originalFile
    item.processedFile = finalFile;
    item.file = finalFile;
    item.size = finalFile.size;
    item.progress = 0;

    // ── 阶段 1: 哈希计算 (文件 < 50MB) ──
    if (item.size < 50 * 1024 * 1024) {
      item.status = 'hashing';
      try {
        item.hash = finalHash || (await computeHash(finalFile));
        if (abortIfCancelled(item)) return;

        // ── 阶段 2: 秒传预检 + 服务端认领 ──
        if (!item.options?.spaceId) {
          const checkHashStr = item.originalHash || item.hash;
          const existing = await checkHash(checkHashStr, item);
          if (abortIfCancelled(item)) return;

          if (existing) {
            const claimedFile = await claimInstantUpload(checkHashStr, item);
            if (abortIfCancelled(item)) return;

            if (claimedFile) {
              item.status = 'success';
              item.progress = 100;
              releaseSlot(item);

              addToast({
                message: `${item.name} ${t('uploadQueue.instantUpload')}`,
                type: 'success',
                duration: 2000,
              });

              const callback = folderRefreshCallbacks.value.get(item.folderId);
              if (callback) callback();

              processQueue();
              return;
            }
          }
        }
      } catch {
        if (abortIfCancelled(item)) return;
        if (!item.hash) item.hash = null;
      }
    }

    if (abortIfCancelled(item)) return;

    // ── 阶段 3: 实际上传（支持 401 Single-Flight 自动刷新并同幂等键重试一次） ──
    uploadFile(item, false);
  }

  /**
   * 构建上传端点 URL
   */
  const buildUploadUrl = (item: UploadItem): string => {
    let url = API.FOLDER_UPLOAD(item.folderId || 'root');
    if (item.options?.spaceId) {
      url = API.MANAGE_UPLOAD;
    }

    const params = new URLSearchParams();
    if (item.hash) {
      params.set('contentHash', item.hash);
      params.set('originalHash', item.originalHash || item.hash);
    }

    if (item.options) {
      Object.keys(item.options).forEach((k) => {
        if (item.options![k]) {
          params.set(k, item.options![k]);
        }
      });
    }

    const queryStr = params.toString();
    return queryStr ? `${url}?${queryStr}` : url;
  };

  /**
   * 上传单个文件 (XHR，支持实时进度 + 401 Single-Flight 透明续期重试 + 结构化业务错误解析)
   */
  const uploadFile = (item: UploadItem, hasRetried401: boolean): void => {
    if (abortIfCancelled(item)) return;

    const startEpoch = getAuthEpoch();
    item.status = 'uploading';
    item.progress = 0;
    item.lastLoaded = 0;
    item.lastTime = Date.now();
    if (!item.idempotencyKey) {
      item.idempotencyKey = createIdempotencyKey();
    }

    const uploadPayloadFile = item.processedFile || item.file;
    const formData = new FormData();
    formData.append('file', uploadPayloadFile);

    const itemController = ensureItemAbortController(item);
    const itemSignal = itemController?.signal;
    const xhr = new XMLHttpRequest();
    item.xhr = xhr;
    xhr.timeout = UPLOAD_XHR_TIMEOUT_MS;

    const handleSignalAbort = (): void => {
      if (item.xhr === xhr) {
        item.xhr = null;
        xhr.abort();
      }
    };
    itemSignal?.addEventListener('abort', handleSignalAbort, { once: true });

    xhr.upload.onprogress = (e) => {
      if (item.cancelled || itemSignal?.aborted) return;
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
      itemSignal?.removeEventListener('abort', handleSignalAbort);
      item.xhr = null;
      item.speed = 0;
      releaseSlot(item);
    };

    xhr.onload = () => {
      if (item.cancelled || itemSignal?.aborted) {
        finalizeXhrSlot();
        processQueue();
        return;
      }

      // 401 统一走 Single-Flight 刷新并复用原 idempotencyKey 重试一次（保持槽位不泄露）
      if (xhr.status === 401 && !hasRetried401) {
        itemSignal?.removeEventListener('abort', handleSignalAbort);
        item.xhr = null;
        item.speed = 0;
        void refreshSession()
          .then((refreshed) => {
            if (item.cancelled || itemSignal?.aborted) {
              releaseSlot(item);
              processQueue();
              return;
            }
            if (refreshed && startEpoch === getAuthEpoch()) {
              uploadFile(item, true);
              return;
            }
            item.status = 'error';
            item.error = extractXhrErrorMessage(xhr, t('common.error.unauthorized'));
            releaseSlot(item);
            if (startEpoch === getAuthEpoch()) {
              clearSessionState({ reason: 'expired', notify: true });
            }
            processQueue();
          })
          .catch(() => {
            item.status = 'error';
            item.error = t('common.error.unauthorized');
            releaseSlot(item);
            processQueue();
          });
        return;
      }

      finalizeXhrSlot();

      if (xhr.status >= 200 && xhr.status < 300) {
        const res = parseJsonObject(xhr.responseText, null);
        if (!res) {
          item.status = 'error';
          item.error = t('uploadQueue.parseError');
        } else if (res.success) {
          item.status = 'success';
          item.progress = 100;

          const callback = folderRefreshCallbacks.value.get(item.folderId);
          if (callback) {
            callback();
          }
        } else {
          item.status = 'error';
          item.error =
            (typeof res.error === 'string' && res.error) ||
            (typeof res.message === 'string' && res.message) ||
            t('uploadQueue.uploadFailed');
        }
      } else {
        item.status = 'error';
        item.error = extractXhrErrorMessage(xhr, `HTTP Error ${xhr.status}`);
        if (xhr.status === 401 && startEpoch === getAuthEpoch()) {
          clearSessionState({ reason: 'expired', notify: true });
        }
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

    const url = buildUploadUrl(item);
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
      abortItemController(item);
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

  const resetItemForRetry = (item: UploadItem): void => {
    abortItemController(item);
    item.cancelled = false;
    item.abortController = typeof AbortController !== 'undefined' ? new AbortController() : null;
    if (!item.idempotencyKey) {
      item.idempotencyKey = createIdempotencyKey();
    }
    item.status = 'pending';
    item.progress = 0;
    item.error = null;
    item.speed = 0;
    item.hash = null;
    item.originalHash = null;
    item.processedFile = null;
    if (item.originalFile) {
      item.file = item.originalFile;
      item.size = item.originalFile.size;
    }
  };

  /**
   * 重试失败的文件（基于不可变原图并复用原 idempotencyKey 便于服务端去重）
   */
  const retryFile = (id: string): void => {
    const item = queue.value.find((entry) => entry.id === id);
    if (item && item.status === 'error') {
      resetItemForRetry(item);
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
        resetItemForRetry(item);
      });
    processQueue();
  };

  const clearCompleted = (): void => {
    queue.value = queue.value.filter((item) => item.status !== 'success');
  };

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
