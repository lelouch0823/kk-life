import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { effectScope, ref } from 'vue';
import { useTurnstileWidget } from '../useTurnstileWidget';
import { resetTurnstileScriptLoader, TURNSTILE_SCRIPT_SRC } from '@/utils/turnstile';

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    locale: ref('zh-CN'),
    t: (key: string) => key,
  }),
}));

vi.mock('@/composables/useTheme', () => ({
  useTheme: () => ({
    isDark: ref(false),
  }),
}));

describe('useTurnstileWidget', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetTurnstileScriptLoader();
    delete (window as unknown as { turnstile?: unknown }).turnstile;
    document.head.innerHTML = '';
  });

  afterEach(() => {
    vi.useRealTimers();
    resetTurnstileScriptLoader();
    delete (window as unknown as { turnstile?: unknown }).turnstile;
    document.head.innerHTML = '';
  });

  it('mounts widget, handles verified/expired/re-armed timeout, and disposes cleanly', async () => {
    let capturedOptions: Record<string, (...args: unknown[]) => void> | null = null;
    const api = {
      render: vi.fn((_el: HTMLElement, options: Record<string, (...args: unknown[]) => void>) => {
        capturedOptions = options;
        return 'widget-1';
      }),
      reset: vi.fn(),
      remove: vi.fn(),
    };
    (window as unknown as { turnstile?: unknown }).turnstile = api;

    const onToken = vi.fn();
    const onExpired = vi.fn();
    const onError = vi.fn();
    const containerRef = ref<HTMLElement | null>(document.createElement('div'));
    const siteKey = ref('site-key-a');
    const enabled = ref(true);

    const scope = effectScope();
    const widget = scope.run(() =>
      useTurnstileWidget({
        containerRef,
        siteKey,
        enabled,
        verifyTimeoutMs: 5000,
        onToken,
        onExpired,
        onError,
      })
    )!;

    await widget.mount();
    expect(api.render).toHaveBeenCalledTimes(1);
    expect(widget.status.value).toBe('ready');
    expect(widget.isWaiting.value).toBe(true);

    capturedOptions!.callback('tok-ok');
    expect(widget.token.value).toBe('tok-ok');
    expect(widget.status.value).toBe('verified');
    expect(widget.isWaiting.value).toBe(false);
    expect(onToken).toHaveBeenCalledWith('tok-ok');

    // 过期后自动 reset 并重装超时守卫，避免按钮永久锁死
    capturedOptions!['expired-callback']();
    expect(onExpired).toHaveBeenCalledTimes(1);
    expect(api.reset).toHaveBeenCalledWith('widget-1');
    expect(widget.token.value).toBe('');
    expect(widget.isWaiting.value).toBe(true);

    await vi.advanceTimersByTimeAsync(5000);
    expect(widget.loadFailed.value).toBe(true);
    expect(widget.isWaiting.value).toBe(false);
    expect(onError).toHaveBeenCalledWith('timeout');

    scope.stop();
    expect(api.remove).toHaveBeenCalledWith('widget-1');
  });

  it('removes failed script tag on error and recovers on retry', async () => {
    const containerRef = ref<HTMLElement | null>(document.createElement('div'));
    const siteKey = ref('site-key-b');
    const enabled = ref(true);
    const onError = vi.fn();

    const scope = effectScope();
    const widget = scope.run(() =>
      useTurnstileWidget({
        containerRef,
        siteKey,
        enabled,
        scriptTimeoutMs: 4000,
        onError,
      })
    )!;

    const firstMount = widget.mount();
    await vi.advanceTimersByTimeAsync(0);

    const badScript = document.head.querySelector(`script[src="${TURNSTILE_SCRIPT_SRC}"]`);
    expect(badScript).not.toBeNull();
    badScript!.dispatchEvent(new Event('error'));
    await firstMount;

    expect(widget.loadFailed.value).toBe(true);
    expect(onError).toHaveBeenCalled();
    // 坏脚本节点已被移除
    expect(document.head.querySelector(`script[src="${TURNSTILE_SCRIPT_SRC}"]`)).toBeNull();

    // 模拟重试时脚本加载成功并挂载 window.turnstile
    const api = {
      render: vi.fn().mockReturnValue('widget-recovered'),
      reset: vi.fn(),
      remove: vi.fn(),
    };
    const retryPromise = widget.retry();
    await vi.advanceTimersByTimeAsync(0);

    const freshScript = document.head.querySelector(`script[src="${TURNSTILE_SCRIPT_SRC}"]`);
    expect(freshScript).not.toBeNull();
    (window as unknown as { turnstile?: unknown }).turnstile = api;
    freshScript!.dispatchEvent(new Event('load'));
    await retryPromise;

    expect(widget.loadFailed.value).toBe(false);
    expect(widget.status.value).toBe('ready');
    expect(api.render).toHaveBeenCalledTimes(1);

    scope.stop();
  });
});
