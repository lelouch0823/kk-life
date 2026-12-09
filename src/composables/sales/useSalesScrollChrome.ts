import { onActivated, onDeactivated, onMounted, onUnmounted, ref } from 'vue';

export interface SalesScrollChromeOptions {
  /** 触发吸顶磨砂与阴影的滚动阈值（px） */
  stuckThreshold?: number;
  /** 详情页主图收起并显现顶栏标题的滚动阈值（px） */
  heroThreshold?: number;
}

/**
 * 销售端滚动状态感知 Composable：
 * - 成对挂载/卸载（含 keep-alive onActivated / onDeactivated），零泄漏；
 * - 使用 passive scroll + rAF 合并帧更新，提供跨浏览器（含 Safari/Firefox）一致的吸顶态反馈。
 */
export function useSalesScrollChrome(options: SalesScrollChromeOptions = {}) {
  const { stuckThreshold = 12, heroThreshold = 220 } = options;

  const scrollY = ref(0);
  const isScrolled = ref(false);
  const heroCollapsed = ref(false);

  let rafId: number | null = null;
  let pendingFrame = false;
  let listening = false;

  const measure = () => {
    pendingFrame = false;
    rafId = null;
    if (typeof window === 'undefined') return;
    const y = Math.max(0, window.scrollY || window.pageYOffset || 0);
    scrollY.value = y;
    isScrolled.value = y > stuckThreshold;
    heroCollapsed.value = y > heroThreshold;
  };

  const handleScroll = () => {
    if (pendingFrame || typeof window === 'undefined') return;
    pendingFrame = true;
    rafId = window.requestAnimationFrame(measure);
  };

  const start = () => {
    if (listening || typeof window === 'undefined') return;
    listening = true;
    measure();
    window.addEventListener('scroll', handleScroll, { passive: true });
  };

  const stop = () => {
    pendingFrame = false;
    if (rafId !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (!listening || typeof window === 'undefined') return;
    listening = false;
    window.removeEventListener('scroll', handleScroll);
  };

  onMounted(start);
  onActivated(start);
  onDeactivated(stop);
  onUnmounted(stop);

  return {
    scrollY,
    isScrolled,
    heroCollapsed,
    measure,
  };
}
