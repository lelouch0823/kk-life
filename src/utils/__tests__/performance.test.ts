import { afterEach, describe, expect, it, vi } from 'vitest';
import { debounce, throttle } from '../performance';

describe('performance utils (throttle & debounce)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('throttle executes trailing edge with the latest arguments and supports cancel/flush', () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    const throttled = throttle(fn, 100);

    throttled('first');
    throttled('stale');
    throttled('latest');

    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenNthCalledWith(1, 'first');

    vi.advanceTimersByTime(100);
    expect(fn).toHaveBeenCalledTimes(2);
    expect(fn).toHaveBeenNthCalledWith(2, 'latest');

    // 走出冷却窗口后，cancel 丢弃未触发的尾部调用
    vi.advanceTimersByTime(100);
    throttled('next');
    throttled('cancelled');
    throttled.cancel();
    vi.advanceTimersByTime(200);
    expect(fn).toHaveBeenCalledTimes(3);
    expect(fn).toHaveBeenLastCalledWith('next');

    // flush 立即以最新参数触发尾部调用
    vi.advanceTimersByTime(100);
    throttled('lead');
    throttled('flushed');
    throttled.flush();
    expect(fn).toHaveBeenLastCalledWith('flushed');
  });

  it('debounce supports cancel and flush with latest arguments', () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    const debounced = debounce(fn, 100);

    debounced('a');
    debounced('b');
    debounced.cancel();
    vi.advanceTimersByTime(200);
    expect(fn).not.toHaveBeenCalled();

    debounced('x');
    debounced('y');
    debounced.flush();
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledWith('y');

    vi.advanceTimersByTime(200);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
