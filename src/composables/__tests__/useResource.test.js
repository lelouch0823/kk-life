import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useResource } from '../useResource';

const mockAuthFetch = vi.fn();
const mockAddToast = vi.fn();

vi.mock('../useAuth', () => ({
  useAuth: () => ({ authFetch: mockAuthFetch }),
}));

vi.mock('../useToast', () => ({
  useToast: () => ({ addToast: mockAddToast }),
}));

vi.mock('../useI18n', () => ({
  useI18n: () => ({ t: (key) => key }),
}));

describe('useResource Composable Full Coverage', () => {
  const apiEndpoint = '/api/test';

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should not emit onScopeDispose warning when used outside component scope', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    useResource(apiEndpoint);

    const warnedAboutScopeDispose = warnSpy.mock.calls.some((args) =>
      args.some((arg) =>
        String(arg).includes('onScopeDispose() is called when there is no active effect scope')
      )
    );
    expect(warnedAboutScopeDispose).toBe(false);
    warnSpy.mockRestore();
  });

  it('updateItem should handle AbortError', async () => {
    const abortErr = new Error('Aborted');
    abortErr.name = 'AbortError';
    mockAuthFetch.mockRejectedValue(abortErr);

    const { updateItem } = useResource(apiEndpoint);
    const res = await updateItem(1, {});
    expect(res).toBe(false);
  });

  it('deleteItem should handle AbortError', async () => {
    const abortErr = new Error('Aborted');
    abortErr.name = 'AbortError';
    mockAuthFetch.mockRejectedValue(abortErr);

    const { items, deleteItem } = useResource(apiEndpoint);
    items.value = [{ id: 1 }];
    const res = await deleteItem(1);
    expect(res).toBe(false);
  });

  it('abort should call abortController.abort', () => {
    const { abort } = useResource(apiEndpoint);
    abort();
    // Since it's internal we don't directly verify controller, but we can verify it doesn't crash
  });

  it('loadItems starting mid-flight does not abort an in-flight updateItem', async () => {
    let resolveList;
    let resolveUpdate;
    mockAuthFetch
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveUpdate = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveList = resolve;
          })
      );

    const resource = useResource('/api/mutation-isolation', { cache: false });
    resource.items.value = [{ id: 1, name: 'old' }];

    // 变更先发出，随后列表刷新（旧实现会中止共享 signal，把在途变更一起取消）
    const updatePending = resource.updateItem(1, { name: 'new' });
    const listPending = resource.loadItems({}, true);

    resolveList({ json: () => Promise.resolve({ success: true, data: [] }) });
    await expect(listPending).resolves.toBe(true);

    // 列表刷新完成后，在途变更仍应正常完成，而不是被 AbortError 静默吞掉
    resolveUpdate({ json: () => Promise.resolve({ success: true }) });
    await expect(updatePending).resolves.toBe(true);
    expect(mockAddToast).toHaveBeenCalledWith({ message: 'common.updated', type: 'success' });
  });

  it('loadItems starting mid-flight does not abort an in-flight rawRequest mutation', async () => {
    let resolveList;
    let resolveMutation;
    mockAuthFetch
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveMutation = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveList = resolve;
          })
      );

    const resource = useResource('/api/raw-isolation', { cache: false });

    const mutationPending = resource.rawRequest('/1/status', { method: 'PATCH', body: '{}' });
    const listPending = resource.loadItems({}, true);

    resolveList({ json: () => Promise.resolve({ success: true, data: [] }) });
    await expect(listPending).resolves.toBe(true);

    resolveMutation({ json: () => Promise.resolve({ success: true }) });
    await expect(mutationPending).resolves.toMatchObject({ success: true });
  });

  it('rawRequest should use subPath correctly', async () => {
    mockAuthFetch.mockResolvedValue({ json: () => Promise.resolve({ data: 'ok' }) });
    const { rawRequest } = useResource(apiEndpoint);

    let res = await rawRequest('/sub', { method: 'POST' });
    expect(res.data).toBe('ok');
    expect(mockAuthFetch).toHaveBeenCalledWith(
      `${apiEndpoint}/sub`,
      expect.objectContaining({ method: 'POST' })
    );

    await rawRequest();
    expect(mockAuthFetch).toHaveBeenCalledWith(apiEndpoint, expect.anything());
  });

  it('loadItems should retry on failure', async () => {
    mockAuthFetch.mockRejectedValueOnce(new Error('Fail')).mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ success: true, data: [] }),
    });
    const { loadItems } = useResource(apiEndpoint, { retryCount: 1, retryDelay: 10 });
    await loadItems();
    expect(mockAuthFetch).toHaveBeenCalledTimes(2);
  });

  it('loadItems should support nested paths, pagination metadata, and cache hits', async () => {
    mockAuthFetch.mockResolvedValueOnce({
      json: () =>
        Promise.resolve({
          success: true,
          data: {
            orders: [{ id: 'order-1' }],
          },
          pagination: { page: 2, limit: 5, total: 7, totalPages: 2 },
        }),
    });

    const resource = useResource('/api/nested-orders', { listPath: 'data.orders' });
    const first = await resource.loadItems({ page: 2, limit: 5 });
    const second = await resource.loadItems({ page: 2, limit: 5 });

    expect(first).toBe(true);
    expect(second).toBe(true);
    expect(resource.items.value).toEqual([{ id: 'order-1' }]);
    expect(resource.pagination).toMatchObject({ page: 2, limit: 5, total: 7, totalPages: 2 });
    expect(mockAuthFetch).toHaveBeenCalledTimes(1);
  });

  it('loadItems should support subKey payloads and expose API payload errors', async () => {
    mockAuthFetch
      .mockResolvedValueOnce({
        json: () =>
          Promise.resolve({
            success: true,
            data: {
              items: [{ id: 'space-1' }],
            },
          }),
      })
      .mockResolvedValueOnce({
        json: () =>
          Promise.resolve({
            success: false,
            message: 'bad payload',
          }),
      });

    const nested = useResource('/api/spaces-with-subkey', { subKey: 'items' });
    const errored = useResource('/api/spaces-error');

    await expect(nested.loadItems({}, true)).resolves.toBe(true);
    expect(nested.items.value).toEqual([{ id: 'space-1' }]);

    await expect(errored.loadItems({}, true)).resolves.toBe(false);
    expect(errored.error.value).toBe('bad payload');
    expect(mockAddToast).toHaveBeenCalledWith({ message: 'bad payload', type: 'error' });
  });

  it('loadItems should not retry when forbidden and should expose forbidden state', async () => {
    const forbiddenError = new Error('权限不足: products:manage');
    forbiddenError.status = 403;
    forbiddenError.data = { error: '权限不足: products:manage' };
    mockAuthFetch.mockRejectedValue(forbiddenError);

    const { loadItems, error, errorCode } = useResource('/api/test-forbidden', {
      retryCount: 2,
      retryDelay: 10,
    });
    const ok = await loadItems({}, true);

    expect(ok).toBe(false);
    expect(mockAuthFetch).toHaveBeenCalledTimes(1);
    expect(errorCode.value).toBe('FORBIDDEN');
    expect(error.value).toContain('权限不足');
  });

  it('loadItems should retry when rate limited (429)', async () => {
    const rateLimitError = new Error('Too Many Requests');
    rateLimitError.status = 429;
    mockAuthFetch.mockRejectedValueOnce(rateLimitError).mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ success: true, data: [] }),
    });

    const { loadItems } = useResource('/api/test-rate-limit', { retryCount: 1, retryDelay: 10 });
    const ok = await loadItems({}, true);

    expect(ok).toBe(true);
    expect(mockAuthFetch).toHaveBeenCalledTimes(2);
  });

  it('loadItems should not retry on non-retriable 4xx (404)', async () => {
    const notFoundError = new Error('Not Found');
    notFoundError.status = 404;
    mockAuthFetch.mockRejectedValue(notFoundError);

    const { loadItems, errorCode } = useResource('/api/test-not-found', {
      retryCount: 2,
      retryDelay: 10,
    });
    const ok = await loadItems({}, true);

    expect(ok).toBe(false);
    expect(mockAuthFetch).toHaveBeenCalledTimes(1);
    expect(errorCode.value).toBe('NOT_FOUND');
  });

  it('loadItems should expose unauthorized and server error states without forbidden toast leakage', async () => {
    const unauthorized = new Error('Unauthorized');
    unauthorized.status = 401;
    const serverError = new Error('Server exploded');
    serverError.status = 500;

    mockAuthFetch
      .mockRejectedValueOnce(unauthorized)
      .mockRejectedValueOnce(serverError)
      .mockResolvedValueOnce({
        json: () => Promise.resolve({ success: true, data: [] }),
      });

    const unauthorizedResource = useResource('/api/test-unauthorized', { retryCount: 0 });
    const serverResource = useResource('/api/test-server', { retryCount: 0 });

    await unauthorizedResource.loadItems({}, true);
    await serverResource.loadItems({}, true);

    expect(unauthorizedResource.errorCode.value).toBe('UNAUTHORIZED');
    expect(serverResource.errorCode.value).toBe('SERVER_ERROR');
    expect(mockAddToast).toHaveBeenCalledWith({
      message: 'common.error.server_error',
      type: 'error',
    });
  });

  it('createItem should handle success, backend failure, and network failure', async () => {
    mockAuthFetch
      .mockResolvedValueOnce({
        json: () => Promise.resolve({ success: true, data: { id: 1 } }),
      })
      .mockResolvedValueOnce({
        json: () => Promise.resolve({ success: false, error: 'create failed' }),
      })
      .mockRejectedValueOnce(new Error('network down'));

    const resource = useResource('/api/create-check');

    await expect(resource.createItem({ name: 'ok' })).resolves.toEqual({ id: 1 });
    await expect(resource.createItem({ name: 'bad' })).resolves.toBeNull();
    await expect(resource.createItem({ name: 'net' })).resolves.toBeNull();

    expect(mockAddToast).toHaveBeenCalledWith({ message: 'common.created', type: 'success' });
    expect(mockAddToast).toHaveBeenCalledWith({ message: 'create failed', type: 'error' });
    expect(mockAddToast).toHaveBeenCalledWith({ message: 'common.networkError', type: 'error' });
  });

  it('updateItem should optimistically update and rollback on backend failure', async () => {
    const resource = useResource('/api/update-check');
    resource.items.value = [{ id: 1, name: 'old' }];

    mockAuthFetch
      .mockResolvedValueOnce({
        json: () => Promise.resolve({ success: true }),
      })
      .mockResolvedValueOnce({
        json: () => Promise.resolve({ success: false, error: 'update failed' }),
      });

    await expect(resource.updateItem(1, { name: 'new' })).resolves.toBe(true);
    expect(resource.items.value[0]).toEqual({ id: 1, name: 'new' });

    resource.items.value = [{ id: 1, name: 'stable' }];
    await expect(resource.updateItem(1, { name: 'broken' })).resolves.toBe(false);
    expect(resource.items.value[0]).toEqual({ id: 1, name: 'stable' });
    expect(mockAddToast).toHaveBeenCalledWith({ message: 'update failed', type: 'error' });
  });

  it('deleteItem should rollback on failure and short-circuit when the item is missing', async () => {
    const resource = useResource('/api/delete-check');
    resource.items.value = [{ id: 1, name: 'item-1' }];
    resource.pagination.total = 1;

    mockAuthFetch.mockResolvedValueOnce({
      json: () => Promise.resolve({ success: false, error: 'delete failed' }),
    });

    await expect(resource.deleteItem(1)).resolves.toBe(false);
    expect(resource.items.value).toEqual([{ id: 1, name: 'item-1' }]);
    expect(resource.pagination.total).toBe(1);
    expect(mockAddToast).toHaveBeenCalledWith({ message: 'delete failed', type: 'error' });
    await expect(resource.deleteItem(999)).resolves.toBe(false);
  });

  it('guards loading state with request sequence when an older loadItems aborts after a newer one starts', async () => {
    let rejectFirst;
    let resolveSecond;

    mockAuthFetch
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectFirst = reject;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          })
      );

    const resource = useResource('/api/race-loading', { cache: false, retryCount: 0 });
    const firstPromise = resource.loadItems({ page: 1 });
    const secondPromise = resource.loadItems({ page: 2 });

    expect(resource.loading.value).toBe(true);

    const abortErr = new Error('Aborted');
    abortErr.name = 'AbortError';
    rejectFirst(abortErr);
    await firstPromise;

    // 旧请求结束绝不能把新在途请求的 loading 置为 false
    expect(resource.loading.value).toBe(true);

    resolveSecond({
      json: () => Promise.resolve({ success: true, data: [{ id: 'p2' }] }),
    });
    await expect(secondPromise).resolves.toBe(true);
    expect(resource.loading.value).toBe(false);
    expect(resource.items.value).toEqual([{ id: 'p2' }]);
  });

  it('includes effective pagination.page and pagination.limit in cache key', async () => {
    mockAuthFetch
      .mockResolvedValueOnce({
        json: () =>
          Promise.resolve({
            success: true,
            data: [{ id: 'page-1-item' }],
            pagination: { page: 1, limit: 20, total: 40, totalPages: 2 },
          }),
      })
      .mockResolvedValueOnce({
        json: () =>
          Promise.resolve({
            success: true,
            data: [{ id: 'page-2-item' }],
            pagination: { page: 2, limit: 20, total: 40, totalPages: 2 },
          }),
      });

    const resource = useResource('/api/pagination-cache-key');
    await resource.loadItems();
    expect(resource.items.value).toEqual([{ id: 'page-1-item' }]);

    resource.pagination.page = 2;
    await resource.loadItems();
    expect(mockAuthFetch).toHaveBeenCalledTimes(2);
    expect(resource.items.value).toEqual([{ id: 'page-2-item' }]);
  });

  it('preserves 4xx AppError messages in createItem, updateItem, and deleteItem', async () => {
    const { AppError } = await import('@/utils/app-error');
    const resource = useResource('/api/mutation-errors');
    resource.items.value = [{ id: 1, name: 'orig' }];
    resource.pagination.total = 1;

    mockAuthFetch
      .mockRejectedValueOnce(new AppError('SKU 已存在', 409, { error: 'SKU 已存在' }))
      .mockRejectedValueOnce(new AppError('订单状态不可修改', 400, { error: '订单状态不可修改' }))
      .mockRejectedValueOnce(new AppError('已被引用无法删除', 422, { error: '已被引用无法删除' }));

    await expect(resource.createItem({ sku: 'DUP' })).resolves.toBeNull();
    await expect(resource.updateItem(1, { name: 'x' })).resolves.toBe(false);
    await expect(resource.deleteItem(1)).resolves.toBe(false);

    expect(mockAddToast).toHaveBeenNthCalledWith(1, { message: 'SKU 已存在', type: 'error' });
    expect(mockAddToast).toHaveBeenNthCalledWith(2, {
      message: '订单状态不可修改',
      type: 'error',
    });
    expect(mockAddToast).toHaveBeenNthCalledWith(3, {
      message: '已被引用无法删除',
      type: 'error',
    });
  });

  it('preserves Headers instance passed into rawRequest', async () => {
    mockAuthFetch.mockResolvedValueOnce({
      json: () => Promise.resolve({ success: true }),
    });

    const resource = useResource('/api/raw-headers');
    const headers = new Headers({ 'Idempotency-Key': 'idem-raw-1', 'X-Custom': 'yes' });
    await resource.rawRequest('/action', { method: 'POST', headers });

    const sentHeaders = new Headers(mockAuthFetch.mock.calls[0][1].headers);
    expect(sentHeaders.get('Idempotency-Key')).toBe('idem-raw-1');
    expect(sentHeaders.get('X-Custom')).toBe('yes');
    expect(sentHeaders.get('Content-Type')).toBe('application/json');
  });

  it('keeps effective pagination.page and limit when params contain undefined or empty string overrides', async () => {
    mockAuthFetch.mockResolvedValue({
      json: () =>
        Promise.resolve({
          success: true,
          data: [{ id: 'p2-item' }],
          pagination: { page: 2, limit: 25, total: 50, totalPages: 2 },
        }),
    });

    const resource = useResource('/api/param-spread-order');
    resource.pagination.page = 2;
    resource.pagination.limit = 25;

    await resource.loadItems({ page: undefined, limit: '', status: 'pending' });
    expect(mockAuthFetch).toHaveBeenCalledTimes(1);
    const requestedUrl = String(mockAuthFetch.mock.calls[0][0]);
    expect(requestedUrl).toContain('page=2');
    expect(requestedUrl).toContain('limit=25');
    expect(requestedUrl).toContain('status=pending');

    // 同等语义调用应命中同一缓存键（不重复发请求）
    await resource.loadItems({ page: 2, limit: 25, status: 'pending' });
    expect(mockAuthFetch).toHaveBeenCalledTimes(1);
  });

  it('bypasses browser HTTP cache with cache: no-store on forceRefresh or after clearCache', async () => {
    mockAuthFetch.mockResolvedValue({
      json: () => Promise.resolve({ success: true, data: [{ id: 'p-1', status: 'archived' }] }),
    });

    const resource = useResource('/api/products-cache-bypass');

    await resource.loadItems({ page: 1 }, true);
    expect(mockAuthFetch).toHaveBeenLastCalledWith(
      expect.stringContaining('/api/products-cache-bypass?'),
      expect.objectContaining({ cache: 'no-store' })
    );

    resource.clearCache();
    await resource.loadItems({ page: 1 }, false);
    expect(mockAuthFetch).toHaveBeenLastCalledWith(
      expect.stringContaining('/api/products-cache-bypass?'),
      expect.objectContaining({ cache: 'no-store' })
    );
  });

  it('rolls back updateItem and deleteItem accurately by idKey even after concurrent reorder or AbortError', async () => {
    let rejectUpdate;
    mockAuthFetch.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectUpdate = reject;
        })
    );

    const resource = useResource('/api/rollback-by-id', { cache: false });
    resource.items.value = [
      { id: 'a', name: 'A-orig' },
      { id: 'b', name: 'B-orig' },
    ];

    const pendingUpdate = resource.updateItem('a', { name: 'A-optimistic' });
    expect(resource.items.value[0].name).toBe('A-optimistic');

    // 并发重排列表：把 id='a' 移到索引 1
    resource.items.value = [resource.items.value[1], resource.items.value[0]];

    // 即便遇到 AbortError，乐观更新也必须按 id 精准回滚到索引 1，绝不污染索引 0 的 id='b'
    const abortErr = new Error('Aborted');
    abortErr.name = 'AbortError';
    rejectUpdate(abortErr);
    await expect(pendingUpdate).resolves.toBe(false);

    expect(resource.items.value).toEqual([
      { id: 'b', name: 'B-orig' },
      { id: 'a', name: 'A-orig' },
    ]);

    // deleteItem 遇到 AbortError 也必须恢复原元素并还原 pagination.total
    mockAuthFetch.mockRejectedValueOnce(abortErr);
    resource.pagination.total = 2;
    await expect(resource.deleteItem('b')).resolves.toBe(false);
    expect(resource.items.value.map((x) => x.id)).toEqual(['b', 'a']);
    expect(resource.pagination.total).toBe(2);
  });

  it('clones cached snapshots so in-place mutations cannot corrupt cache entries', async () => {
    mockAuthFetch.mockResolvedValueOnce({
      json: () =>
        Promise.resolve({
          success: true,
          data: [{ id: 'c-1', nested: { label: 'clean' } }],
        }),
    });

    const resource = useResource('/api/cache-deep-clone', { cache: true });
    await resource.loadItems({ page: 1 });
    resource.items.value[0].nested.label = 'mutated-locally';

    await resource.loadItems({ page: 1 });
    expect(mockAuthFetch).toHaveBeenCalledTimes(1);
    expect(resource.items.value[0].nested.label).toBe('clean');
  });

  it('retries TIMEOUT errors and immediately aborts backoff delay when abort() is called', async () => {
    const timeoutErr = Object.assign(new Error('Request timeout'), { code: 'TIMEOUT' });
    mockAuthFetch.mockRejectedValueOnce(timeoutErr).mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ success: true, data: [{ id: 'ok-1' }] }),
    });

    const resource = useResource('/api/timeout-retry', {
      cache: false,
      retryCount: 1,
      retryDelay: 5,
    });
    await expect(resource.loadItems({}, true)).resolves.toBe(true);
    expect(mockAuthFetch).toHaveBeenCalledTimes(2);

    // 退避等待期间调用 abort() 必须立刻返回，不等待长达数秒的 retryDelay
    mockAuthFetch.mockRejectedValue(timeoutErr);
    const slowRetryResource = useResource('/api/abort-backoff', {
      cache: false,
      retryCount: 2,
      retryDelay: 60_000,
    });
    const pending = slowRetryResource.loadItems({}, true);
    await Promise.resolve();
    await Promise.resolve();
    slowRetryResource.abort();
    await expect(pending).resolves.toBe(false);
  });

  it('prevents stale-write-back when clearCache() invalidates endpoint while loadItems() is in flight', async () => {
    let resolveStale;
    mockAuthFetch
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveStale = resolve;
          })
      )
      .mockResolvedValueOnce({
        json: () => Promise.resolve({ success: true, data: [{ id: 'fresh-1', name: 'New' }] }),
      });

    const resource = useResource('/api/stale-write-back', { cache: true });
    const staleLoad = resource.loadItems({ page: 1 });

    // 读请求在途期间发生写操作触发 clearCache() 递增端点失效代次
    resource.clearCache();

    // 旧读响应返回：绝不能回写进 resourceCache 污染后续加载
    resolveStale({
      json: () => Promise.resolve({ success: true, data: [{ id: 'stale-1', name: 'Old' }] }),
    });
    await expect(staleLoad).resolves.toBe(true);

    // 下一次未强制刷新拉取必须未命中脏缓存、直连服务端并带 cache: 'no-store'
    await expect(resource.loadItems({ page: 1 }, false)).resolves.toBe(true);
    expect(mockAuthFetch).toHaveBeenCalledTimes(2);
    expect(mockAuthFetch).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('/api/stale-write-back?'),
      expect.objectContaining({ cache: 'no-store' })
    );
    expect(resource.items.value).toEqual([{ id: 'fresh-1', name: 'New' }]);
  });

  it('composes caller AbortSignal with mutationAbortController in rawRequest without swallowing caller aborts', async () => {
    let capturedSignal;
    mockAuthFetch.mockImplementationOnce((_url, options) => {
      capturedSignal = options.signal;
      return new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => {
          const err = new Error('Caller aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    });

    const resource = useResource('/api/raw-abort-compose');
    const callerController = new AbortController();
    const pending = resource.rawRequest('/action', {
      method: 'POST',
      signal: callerController.signal,
    });

    expect(capturedSignal).toBeDefined();
    expect(capturedSignal.aborted).toBe(false);

    callerController.abort();
    expect(capturedSignal.aborted).toBe(true);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });
});
