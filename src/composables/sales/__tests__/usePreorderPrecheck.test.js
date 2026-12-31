import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { defineComponent, h, nextTick } from 'vue';
import { mount } from '@vue/test-utils';
import {
  usePreorderPrecheck,
  signatureOfPrecheckPayload,
  computePrecheckDisplayResult,
} from '@/composables/sales/usePreorderPrecheck';

describe('usePreorderPrecheck', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('debounces schedulePrecheck calls and sends latest payload', async () => {
    const requestSales = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, data: { lines: [{ lineKey: 'a' }], summary: {} } }),
    });
    const { result, loading, schedulePrecheck } = usePreorderPrecheck({ requestSales });

    schedulePrecheck({ quantity: 1 });
    await vi.advanceTimersByTimeAsync(200);
    schedulePrecheck(() => ({ quantity: 5 }));
    expect(requestSales).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(500);
    expect(requestSales).toHaveBeenCalledTimes(1);
    expect(JSON.parse(requestSales.mock.calls[0][1].body)).toEqual({ quantity: 5 });
    expect(result.value?.lines).toHaveLength(1);
    expect(loading.value).toBe(false);
  });

  it('aborts previous in-flight request when a new run starts', async () => {
    const requestSales = vi
      .fn()
      .mockImplementationOnce((url, opts) => {
        return new Promise((resolve, reject) => {
          opts.signal?.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: { lines: [{ lineKey: 'fresh' }] } }),
      });

    const { result, runPrecheck } = usePreorderPrecheck({ requestSales });
    const firstPromise = runPrecheck({ quantity: 1 });
    await runPrecheck({ quantity: 2 });
    await firstPromise;

    expect(requestSales).toHaveBeenCalledTimes(2);
    expect(requestSales.mock.calls[0][1].signal.aborted).toBe(true);
    expect(result.value?.lines[0].lineKey).toBe('fresh');
  });

  it('discards stale response arriving after newer response succeeded', async () => {
    let resolveFirst;
    const firstResponse = new Promise((resolve) => {
      resolveFirst = resolve;
    });
    const requestSales = vi
      .fn()
      .mockReturnValueOnce(firstResponse)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: { lines: [{ lineKey: 'fresh' }] } }),
      });

    const { result, runPrecheck } = usePreorderPrecheck({ requestSales });
    const p1 = runPrecheck({ quantity: 1 });
    await runPrecheck({ quantity: 2 });
    expect(result.value?.lines[0].lineKey).toBe('fresh');

    resolveFirst({
      ok: true,
      json: async () => ({ success: true, data: { lines: [{ lineKey: 'stale' }] } }),
    });
    await p1;
    expect(result.value?.lines[0].lineKey).toBe('fresh');
  });

  it('degrades silently on network or non-2xx errors without throwing or clearing last result', async () => {
    const requestSales = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: { lines: [{ lineKey: 'ok' }] } }),
      })
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce({
        ok: false,
        json: async () => ({ success: false, error: 'bad request' }),
      });

    const { result, error, loading, runPrecheck } = usePreorderPrecheck({ requestSales });
    await runPrecheck({ quantity: 1 });
    expect(result.value?.lines[0].lineKey).toBe('ok');

    await expect(runPrecheck({ quantity: 2 })).resolves.toBeNull();
    expect(error.value).toBe('network down');
    expect(result.value?.lines[0].lineKey).toBe('ok');
    expect(loading.value).toBe(false);

    await expect(runPrecheck({ quantity: 3 })).resolves.toBeNull();
    expect(error.value).toBe('bad request');
    expect(loading.value).toBe(false);
  });

  it('runPrecheck(null) aborts in-flight request and discards late stale response', async () => {
    let resolveFirst;
    const firstResponse = new Promise((resolve) => {
      resolveFirst = resolve;
    });
    const requestSales = vi.fn().mockReturnValueOnce(firstResponse);

    const { result, loading, runPrecheck } = usePreorderPrecheck({ requestSales });
    const p1 = runPrecheck({ quantity: 3 });
    expect(loading.value).toBe(true);
    expect(requestSales).toHaveBeenCalledTimes(1);
    const signal = requestSales.mock.calls[0][1].signal;

    await expect(runPrecheck(null)).resolves.toBeNull();
    expect(signal.aborted).toBe(true);
    expect(result.value).toBeNull();
    expect(loading.value).toBe(false);

    resolveFirst({
      ok: true,
      json: async () => ({ success: true, data: { lines: [{ lineKey: 'stale' }] } }),
    });
    await p1;
    await vi.advanceTimersByTimeAsync(0);
    expect(result.value).toBeNull();
    expect(loading.value).toBe(false);
  });

  it('clearPrecheck aborts in-flight work and component unmount cleans pending timers', async () => {
    const requestSales = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, data: { lines: [{ lineKey: 'x' }] } }),
    });
    const { result, schedulePrecheck, clearPrecheck } = usePreorderPrecheck({ requestSales });
    schedulePrecheck({ quantity: 1 });
    clearPrecheck();
    await vi.advanceTimersByTimeAsync(1000);
    expect(requestSales).not.toHaveBeenCalled();
    expect(result.value).toBeNull();

    let api;
    const wrapper = mount(
      defineComponent({
        setup() {
          api = usePreorderPrecheck({ requestSales });
          api.schedulePrecheck({ quantity: 2 }, 500);
          return () => h('div');
        },
      })
    );
    await nextTick();
    wrapper.unmount();
    await vi.advanceTimersByTimeAsync(1000);
    expect(requestSales).not.toHaveBeenCalled();
  });

  it('tracks resultSignature on success, keeps old signature on failure, and clears both on clearPrecheck', async () => {
    const requestSales = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: { lines: [{ lineKey: 'single', name: 'A' }] } }),
      })
      .mockRejectedValueOnce(new Error('network down'));
    const { result, resultSignature, runPrecheck, clearPrecheck } = usePreorderPrecheck({
      requestSales,
    });

    expect(resultSignature.value).toBe('');
    const payloadA = {
      storeId: 's-1',
      lines: [{ key: 'single', productId: 'p-a', variantId: 'v-a', quantity: 2, deadline: '' }],
    };
    await runPrecheck(payloadA);
    expect(result.value?.lines[0].name).toBe('A');
    expect(resultSignature.value).toBe(signatureOfPrecheckPayload(payloadA));

    // 换商品 B 预检失败：静默降级保留旧 result，但签名仍是旧 A 的签名（不会冒充 B）
    const payloadB = {
      storeId: 's-1',
      lines: [{ key: 'single', productId: 'p-b', variantId: 'v-b', quantity: 2, deadline: '' }],
    };
    await runPrecheck(payloadB);
    expect(result.value?.lines[0].name).toBe('A');
    expect(resultSignature.value).toBe(signatureOfPrecheckPayload(payloadA));
    expect(resultSignature.value).not.toBe(signatureOfPrecheckPayload(payloadB));

    clearPrecheck();
    expect(result.value).toBeNull();
    expect(resultSignature.value).toBe('');
  });

  it('computePrecheckDisplayResult returns null on signature mismatch and renames lines on match', () => {
    const payloadA = {
      lines: [{ key: 'single', productId: 'p-a', variantId: 'v-a', quantity: 1, deadline: '' }],
    };
    const result = { lines: [{ lineKey: 'single', name: '服务端A', suggested: 10 }] };
    const sigA = signatureOfPrecheckPayload(payloadA);
    const payloadB = {
      lines: [{ key: 'single', productId: 'p-b', variantId: 'v-b', quantity: 1, deadline: '' }],
    };
    const sigB = signatureOfPrecheckPayload(payloadB);

    // 数量、行交期或顶层交期变化签名同样变化
    const payloadA2Qty = {
      lines: [{ key: 'single', productId: 'p-a', variantId: 'v-a', quantity: 3, deadline: '' }],
    };
    expect(sigA).not.toBe(signatureOfPrecheckPayload(payloadA2Qty));

    const payloadATopDeadline = {
      deadline: '2026-12-25',
      lines: [{ key: 'single', productId: 'p-a', variantId: 'v-a', quantity: 1, deadline: '' }],
    };
    expect(sigA).not.toBe(signatureOfPrecheckPayload(payloadATopDeadline));
    expect(signatureOfPrecheckPayload(payloadATopDeadline)).not.toBe(
      signatureOfPrecheckPayload({ ...payloadATopDeadline, deadline: '2026-12-30' })
    );

    expect(computePrecheckDisplayResult(result, sigA, sigB, () => '商品B')).toBeNull();
    expect(computePrecheckDisplayResult(result, '', sigA, () => '商品A')).toBeNull();
    expect(computePrecheckDisplayResult(null, sigA, sigA, () => '商品A')).toBeNull();

    const shown = computePrecheckDisplayResult(result, sigA, sigA, () => '商品A最新名');
    expect(shown.lines[0].name).toBe('商品A最新名');
    expect(shown.lines[0].suggested).toBe(10);
  });
});
