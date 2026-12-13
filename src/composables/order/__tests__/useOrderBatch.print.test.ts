import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  addToast: vi.fn(),
  authFetch: vi.fn(),
  openWritableNewTab: vi.fn(),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ addToast: mocks.addToast }),
}));

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}));

vi.mock('@/composables/useAuth', () => ({
  useAuth: () => ({ authFetch: mocks.authFetch }),
}));

vi.mock('@/utils/browser', () => ({
  openWritableNewTab: () => mocks.openWritableNewTab(),
}));

import { useOrderBatch } from '../useOrderBatch';

describe('useOrderBatch batch print reliability', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('binds onload before document.write, injects CSP, and prints exactly once', async () => {
    const events: string[] = [];
    let writtenHtml = '';
    const printSpy = vi.fn(() => events.push('print'));

    const fakeWindow: Record<string, unknown> = {
      onload: null as (() => void) | null,
      focus: vi.fn(),
      print: printSpy,
      document: {
        readyState: 'complete',
        open: vi.fn(() => events.push('open')),
        write: vi.fn((html: string) => {
          events.push(`write:onloadBound=${typeof fakeWindow.onload === 'function'}`);
          writtenHtml = html;
        }),
        close: vi.fn(() => {
          events.push('close');
          (fakeWindow.onload as (() => void) | null)?.();
        }),
      },
    };
    mocks.openWritableNewTab.mockReturnValue(fakeWindow);

    const getOrder = vi.fn(async (id: string) => ({
      id,
      status: 'pending',
      orderNo: 'ORD-100',
      productName: '<script>alert(1)</script>手袋',
      salespersonName: 'Alice & Bob',
      quantity: 2,
    }));

    const batch = useOrderBatch(vi.fn(), vi.fn(), vi.fn(), getOrder);
    batch.selectedIds.value = ['o-1'];

    await batch.handleBatchPrint();
    await vi.runAllTimersAsync();

    expect(events[0]).toBe('open');
    expect(events[1]).toBe('write:onloadBound=true');
    expect(events[2]).toBe('close');
    expect(printSpy).toHaveBeenCalledTimes(1);
    expect(writtenHtml).toContain('Content-Security-Policy');
    expect(writtenHtml).toContain("form-action 'none'");
    expect(writtenHtml).not.toContain('<script>alert(1)</script>');
    expect(writtenHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;手袋');
  });

  it('opens placeholder print window synchronously before awaiting order details and closes it on load failure', async () => {
    let resolveDetail!: (val: unknown) => void;
    const closeSpy = vi.fn();
    const fakeWindow = {
      onload: null,
      focus: vi.fn(),
      print: vi.fn(),
      close: closeSpy,
      document: {
        readyState: 'complete',
        open: vi.fn(),
        write: vi.fn(),
        close: vi.fn(),
      },
    };
    mocks.openWritableNewTab.mockReturnValue(fakeWindow);

    const getOrder = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveDetail = resolve;
        })
    );

    const batch = useOrderBatch(vi.fn(), vi.fn(), vi.fn(), getOrder as never);
    batch.selectedIds.value = ['o-1'];

    const printPromise = batch.handleBatchPrint();
    // 在同步调用栈中（getOrder 尚未 resolve）已先打开占坑窗防止浏览器拦截
    expect(mocks.openWritableNewTab).toHaveBeenCalledTimes(1);

    resolveDetail(null);
    await printPromise;

    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(mocks.addToast).toHaveBeenCalledWith({ message: 'common.loadFailed', type: 'error' });
  });

  it('falls back to delayed print when document is already complete and onload does not fire', async () => {
    const printSpy = vi.fn();
    const fakeWindow = {
      onload: null,
      focus: vi.fn(),
      print: printSpy,
      document: {
        readyState: 'complete',
        open: vi.fn(),
        write: vi.fn(),
        close: vi.fn(),
      },
    };
    mocks.openWritableNewTab.mockReturnValue(fakeWindow);

    const getOrder = vi.fn(async (id: string) => ({ id, status: 'pending', orderNo: 'ORD-200' }));
    const batch = useOrderBatch(vi.fn(), vi.fn(), vi.fn(), getOrder);
    batch.selectedIds.value = ['o-2'];

    await batch.handleBatchPrint();
    expect(printSpy).not.toHaveBeenCalled();

    await vi.runAllTimersAsync();
    expect(printSpy).toHaveBeenCalledTimes(1);
  });

  it('chunks batch status updates exceeding 25 ids serially and keeps failed chunk selected on partial failure', async () => {
    const refreshOrders = vi.fn();
    const batchAction = vi
      .fn()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    const batch = useOrderBatch(refreshOrders, batchAction, vi.fn());
    batch.selectedIds.value = Array.from({ length: 55 }, (_, i) => `order-${i + 1}`);

    batch.handleBatchChangeStatus('confirmed', 2);
    await batch.confirmData.value.onConfirm();

    expect(batchAction).toHaveBeenCalledTimes(3);
    expect(batchAction.mock.calls[0][0]).toHaveLength(25);
    expect(batchAction.mock.calls[1][0]).toHaveLength(25);
    expect(batchAction.mock.calls[2][0]).toHaveLength(5);
    expect(batchAction.mock.calls[0][2]).toEqual({ value: 'confirmed', silentSuccessToast: true });
    // 第 2 片（25 条）失败：保留失败项选中态并刷新第 2 页
    expect(batch.selectedIds.value).toHaveLength(25);
    expect(batch.selectedIds.value[0]).toBe('order-26');
    expect(refreshOrders).toHaveBeenCalledWith(2);
    expect(batch.batchProcessing.value).toBe(false);
  });

  it('avoids duplicate success toast on handleVoidOrder when changeStatus already notifies', async () => {
    const changeStatus = vi.fn(async () => true);
    const batch = useOrderBatch(vi.fn(), vi.fn(), changeStatus);
    const order = { id: 'o-void', status: 'pending' };

    batch.handleVoidOrder(order);
    await batch.confirmData.value.onConfirm();

    expect(changeStatus).toHaveBeenCalledWith('o-void', 'void');
    expect(order.status).toBe('void');
    expect(mocks.addToast).not.toHaveBeenCalled();
  });
});
