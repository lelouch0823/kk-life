/**
 * 批量下载 Composable
 * @module composables/useBatchDownload
 *
 * 客户端打包下载多个文件为 ZIP，同时联动全局精装下载进度浮卡：
 * - 有界并发下载（CONCURRENCY = 4），避免百张大图瞬间打爆移动端连接与内存
 * - 支持取消（cancelDownload 或关闭下载进度浮卡），通过 AbortController 立即中止在途请求
 * - 成功与失败均推进进度计数，避免部分失败时进度条永久停滞
 */
import { getCurrentScope, onScopeDispose, ref, type Ref } from 'vue';
import type { JSZipMetadata } from 'jszip';
import { useToast } from '@/composables/useToast';
import { useI18n } from '@/composables/useI18n';
import {
  completeDownloadTask,
  dismissDownloadTask,
  failDownloadTask,
  startDownloadTask,
  updateDownloadTask,
} from '@/composables/useDownloadProgress';
import { triggerBlobDownload } from '@/utils/download';
import { request } from '@/utils/http-core';

interface DownloadFile {
  url: string;
  name: string;
}

export type BatchDownloadFetcher = (
  url: string,
  options?: RequestInit & { timeout?: number }
) => Promise<Response>;

interface DownloadAllOptions {
  fetcher?: BatchDownloadFetcher | null;
  concurrency?: number;
}

const DEFAULT_CONCURRENCY = 4;

function isAbortError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === 'AbortError' || err.message.toLowerCase().includes('abort'))
  );
}

export function useBatchDownload(defaultOptions: DownloadAllOptions = {}) {
  const { addToast } = useToast();
  const { t } = useI18n();

  const downloading: Ref<boolean> = ref(false);
  const downloadProgress: Ref<number> = ref(0);

  let activeController: AbortController | null = null;
  let activeTaskId: string | null = null;

  const cancelDownload = (): void => {
    if (activeController) {
      activeController.abort();
      activeController = null;
    }
    if (activeTaskId) {
      const id = activeTaskId;
      activeTaskId = null;
      dismissDownloadTask(id);
    }
  };

  if (getCurrentScope()) {
    onScopeDispose(() => {
      if (activeController) {
        activeController.abort();
        activeController = null;
      }
      activeTaskId = null;
    });
  }

  /**
   * 批量下载文件并打包为 ZIP
   * @param files - 文件列表
   * @param zipName - ZIP 文件名（不含扩展名）
   */
  const downloadAll = async (
    files: DownloadFile[],
    zipName = 'download',
    options: DownloadAllOptions = {}
  ): Promise<void> => {
    if (downloading.value || !files?.length) return;
    const fetchFile: BatchDownloadFetcher = options.fetcher || defaultOptions.fetcher || request;
    const concurrency = Math.max(
      1,
      Math.min(files.length, options.concurrency ?? defaultOptions.concurrency ?? DEFAULT_CONCURRENCY)
    );

    const controller = new AbortController();
    activeController = controller;
    downloading.value = true;
    downloadProgress.value = 0;

    const taskId = startDownloadTask({
      kind: 'zip',
      title: t('downloadTask.zipTitle', '正在打包图鉴素材'),
      subtitle: `0 / ${files.length} · ${t('downloadTask.zipPreparing', '正在初始化素材下载队列')}`,
      progress: 3,
      stage: 'preparing',
      onCancel: () => {
        controller.abort();
      },
    });
    activeTaskId = taskId;

    try {
      // P-L2：按需动态加载 jszip（97KB），访客打开分享页不再强制下载
      const { default: JSZip } = await import('jszip');
      if (controller.signal.aborted) return;

      const zip = new JSZip();
      let completed = 0;
      let successfulDownloads = 0;

      // 重名防护：JSZip 同名路径后写覆盖前写，按序追加 (n) 后缀
      const usedNames = new Set<string>();
      const failedFiles: string[] = [];
      let cursor = 0;

      const allocateEntryName = (rawName: string): string => {
        const originalName = rawName || 'file';
        let entryName = originalName;
        let copyIndex = 1;
        while (usedNames.has(entryName)) {
          const dotIndex = originalName.lastIndexOf('.');
          const stem = dotIndex > 0 ? originalName.slice(0, dotIndex) : originalName;
          const ext = dotIndex > 0 ? originalName.slice(dotIndex) : '';
          entryName = `${stem}(${copyIndex})${ext}`;
          copyIndex += 1;
        }
        usedNames.add(entryName);
        return entryName;
      };

      const worker = async (): Promise<void> => {
        while (!controller.signal.aborted) {
          const index = cursor;
          cursor += 1;
          if (index >= files.length) break;

          const file = files[index];
          let displayName = file.name || 'file';
          try {
            const response = await fetchFile(file.url, {
              timeout: 60000,
              signal: controller.signal,
            });
            if (!response || response.ok === false) {
              throw new Error(`HTTP ${response?.status ?? 'error'}`);
            }
            const blob = await response.blob();
            if (controller.signal.aborted) return;

            const entryName = allocateEntryName(file.name || 'file');
            displayName = entryName;
            zip.file(entryName, blob);
            successfulDownloads += 1;
          } catch (err) {
            if (controller.signal.aborted || isAbortError(err)) {
              return;
            }
            console.error('Download failed for', file.name, err);
            failedFiles.push(file.name || 'file');
          }

          if (controller.signal.aborted) return;
          completed += 1;
          const nextPct = Math.floor((completed / files.length) * 50);
          downloadProgress.value = nextPct;
          updateDownloadTask(taskId, {
            progress: Math.max(5, nextPct),
            stage: 'fetching',
            subtitle: `${completed} / ${files.length} · ${displayName}`,
          });
        }
      };

      await Promise.all(Array.from({ length: concurrency }, () => worker()));
      if (controller.signal.aborted) return;

      if (successfulDownloads === 0) {
        throw new Error('No downloadable files');
      }

      // 部分失败必须可见：ZIP 已生成但缺文件是对外交付场景的数据完整性问题
      if (failedFiles.length > 0) {
        addToast({
          message: t('batchDownload.partialFailure', {
            failed: failedFiles.length,
            names: failedFiles.slice(0, 3).join(t('audit.misc.valueSeparator', '、')),
          }),
          type: 'warning',
        });
      }

      updateDownloadTask(taskId, {
        title: t('downloadTask.zipPackaging', '正在压缩封装 ZIP 归档'),
        subtitle: `${successfulDownloads} / ${files.length} · ${zipName}.zip`,
        progress: 52,
        stage: 'packaging',
      });

      const content = await zip.generateAsync(
        { type: 'blob' },
        (metadata: JSZipMetadata) => {
          if (controller.signal.aborted) return;
          const nextPct = 50 + Math.floor(metadata.percent / 2);
          downloadProgress.value = nextPct;
          updateDownloadTask(taskId, {
            progress: Math.min(99, nextPct),
            stage: 'packaging',
          });
        }
      );

      if (controller.signal.aborted) return;

      triggerBlobDownload(content, null, `${zipName}.zip`);

      completeDownloadTask(taskId, {
        title: t('downloadTask.zipDoneTitle', '素材包已开始保存'),
        subtitle: `${zipName}.zip · ${t('gallery.files', { count: successfulDownloads })}`,
      });
      addToast({ message: t('batchDownload.started'), type: 'success' });
    } catch (err) {
      if (controller.signal.aborted || isAbortError(err)) {
        dismissDownloadTask(taskId);
        return;
      }
      failDownloadTask(taskId, {
        title: t('batchDownload.failed', '打包下载失败'),
        subtitle: `${zipName}.zip`,
      });
      addToast({ message: t('batchDownload.failed'), type: 'error' });
    } finally {
      if (activeController === controller) {
        activeController = null;
      }
      if (activeTaskId === taskId) {
        activeTaskId = null;
      }
      downloading.value = false;
      downloadProgress.value = 0;
    }
  };

  return {
    downloading,
    downloadProgress,
    downloadAll,
    cancelDownload,
  };
}
