/**
 * 下拉刷新 Composable（移动端手势轴向锁 + 并发保护 + touchcancel 复位）
 *
 * - 刷新进行中（isPulling = true）直接忽略新触摸，防止并发双刷与位移跳变；
 * - 首次移动进行 X/Y 轴向锁定（|dy| > |dx| * 1.5），横向滑动筛选胶囊或轮播时绝不误劫持；
 * - 支持 handleTouchCancel（来电、系统手势中断或切后台时立即回弹）；
 * - 采用平滑线性阻尼（默认 threshold = 64px，约下拉 116px 达标）并暴露 isDragging 便于视图在拖拽期间关闭过渡动画。
 *
 * @module composables/usePullToRefresh
 */
import { ref, getCurrentScope, onScopeDispose, type Ref } from 'vue';

export interface PullToRefreshOptions {
  threshold?: number;
  containerRef?: Ref<HTMLElement | null> | null;
  /** 阻尼系数（默认 0.55） */
  damping?: number;
  /** 最大下拉视觉距离（px），默认 max(threshold * 1.6, 120) */
  maxPullDistance?: number;
}

type DragAxis = 'undecided' | 'vertical' | 'horizontal';

export function usePullToRefresh(
  onRefresh: () => Promise<void>,
  options: PullToRefreshOptions = {}
) {
  const {
    threshold = 64,
    containerRef = null,
    damping = 0.55,
    maxPullDistance = Math.max(threshold * 1.6, 120),
  } = options;

  const onRefreshRef = ref(onRefresh);

  const isPulling = ref<boolean>(false);
  const pullDistance = ref<number>(0);
  const isDragging = ref<boolean>(false);

  const startX = ref<number>(0);
  const startY = ref<number>(0);
  let dragAxis: DragAxis = 'undecided';

  const getScrollTop = (): number => {
    if (containerRef?.value) {
      return containerRef.value.scrollTop;
    }
    return typeof window !== 'undefined' ? window.scrollY : 0;
  };

  const resetGestureState = (): void => {
    isDragging.value = false;
    dragAxis = 'undecided';
    if (!isPulling.value) {
      pullDistance.value = 0;
    }
  };

  const handleTouchStart = (e: TouchEvent): void => {
    if (isPulling.value) return;
    const touch = e.touches?.[0];
    if (!touch) return;

    // 仅在容器顶部允许触发下拉刷新
    if (getScrollTop() > 0) return;

    startX.value = Number(touch.clientX ?? 0);
    startY.value = Number(touch.clientY ?? 0);
    dragAxis = 'undecided';
    isDragging.value = true;
  };

  const handleTouchMove = (e: TouchEvent): void => {
    if (!isDragging.value || isPulling.value) return;
    const touch = e.touches?.[0];
    if (!touch) return;

    const currentX = Number(touch.clientX ?? 0);
    const currentY = Number(touch.clientY ?? 0);
    const dx = currentX - startX.value;
    const dy = currentY - startY.value;

    // 首次产生明显位移时进行轴向判定：横向手势直接放弃，避免劫持胶囊条横滑
    if (dragAxis === 'undecided') {
      const absX = Math.abs(dx);
      const absY = Math.abs(dy);
      if (absX < 6 && absY < 6) {
        return;
      }
      if (absY > absX * 1.5 && dy > 0) {
        dragAxis = 'vertical';
      } else {
        dragAxis = 'horizontal';
        isDragging.value = false;
        pullDistance.value = 0;
        return;
      }
    }

    if (dragAxis !== 'vertical') return;

    if (dy > 0) {
      pullDistance.value = Math.min(maxPullDistance, dy * damping);
      if (pullDistance.value > 10 && e.cancelable) {
        e.preventDefault();
      }
    } else {
      pullDistance.value = 0;
    }
  };

  const handleTouchCancel = (): void => {
    resetGestureState();
  };

  const handleTouchEnd = async (): Promise<void> => {
    if (!isDragging.value) return;
    isDragging.value = false;
    dragAxis = 'undecided';

    if (isPulling.value) return;

    if (pullDistance.value >= threshold) {
      isPulling.value = true;
      pullDistance.value = threshold;
      try {
        await onRefreshRef.value();
      } finally {
        isPulling.value = false;
        pullDistance.value = 0;
      }
    } else {
      pullDistance.value = 0;
    }
  };

  if (getCurrentScope()) {
    onScopeDispose(() => {
      isPulling.value = false;
      pullDistance.value = 0;
      isDragging.value = false;
      dragAxis = 'undecided';
    });
  }

  return {
    isPulling,
    isDragging,
    pullDistance,
    threshold,
    handleTouchStart,
    handleTouchMove,
    handleTouchEnd,
    handleTouchCancel,
  };
}
