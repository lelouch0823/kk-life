import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getActiveChartThemeSubscriberCount,
  resolveCanvasColor,
  useChartTheme,
} from '../useChartTheme';

describe('useChartTheme & resolveCanvasColor', () => {
  afterEach(() => {
    document.documentElement.classList.remove('dark');
    document.documentElement.style.removeProperty('--color-primary');
    document.documentElement.style.removeProperty('--color-chart-grid');
  });

  it('resolves CSS custom properties and multiplies existing alpha channels safely', () => {
    document.documentElement.style.setProperty('--color-primary', '#c2410c');
    document.documentElement.style.setProperty('--color-chart-grid', 'rgba(28, 25, 23, 0.5)');

    expect(resolveCanvasColor('--color-primary')).toBe('#c2410c');
    expect(resolveCanvasColor('--color-primary', 0.25)).toBe('rgba(194, 65, 12, 0.25)');
    expect(resolveCanvasColor('var(--color-chart-grid)', 0.5)).toBe('rgba(28, 25, 23, 0.25)');
    expect(resolveCanvasColor('#047857', 0.4)).toBe('rgba(4, 120, 87, 0.4)');
    expect(resolveCanvasColor('--non-existent-token', 0.5, '#112233')).toBe(
      'rgba(17, 34, 51, 0.5)'
    );
  });

  it('shares a single MutationObserver across multiple subscribers and disconnects when count reaches zero', () => {
    let observedCount = 0;
    let disconnectedCount = 0;
    const OrigMO = globalThis.MutationObserver;

    class MockMutationObserver {
      callback: MutationCallback;
      constructor(cb: MutationCallback) {
        this.callback = cb;
      }
      observe() {
        observedCount += 1;
      }
      disconnect() {
        disconnectedCount += 1;
      }
      takeRecords() {
        return [];
      }
    }

    vi.stubGlobal('MutationObserver', MockMutationObserver);

    try {
      const sub1 = useChartTheme(vi.fn());
      const sub2 = useChartTheme(vi.fn());

      sub1.start();
      sub2.start();
      expect(getActiveChartThemeSubscriberCount()).toBe(2);
      expect(observedCount).toBe(1);
      expect(disconnectedCount).toBe(0);

      // 重复 start 幂等
      sub1.start();
      expect(getActiveChartThemeSubscriberCount()).toBe(2);

      sub1.stop();
      expect(getActiveChartThemeSubscriberCount()).toBe(1);
      expect(disconnectedCount).toBe(0);

      sub2.stop();
      expect(getActiveChartThemeSubscriberCount()).toBe(0);
      expect(disconnectedCount).toBe(1);
    } finally {
      vi.stubGlobal('MutationObserver', OrigMO);
    }
  });
});
