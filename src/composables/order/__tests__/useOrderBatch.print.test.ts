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
});
