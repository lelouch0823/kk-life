import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearDownloadTasks,
  completeDownloadTask,
  dismissDownloadTask,
  failDownloadTask,
  readResponseBlobWithProgress,
  startDownloadTask,
  updateDownloadTask,
  useDownloadProgress,
} from '../useDownloadProgress';

describe('useDownloadProgress', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    clearDownloadTasks();
  });

  afterEach(() => {
    clearDownloadTasks();
    vi.useRealTimers();
  });

  it('tracks task lifecycle from preparing to fetching, packaging, done, and auto-dismiss', () => {
    const { tasks, hasTasks, hasActiveTasks } = useDownloadProgress();

    expect(hasTasks.value).toBe(false);
    expect(hasActiveTasks.value).toBe(false);

    const id = startDownloadTask({
      kind: 'zip',
      title: '正在打包图鉴素材',
      subtitle: '0 / 4',
      progress: 5,
      stage: 'preparing',
    });

    expect(hasTasks.value).toBe(true);
    expect(hasActiveTasks.value).toBe(true);
    expect(tasks.value[0]).toMatchObject({
      id,
      kind: 'zip',
      progress: 5,
      stage: 'preparing',
      status: 'active',
    });

    updateDownloadTask(id, { progress: 48, stage: 'fetching', subtitle: '2 / 4 · a.jpg' });
    expect(tasks.value[0].progress).toBe(48);
    expect(tasks.value[0].stage).toBe('fetching');

    completeDownloadTask(id, { title: '素材包已开始保存', subtitle: 'lookbook.zip' }, 2000);
    expect(tasks.value[0]).toMatchObject({
      progress: 100,
      stage: 'done',
      status: 'done',
      title: '素材包已开始保存',
    });
    expect(hasActiveTasks.value).toBe(false);

    vi.advanceTimersByTime(2000);
    expect(hasTasks.value).toBe(false);
  });

  it('marks task failed and supports manual dismissal', () => {
    const { tasks } = useDownloadProgress();
    const id = startDownloadTask({ kind: 'excel', title: '导出订单' });

    failDownloadTask(id, { title: '导出失败', subtitle: 'orders.csv' }, 5000);
    expect(tasks.value[0].status).toBe('error');
    expect(tasks.value[0].stage).toBe('error');

    dismissDownloadTask(id);
    expect(tasks.value).toHaveLength(0);
  });

  it('streams blob with progress callbacks when Content-Length and ReadableStream exist', async () => {
    const chunkA = new Uint8Array([1, 2, 3, 4]);
    const chunkB = new Uint8Array([5, 6, 7, 8]);
    let index = 0;
    const chunks = [chunkA, chunkB];

    const fakeResponse = {
      headers: {
        get: (name) => {
          if (name === 'Content-Length') return '8';
          if (name === 'Content-Type') return 'text/csv';
          return null;
        },
      },
      body: {
        getReader: () => ({
          read: async () => {
            if (index < chunks.length) {
              return { done: false, value: chunks[index++] };
            }
            return { done: true, value: undefined };
          },
        }),
      },
      blob: vi.fn(),
    };

    const reports = [];
    const blob = await readResponseBlobWithProgress(fakeResponse, (pct) => reports.push(pct));

    expect(blob.size).toBe(8);
    expect(blob.type).toBe('text/csv');
    expect(reports).toEqual([50, 99, 100]);
    expect(fakeResponse.blob).not.toHaveBeenCalled();
  });

  it('falls back gracefully to response.blob() when Content-Length is unavailable', async () => {
    const fallbackBlob = new Blob(['hello'], { type: 'text/plain' });
    const fakeResponse = {
      headers: { get: () => null },
      body: null,
      blob: vi.fn().mockResolvedValue(fallbackBlob),
    };

    const result = await readResponseBlobWithProgress(fakeResponse);
    expect(result).toBe(fallbackBlob);
    expect(fakeResponse.blob).toHaveBeenCalledTimes(1);
  });
});
