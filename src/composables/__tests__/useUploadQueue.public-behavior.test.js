import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises } from '@vue/test-utils';
import { useUploadQueue } from '../useUploadQueue';

const mocks = vi.hoisted(() => ({
  addToast: vi.fn(),
  requestAuth: vi.fn(),
  compressImage: vi.fn(),
  refreshSession: vi.fn(),
  clearSessionState: vi.fn(),
  getAuthEpoch: vi.fn(() => 1),
  xhrInstances: [],
}));

vi.mock('@/utils/common', () => ({
  generateRandomId: (prefix) => `${prefix}-fixed-id`,
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ addToast: mocks.addToast }),
}));

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    t: (key, args) => {
      if (key === 'uploadQueue.fileTooLarge') return `too large ${args.count}`;
      return key;
    },
  }),
}));

vi.mock('@/composables/useRequestAdapters', () => ({
  useRequestAdapters: () => ({ requestAuth: mocks.requestAuth }),
}));

vi.mock('@/composables/useAuth', () => ({
  useAuth: () => ({
    refreshSession: mocks.refreshSession,
    clearSessionState: mocks.clearSessionState,
    getAuthEpoch: mocks.getAuthEpoch,
  }),
}));

vi.mock('@/composables/useImageCompression', () => ({
  useImageCompression: () => ({
    compressImage: mocks.compressImage,
  }),
}));

class MockXMLHttpRequest {
  constructor() {
    this.upload = { onprogress: null };
    this.withCredentials = false;
    this.status = 0;
    this.responseText = '';
    this.method = null;
    this.url = null;
    this.async = true;
    this.sentBody = null;
    this.aborted = false;
    this.onload = null;
    this.onerror = null;
    this.ontimeout = null;
    this.onabort = null;
    this.timeout = 0;
    this.requestHeaders = {};
    mocks.xhrInstances.push(this);
  }

  open(method, url, async = true) {
    this.method = method;
    this.url = url;
    this.async = async;
  }

  setRequestHeader(name, value) {
    this.requestHeaders[name] = value;
  }

  send(body) {
    this.sentBody = body;
  }

  abort() {
    this.aborted = true;
    this.onabort?.();
  }
}

describe('useUploadQueue public behavior', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.xhrInstances.length = 0;
    mocks.compressImage.mockImplementation(async (file, onProgress) => {
      onProgress?.(35);
      return {
        file,
        hash: 'compressed-hash',
        originalHash: 'original-hash',
      };
    });
    vi.stubGlobal('XMLHttpRequest', MockXMLHttpRequest);
    vi.stubGlobal('crypto', {
      subtle: {
        digest: vi.fn(async () => new Uint8Array([1, 2, 3, 4]).buffer),
      },
    });
    const queueApi = useUploadQueue();
    queueApi.clearAll();
    queueApi.isMinimized.value = false;
  });

  it('derives queue summary state from mixed upload items', () => {
    const queueApi = useUploadQueue();
    queueApi.queue.value = [
      { id: '1', status: 'uploading', progress: 50, size: 1000, speed: 200 },
      { id: '2', status: 'pending', progress: 0, size: 2000, speed: 0 },
      { id: '3', status: 'success', progress: 100, size: 500, speed: 0 },
      { id: '4', status: 'error', progress: 25, size: 1000, speed: 0 },
    ];

    expect(queueApi.hasItems.value).toBe(true);
    expect(queueApi.overallProgress.value).toBe(43);
    expect(queueApi.activeCount.value).toBe(1);
    expect(queueApi.pendingCount.value).toBe(1);
    expect(queueApi.completedCount.value).toBe(1);
    expect(queueApi.totalSpeed.value).toBe(200);
    expect(queueApi.estimatedTimeRemaining.value).toBe(13);
  });

  it('warns when adding files without folder or space target', () => {
    const queueApi = useUploadQueue();
    const file = new File(['demo'], 'demo.jpg', { type: 'image/jpeg' });

    queueApi.addFiles([file], '');

    expect(mocks.addToast).toHaveBeenCalledWith({
      message: 'uploadQueue.selectFolderFirst',
      type: 'warning',
    });
    expect(queueApi.queue.value).toEqual([]);
  });

  it('rejects oversized files before queueing them', () => {
    const queueApi = useUploadQueue();
    const hugeFile = {
      name: 'huge.zip',
      size: 100 * 1024 * 1024 + 1,
      type: 'application/zip',
    };

    queueApi.addFiles([hugeFile], 'root');

    expect(mocks.addToast).toHaveBeenCalledWith({
      message: 'too large 1: huge.zip ',
      type: 'error',
      duration: 5000,
    });
    expect(queueApi.queue.value).toEqual([]);
  });

  it('removes active items, clears completed items, and aborts full reset', () => {
    const queueApi = useUploadQueue();
    const abortUploading = vi.fn();
    const abortSecond = vi.fn();

    queueApi.queue.value = [
      { id: '1', status: 'uploading', progress: 20, xhr: { abort: abortUploading } },
      { id: '2', status: 'success', progress: 100, xhr: null },
      { id: '3', status: 'uploading', progress: 40, xhr: { abort: abortSecond } },
    ];
    queueApi.isUploading.value = true;

    queueApi.removeFile('1');
    expect(abortUploading).toHaveBeenCalled();
    expect(queueApi.queue.value.map((item) => item.id)).toEqual(['2', '3']);

    queueApi.clearCompleted();
    expect(queueApi.queue.value.map((item) => item.id)).toEqual(['3']);

    queueApi.clearAll();
    expect(abortSecond).toHaveBeenCalled();
    expect(queueApi.queue.value).toEqual([]);
    expect(queueApi.isUploading.value).toBe(false);
  });

  it('registers and unregisters folder refresh callbacks without throwing', () => {
    const queueApi = useUploadQueue();
    const refresh = vi.fn();

    expect(() => queueApi.registerFolderRefresh('folder-1', refresh)).not.toThrow();
    expect(() => queueApi.unregisterFolderRefresh('folder-1')).not.toThrow();
    expect(() => queueApi.unregisterFolderRefresh('')).not.toThrow();
  });

  it('deduplicates compressed images via hash precheck and refreshes the folder callback', async () => {
    const queueApi = useUploadQueue();
    const refresh = vi.fn();
    const image = new File(['image'], 'photo.jpg', { type: 'image/jpeg' });

    queueApi.registerFolderRefresh('folder-1', refresh);
    queueApi.isMinimized.value = true;
    // R2（审查 F-2）：预检命中后必须再调用服务端 instant-upload 认领建行
    mocks.requestAuth
      .mockResolvedValueOnce({
        json: () =>
          Promise.resolve({
            success: true,
            data: {
              exists: true,
              file: { id: 'existing-file' },
            },
          }),
      })
      .mockResolvedValueOnce({
        json: () =>
          Promise.resolve({
            success: true,
            data: {
              exists: true,
              file: { id: 'instant-file-1', name: 'photo.jpg' },
            },
          }),
      });

    queueApi.addFiles([image], 'folder-1');
    await flushPromises();

    expect(queueApi.isMinimized.value).toBe(false);
    expect(mocks.compressImage).toHaveBeenCalledTimes(1);
    expect(mocks.requestAuth).toHaveBeenCalledWith(
      '/api/manage/files/check-hash',
      expect.objectContaining({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ original_hash: 'original-hash' }),
        signal: expect.any(AbortSignal),
      })
    );
    // R2 + P2-6：秒传命中必须发生服务端建行调用（instant-upload），并透传独立 AbortSignal 与 Idempotency-Key
    expect(mocks.requestAuth).toHaveBeenCalledWith(
      '/api/manage/files/instant-upload',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'Content-Type': 'application/json',
          'Idempotency-Key': expect.stringMatching(/^idem-/),
        }),
        body: JSON.stringify({
          original_hash: 'original-hash',
          folderId: 'folder-1',
          name: 'photo.jpg',
        }),
        signal: expect.any(AbortSignal),
      })
    );
    expect(queueApi.queue.value[0]).toEqual(
      expect.objectContaining({
        status: 'success',
        progress: 100,
        hash: 'compressed-hash',
        originalHash: 'original-hash',
      })
    );
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(mocks.addToast).toHaveBeenCalledWith({
      message: 'photo.jpg uploadQueue.instantUpload',
      type: 'success',
      duration: 2000,
    });
    // 服务端已建行，不应再有 XHR 上传
    expect(mocks.xhrInstances).toHaveLength(0);
  });

  it('falls back to a full upload when the server refuses the instant-upload claim', async () => {
    const queueApi = useUploadQueue();
    const refresh = vi.fn();
    const image = new File(['image'], 'photo.jpg', { type: 'image/jpeg' });

    queueApi.registerFolderRefresh('folder-3', refresh);
    // 预检命中，但服务端认领失败（同源内容被并发清理/无 blob）→ 必须回退完整上传
    mocks.requestAuth
      .mockResolvedValueOnce({
        json: () =>
          Promise.resolve({
            success: true,
            data: {
              exists: true,
              file: { id: 'existing-file' },
            },
          }),
      })
      .mockResolvedValueOnce({
        json: () =>
          Promise.resolve({
            success: true,
            data: { exists: false },
          }),
      });

    queueApi.addFiles([image], 'folder-3');
    await flushPromises();

    expect(mocks.requestAuth).toHaveBeenCalledTimes(2);
    const fallbackXhr = mocks.xhrInstances[0];
    expect(fallbackXhr).toBeDefined();
    expect(fallbackXhr.method).toBe('POST');
    expect(fallbackXhr.url).toContain('/api/manage/folders/folder-3/upload');

    fallbackXhr.status = 200;
    fallbackXhr.responseText = JSON.stringify({ success: true });
    fallbackXhr.onload?.();
    await flushPromises();

    expect(queueApi.queue.value[0]).toEqual(
      expect.objectContaining({
        status: 'success',
        progress: 100,
      })
    );
  });

  it('uploads images through xhr with space options and reports parse failures for bad responses', async () => {
    const queueApi = useUploadQueue();
    const refresh = vi.fn();
    const image = new File(['image'], 'poster.png', { type: 'image/png' });

    queueApi.registerFolderRefresh('folder-2', refresh);
    // R2：spaceId 上传跳过 check-hash/instant-upload 预检（空间关联由
    // manage/upload 服务端处理），不消费 requestAuth mock

    queueApi.addFiles([image], 'folder-2', { spaceId: 'space-1' });
    await flushPromises();

    const successXhr = mocks.xhrInstances[0];
    expect(successXhr.method).toBe('POST');
    expect(successXhr.url).toContain('/api/manage/upload');
    expect(successXhr.url).toContain('contentHash=compressed-hash');
    expect(successXhr.url).toContain('originalHash=original-hash');
    expect(successXhr.url).toContain('spaceId=space-1');

    successXhr.upload.onprogress?.({
      lengthComputable: true,
      loaded: 50,
      total: 100,
    });
    successXhr.status = 200;
    successXhr.responseText = JSON.stringify({ success: true });
    successXhr.onload?.();
    await flushPromises();

    expect(queueApi.queue.value[0]).toEqual(
      expect.objectContaining({
        status: 'success',
        progress: 100,
      })
    );
    expect(refresh).toHaveBeenCalledTimes(1);

    queueApi.clearAll();
    mocks.requestAuth.mockResolvedValueOnce({
      json: () =>
        Promise.resolve({
          success: true,
          data: {
            exists: false,
          },
        }),
    });

    queueApi.addFiles([image], 'folder-2');
    await flushPromises();

    const failedXhr = mocks.xhrInstances[1];
    failedXhr.status = 200;
    failedXhr.responseText = '{invalid-json';
    failedXhr.onload?.();
    await flushPromises();

    expect(queueApi.queue.value[0]).toEqual(
      expect.objectContaining({
        status: 'error',
        error: 'uploadQueue.parseError',
      })
    );

    mocks.requestAuth.mockImplementation(async (url) => {
      // R2：秒传命中后走两次请求——check-hash 预检 + instant-upload 认领建行。
      // 按端点分发响应，避免并发上传下 mock 顺序耦合
      if (String(url).includes('instant-upload')) {
        return {
          json: () =>
            Promise.resolve({
              success: true,
              data: { exists: true, file: { id: 'existing-file-2' } },
            }),
        };
      }
      return {
        json: () =>
          Promise.resolve({
            success: true,
            data: { exists: true, file: { id: 'existing-file-2' } },
          }),
      };
    });

    queueApi.retryFile(queueApi.queue.value[0].id);
    await flushPromises();

    expect(queueApi.queue.value[0]).toEqual(
      expect.objectContaining({
        status: 'success',
        progress: 100,
        error: null,
      })
    );
  });

  it('retries all failed uploads and reprocesses them immediately', async () => {
    const queueApi = useUploadQueue();
    const imageOne = new File(['one'], 'one.jpg', { type: 'image/jpeg' });
    const imageTwo = new File(['two'], 'two.jpg', { type: 'image/jpeg' });
    queueApi.queue.value = [
      {
        id: '1',
        file: imageOne,
        name: imageOne.name,
        size: imageOne.size,
        folderId: 'root',
        progress: 22,
        status: 'error',
        error: 'bad',
        speed: 50,
        hash: 'hash-1',
        options: {},
      },
      {
        id: '2',
        file: imageTwo,
        name: imageTwo.name,
        size: imageTwo.size,
        folderId: 'root',
        progress: 91,
        status: 'error',
        error: 'worse',
        speed: 99,
        hash: 'hash-2',
        options: {},
      },
      { id: '3', status: 'success', progress: 100, error: null, speed: 0, hash: 'hash-3' },
    ];

    mocks.requestAuth.mockImplementation(async (url) => {
      // R2：每个文件先 check-hash 预检、命中后 instant-upload 认领建行。
      // 按端点分发响应，避免两个并发上传的 mock 顺序耦合
      const payload =
        String(url).includes('instant-upload')
          ? { exists: true, file: { id: `existing-${Math.random().toString(36).slice(2, 8)}` } }
          : { exists: true, file: { id: 'prefetched' } };
      return { json: () => Promise.resolve({ success: true, data: payload }) };
    });

    queueApi.retryAllFailed();
    await flushPromises();

    expect(queueApi.queue.value[0]).toEqual(
      expect.objectContaining({
        id: '1',
        status: 'success',
        progress: 100,
        error: null,
        speed: 0,
      })
    );
    expect(queueApi.queue.value[1]).toEqual(
      expect.objectContaining({
        id: '2',
        status: 'success',
        progress: 100,
        error: null,
        speed: 0,
      })
    );
    expect(queueApi.queue.value[2]).toEqual(
      expect.objectContaining({
        id: '3',
        status: 'success',
        progress: 100,
        hash: 'hash-3',
      })
    );
  });

  it('cancels compressing items without starting XHR or leaking concurrency slots', async () => {
    let resolveFirstCompress;
    let firstCall = true;
    mocks.compressImage.mockImplementation((file) => {
      if (firstCall) {
        firstCall = false;
        return new Promise((resolve) => {
          resolveFirstCompress = () =>
            resolve({ file, hash: 'h-cancelled', originalHash: 'oh-cancelled' });
        });
      }
      return Promise.resolve({ file, hash: 'h-next', originalHash: 'oh-next' });
    });

    const queueApi = useUploadQueue();
    const img1 = new File(['one'], 'cancelled.jpg', { type: 'image/jpeg' });
    const img2 = new File(['two'], 'second.jpg', { type: 'image/jpeg' });

    queueApi.addFiles([img1], 'folder-1', { spaceId: 'sp-1' });
    expect(queueApi.queue.value[0].status).toBe('compressing');

    const cancelledId = queueApi.queue.value[0].id;
    queueApi.removeFile(cancelledId);

    // 压缩异步返回后绝不能继续发 XHR
    resolveFirstCompress();
    await flushPromises();
    expect(mocks.xhrInstances).toHaveLength(0);

    // 并发槽位已释放，后续文件可以正常触发上传
    queueApi.addFiles([img2], 'folder-1', { spaceId: 'sp-1' });
    await flushPromises();

    expect(mocks.xhrInstances).toHaveLength(1);
    expect(mocks.xhrInstances[0].timeout).toBeGreaterThan(0);
    expect(mocks.xhrInstances[0].requestHeaders['Idempotency-Key']).toMatch(/^idem-/);
  });

  it('marks item as error and releases slot on XHR timeout', async () => {
    const queueApi = useUploadQueue();
    const img = new File(['one'], 'slow.jpg', { type: 'image/jpeg' });

    queueApi.addFiles([img], 'folder-1', { spaceId: 'sp-1' });
    await flushPromises();

    const xhr = mocks.xhrInstances[0];
    expect(xhr.timeout).toBeGreaterThan(0);
    xhr.ontimeout?.();
    await flushPromises();

    expect(queueApi.queue.value[0].status).toBe('error');
    expect(queueApi.isUploading.value).toBe(false);
  });

  it('preserves immutable originalFile across retries, fills concurrency pool with while loop, and retries XHR 401 with same Idempotency-Key', async () => {
    const queueApi = useUploadQueue();
    const rawOriginal = new File(['raw-pixels'], 'raw.jpg', { type: 'image/jpeg' });
    const compressedFile = new File(['compressed-v1'], 'raw-c.jpg', { type: 'image/jpeg' });

    mocks.compressImage.mockImplementation(async (inputFile) => ({
      file: compressedFile,
      hash: 'c-hash',
      originalHash: 'o-hash',
      inputSeen: inputFile,
    }));

    // 1. 失败重试必须始终传入原始 rawOriginal，绝不把已压缩的 compressedFile 二次压缩
    queueApi.addFiles([rawOriginal], 'folder-1', { spaceId: 'sp-retry' });
    await flushPromises();
    expect(mocks.compressImage).toHaveBeenNthCalledWith(1, rawOriginal, expect.any(Function));

    const firstXhr = mocks.xhrInstances[0];
    firstXhr.status = 500;
    firstXhr.responseText = JSON.stringify({ error: '存储繁忙' });
    firstXhr.onload?.();
    await flushPromises();

    expect(queueApi.queue.value[0].status).toBe('error');
    expect(queueApi.queue.value[0].error).toBe('存储繁忙');

    // 重试并模拟 XHR 401 -> 单飞 refreshSession -> 同幂等键重放成功
    mocks.refreshSession.mockResolvedValueOnce(true);
    queueApi.retryFile(queueApi.queue.value[0].id);
    await flushPromises();
    expect(mocks.compressImage).toHaveBeenNthCalledWith(2, rawOriginal, expect.any(Function));

    const xhr401 = mocks.xhrInstances[1];
    const idemKey1 = xhr401.requestHeaders['Idempotency-Key'];
    xhr401.status = 401;
    xhr401.responseText = JSON.stringify({ error: 'Expired' });
    xhr401.onload?.();
    await flushPromises();

    expect(mocks.refreshSession).toHaveBeenCalledTimes(1);
    const xhrReplayed = mocks.xhrInstances[2];
    expect(xhrReplayed).toBeDefined();
    expect(xhrReplayed.requestHeaders['Idempotency-Key']).toBe(idemKey1);
    xhrReplayed.status = 200;
    xhrReplayed.responseText = JSON.stringify({ success: true });
    xhrReplayed.onload?.();
    await flushPromises();

    expect(queueApi.queue.value[0].status).toBe('success');

    // 2. 并发池填满验证（3 个文件同时进入 compressing 且计入 activeCount）
    queueApi.clearAll();
    mocks.compressImage.mockImplementation(() => new Promise(() => {}));
    const files = [1, 2, 3, 4].map(
      (i) => new File([`img-${i}`], `img-${i}.jpg`, { type: 'image/jpeg' })
    );
    queueApi.addFiles(files, 'folder-1', { spaceId: 'sp-pool' });
    expect(queueApi.activeCount.value).toBe(3);
    expect(queueApi.pendingCount.value).toBe(1);
    queueApi.clearAll();
  });

  it('aborts in-flight claimInstantUpload AbortSignal on removeFile and prevents ghost file or fallback XHR', async () => {
    let capturedClaimSignal;
    let resolveClaim;
    mocks.requestAuth
      .mockResolvedValueOnce({
        json: () =>
          Promise.resolve({
            success: true,
            data: { exists: true, file: { id: 'existing-file' } },
          }),
      })
      .mockImplementationOnce((_url, options) => {
        capturedClaimSignal = options.signal;
        return new Promise((resolve) => {
          resolveClaim = resolve;
        });
      });

    const queueApi = useUploadQueue();
    const img = new File(['image'], 'cancel-claim.jpg', { type: 'image/jpeg' });
    queueApi.addFiles([img], 'folder-claim');
    await flushPromises();

    expect(capturedClaimSignal).toBeDefined();
    expect(capturedClaimSignal.aborted).toBe(false);

    // 在秒传认领阶段取消任务：独立 AbortController 立即中止，不回退 XHR 也不泄露槽位
    queueApi.removeFile(queueApi.queue.value[0].id);
    expect(capturedClaimSignal.aborted).toBe(true);

    resolveClaim({
      json: () => Promise.resolve({ success: true, data: { exists: true, file: { id: 'ghost' } } }),
    });
    await flushPromises();

    expect(mocks.xhrInstances).toHaveLength(0);
    expect(queueApi.isUploading.value).toBe(false);
  });
});
