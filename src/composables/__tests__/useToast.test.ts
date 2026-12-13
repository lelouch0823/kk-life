import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useToast } from '../useToast';

describe('useToast lifecycle & pause/resume', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    const { clearAllToasts } = useToast();
    clearAllToasts();
  });

  afterEach(() => {
    const { clearAllToasts } = useToast();
    clearAllToasts();
    vi.useRealTimers();
  });

  it('pauses remaining countdown on hover/focus and resumes with remaining duration', () => {
    const { toasts, addToast, pauseToast, resumeToast } = useToast();
    const id = addToast({ message: 'Saved', type: 'success', duration: 3000 });
    expect(toasts.value).toHaveLength(1);

    vi.advanceTimersByTime(1000);
    pauseToast(id);

    // 暂停期间即使经过很久也不会提前消失
    vi.advanceTimersByTime(10000);
    expect(toasts.value).toHaveLength(1);

    resumeToast(id);
    vi.advanceTimersByTime(1500);
    expect(toasts.value).toHaveLength(1);

    vi.advanceTimersByTime(600);
    expect(toasts.value).toHaveLength(0);
  });

  it('cleans up timers when evicting oldest toast beyond MAX_VISIBLE_TOASTS', () => {
    const { toasts, addToast } = useToast();
    addToast({ message: 'T1', duration: 5000 });
    addToast({ message: 'T2', duration: 5000 });
    addToast({ message: 'T3', duration: 5000 });
    addToast({ message: 'T4', duration: 5000 });
    addToast({ message: 'T5', duration: 5000 });
    addToast({ message: 'T6', duration: 5000 });

    expect(toasts.value).toHaveLength(5);
    expect(toasts.value.map((t) => t.message)).toEqual(['T2', 'T3', 'T4', 'T5', 'T6']);

    vi.advanceTimersByTime(5000);
    expect(toasts.value).toHaveLength(0);
  });
});
