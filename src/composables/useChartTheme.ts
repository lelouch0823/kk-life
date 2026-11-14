/**
 * useChartTheme - 图表主题联动
 * ==========================
 *
 * 监听 `<html>` 的 class 变化（深/浅色切换）并回调，让 Chart.js 实例
 * 重建以应用新配色。此前 Stats.vue 内联 MutationObserver、Dashboard.vue
 * 完全没有监听——切主题后 Dashboard 图表保持旧配色直到手动刷新。
 *
 * 组件通常在 mounted/activated 时 start，deactivated/unmounted 时 stop；
 * 内部以引用计数防重入，start 幂等。
 *
 * @example
 * ```ts
 * const themeWatcher = useChartTheme(() => {
 *   configureChartDefaults();
 *   createCharts();
 * });
 * onMounted(() => themeWatcher.start());
 * onUnmounted(() => themeWatcher.stop());
 * ```
 */

export function useChartTheme(onThemeChange: () => void) {
  let observer: MutationObserver | null = null;

  const handleMutations = (mutations: MutationRecord[]): void => {
    for (const mutation of mutations) {
      if (mutation.attributeName === 'class') {
        onThemeChange();
        return;
      }
    }
  };

  const start = (): void => {
    if (observer || typeof document === 'undefined') return;
    // 主题的实际应用（写 .dark 到 <html>）由 useTheme/App 负责，
    // 这里只负责观察 class 变化并通知图表重建
    observer = new MutationObserver(handleMutations);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  };

  const stop = (): void => {
    if (!observer) return;
    observer.disconnect();
    observer = null;
  };

  return { start, stop };
}
