import { ref, onMounted, getCurrentScope, onScopeDispose } from 'vue';

function readInitialIsMobile(breakpoint: number): boolean {
  if (typeof window === 'undefined') return false;
  if (typeof window.matchMedia === 'function') {
    return !window.matchMedia(`(min-width: ${breakpoint}px)`).matches;
  }
  return window.innerWidth < breakpoint;
}

/**
 * 移动端检测 composable（首帧同步读取 matchMedia，彻底消除首帧桌面态闪烁）
 * @param breakpoint - 桌面端最小宽度（px），默认 640
 */
export function useMobileDetect(breakpoint = 640) {
  const isMobile = ref<boolean>(readInitialIsMobile(breakpoint));
  let mql: MediaQueryList | null = null;

  const handler = (e: MediaQueryListEvent) => {
    isMobile.value = !e.matches;
  };

  onMounted(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    mql = window.matchMedia(`(min-width: ${breakpoint}px)`);
    isMobile.value = !mql.matches;
    mql.addEventListener('change', handler);
  });

  if (getCurrentScope()) {
    onScopeDispose(() => {
      mql?.removeEventListener('change', handler);
      mql = null;
    });
  }

  return { isMobile };
}
