import { ref, onMounted, getCurrentScope, onScopeDispose } from 'vue';

export type BreakpointKey = 'sm' | 'md' | 'lg' | 'xl' | '2xl';

const BREAKPOINTS: Record<BreakpointKey, number> = {
  sm: 640,
  md: 768,
  lg: 1024,
  xl: 1280,
  '2xl': 1536,
};

/**
 * 响应式断点检测 Composable（首帧同步初始化，消除挂载前断点闪烁）
 */
export function useResponsive() {
  const initialWidth = typeof window !== 'undefined' ? window.innerWidth : 0;
  const initialHeight = typeof window !== 'undefined' ? window.innerHeight : 0;

  const width = ref<number>(initialWidth);
  const height = ref<number>(initialHeight);

  // 首帧即按当前窗口宽度同步计算，避免 mobile 首帧闪现 desktop 布局
  const isMobile = ref<boolean>(initialWidth > 0 ? initialWidth < BREAKPOINTS.md : false);
  const isTablet = ref<boolean>(
    initialWidth >= BREAKPOINTS.md && initialWidth < BREAKPOINTS.lg
  );
  const isDesktop = ref<boolean>(initialWidth >= BREAKPOINTS.lg);
  const isLargeDesktop = ref<boolean>(initialWidth >= BREAKPOINTS.xl);

  const updateDimensions = (): void => {
    if (typeof window === 'undefined') return;
    width.value = window.innerWidth;
    height.value = window.innerHeight;

    isMobile.value = width.value < BREAKPOINTS.md;
    isTablet.value = width.value >= BREAKPOINTS.md && width.value < BREAKPOINTS.lg;
    isDesktop.value = width.value >= BREAKPOINTS.lg;
    isLargeDesktop.value = width.value >= BREAKPOINTS.xl;
  };

  const isAbove = (breakpoint: BreakpointKey): boolean => {
    const bp = BREAKPOINTS[breakpoint];
    return bp ? width.value >= bp : false;
  };

  const isBelow = (breakpoint: BreakpointKey): boolean => {
    const bp = BREAKPOINTS[breakpoint];
    return bp ? width.value < bp : false;
  };

  const isBetween = (minBp: BreakpointKey, maxBp: BreakpointKey): boolean => {
    const min = BREAKPOINTS[minBp];
    const max = BREAKPOINTS[maxBp];
    if (!min || !max) return false;
    return width.value >= min && width.value < max;
  };

  let resizeTimer: ReturnType<typeof setTimeout> | null = null;
  const handleResize = (): void => {
    if (resizeTimer) {
      clearTimeout(resizeTimer);
    }
    resizeTimer = setTimeout(() => {
      resizeTimer = null;
      updateDimensions();
    }, 100);
  };

  onMounted(() => {
    updateDimensions();
    window.addEventListener('resize', handleResize);
  });

  if (getCurrentScope()) {
    onScopeDispose(() => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('resize', handleResize);
      }
      if (resizeTimer) {
        clearTimeout(resizeTimer);
        resizeTimer = null;
      }
    });
  }

  return {
    width,
    height,
    isMobile,
    isTablet,
    isDesktop,
    isLargeDesktop,
    isAbove,
    isBelow,
    isBetween,
    breakpoints: BREAKPOINTS,
  };
}
