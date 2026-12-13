/**
 * 全局下载与导出任务进度状态中心（模块级单例）
 * @module composables/useDownloadProgress
 *
 * 供销售端（ZIP 打包下载）与管理端（订单/客户/货品导出）共用，
 * 驱动全局悬浮精装进度浮卡，告别单调进度条。
 */
import { computed, readonly, ref } from 'vue';

export type DownloadTaskKind = 'zip' | 'excel' | 'file';
export type DownloadTaskStage = 'preparing' | 'fetching' | 'packaging' | 'done' | 'error';
export type DownloadTaskStatus = 'active' | 'done' | 'error';

export interface DownloadTaskItem {
  id: string;
  kind: DownloadTaskKind;
  title: string;
  subtitle: string;
  progress: number;
  indeterminate: boolean;
  stage: DownloadTaskStage;
  status: DownloadTaskStatus;
  createdAt: number;
}

export interface StartDownloadTaskInput {
  kind?: DownloadTaskKind;
  title: string;
  subtitle?: string;
  progress?: number;
  indeterminate?: boolean;
  stage?: DownloadTaskStage;
  onCancel?: () => void;
}

export interface UpdateDownloadTaskPatch {
  title?: string;
  subtitle?: string;
  progress?: number;
  indeterminate?: boolean;
  stage?: DownloadTaskStage;
}

const AUTO_DISMISS_DONE_MS = 2600;
const AUTO_DISMISS_ERROR_MS = 4500;
const MAX_VISIBLE_TASKS = 3;

const tasks = ref<DownloadTaskItem[]>([]);
const dismissTimers = new Map<string, ReturnType<typeof setTimeout>>();
const cancelHandlers = new Map<string, () => void>();
let taskSeq = 0;

function clampProgress(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function clearDismissTimer(id: string): void {
  const timer = dismissTimers.get(id);
  if (timer) {
    clearTimeout(timer);
    dismissTimers.delete(id);
  }
}

function scheduleDismiss(id: string, delayMs: number): void {
  clearDismissTimer(id);
  const timer = setTimeout(() => {
    dismissTimers.delete(id);
    cancelHandlers.delete(id);
    tasks.value = tasks.value.filter((item) => item.id !== id);
  }, delayMs);
  dismissTimers.set(id, timer);
}

export function startDownloadTask(input: StartDownloadTaskInput): string {
  taskSeq += 1;
  const id = `dl-${Date.now()}-${taskSeq}`;
  const item: DownloadTaskItem = {
    id,
    kind: input.kind ?? 'file',
    title: input.title,
    subtitle: input.subtitle ?? '',
    progress: clampProgress(input.progress ?? 0),
    indeterminate: Boolean(input.indeterminate),
    stage: input.stage ?? 'preparing',
    status: 'active',
    createdAt: Date.now(),
  };

  if (typeof input.onCancel === 'function') {
    cancelHandlers.set(id, input.onCancel);
  }

  // 清理被挤出可见窗口的旧任务定时器与取消回调，防止 Map 泄漏
  const keepCount = MAX_VISIBLE_TASKS - 1;
  if (tasks.value.length > keepCount) {
    const evicted = tasks.value.slice(0, tasks.value.length - keepCount);
    for (const old of evicted) {
      clearDismissTimer(old.id);
      cancelHandlers.delete(old.id);
    }
  }

  tasks.value = [...tasks.value.slice(-keepCount), item];
  return id;
}

export function updateDownloadTask(id: string, patch: UpdateDownloadTaskPatch): void {
  const target = tasks.value.find((item) => item.id === id);
  if (!target || target.status !== 'active') return;

  if (patch.title !== undefined) target.title = patch.title;
  if (patch.subtitle !== undefined) target.subtitle = patch.subtitle;
  if (patch.progress !== undefined) target.progress = clampProgress(patch.progress);
  if (patch.indeterminate !== undefined) target.indeterminate = patch.indeterminate;
  if (patch.stage !== undefined) target.stage = patch.stage;
}

export function completeDownloadTask(
  id: string,
  patch: Pick<UpdateDownloadTaskPatch, 'title' | 'subtitle'> = {},
  autoDismissMs = AUTO_DISMISS_DONE_MS
): void {
  const target = tasks.value.find((item) => item.id === id);
  if (!target) return;

  if (patch.title !== undefined) target.title = patch.title;
  if (patch.subtitle !== undefined) target.subtitle = patch.subtitle;
  target.progress = 100;
  target.indeterminate = false;
  target.stage = 'done';
  target.status = 'done';
  cancelHandlers.delete(id);

  if (autoDismissMs > 0) {
    scheduleDismiss(id, autoDismissMs);
  }
}

export function failDownloadTask(
  id: string,
  patch: Pick<UpdateDownloadTaskPatch, 'title' | 'subtitle'> = {},
  autoDismissMs = AUTO_DISMISS_ERROR_MS
): void {
  const target = tasks.value.find((item) => item.id === id);
  if (!target) return;

  if (patch.title !== undefined) target.title = patch.title;
  if (patch.subtitle !== undefined) target.subtitle = patch.subtitle;
  target.indeterminate = false;
  target.stage = 'error';
  target.status = 'error';
  cancelHandlers.delete(id);

  if (autoDismissMs > 0) {
    scheduleDismiss(id, autoDismissMs);
  }
}

export function dismissDownloadTask(id: string): void {
  const target = tasks.value.find((item) => item.id === id);
  clearDismissTimer(id);
  const onCancel = cancelHandlers.get(id);
  cancelHandlers.delete(id);
  tasks.value = tasks.value.filter((item) => item.id !== id);
  if (target?.status === 'active' && onCancel) {
    try {
      onCancel();
    } catch {
      /* 忽略取消回调异常，避免阻断浮卡关闭 */
    }
  }
}

export function clearDownloadTasks(): void {
  for (const timer of dismissTimers.values()) {
    clearTimeout(timer);
  }
  dismissTimers.clear();
  cancelHandlers.clear();
  tasks.value = [];
}

/**
 * 读取 Response 为 Blob 并在支持 Content-Length 时实时回报流式下载进度（0-100）。
 * 若测试 mock 或服务端未提供 ReadableStream / Content-Length，无缝退回 response.blob()。
 */
export async function readResponseBlobWithProgress(
  response: Response,
  onProgress?: (percent: number, loadedBytes: number, totalBytes: number) => void
): Promise<Blob> {
  const contentLengthHeader = response.headers?.get?.('Content-Length');
  const totalBytes = contentLengthHeader ? Number(contentLengthHeader) : 0;
  const reader = response.body?.getReader?.();

  if (!reader || !Number.isFinite(totalBytes) || totalBytes <= 0) {
    return response.blob();
  }

  const chunks: BlobPart[] = [];
  let loadedBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        loadedBytes += value.byteLength;
        const percent = Math.min(99, Math.round((loadedBytes / totalBytes) * 100));
        onProgress?.(percent, loadedBytes, totalBytes);
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* stream 可能已被取消或释放 */
    }
  }

  onProgress?.(100, loadedBytes, totalBytes);
  const contentType = response.headers?.get?.('Content-Type') || 'application/octet-stream';
  return new Blob(chunks, { type: contentType });
}

export function useDownloadProgress() {
  const hasTasks = computed(() => tasks.value.length > 0);
  const hasActiveTasks = computed(() => tasks.value.some((item) => item.status === 'active'));

  return {
    tasks: readonly(tasks),
    hasTasks,
    hasActiveTasks,
    startDownloadTask,
    updateDownloadTask,
    completeDownloadTask,
    failDownloadTask,
    dismissDownloadTask,
    clearDownloadTasks,
  };
}
