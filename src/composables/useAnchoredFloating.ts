import { computed, nextTick, onUnmounted, ref, unref, watch, type MaybeRef, type Ref } from 'vue';

export type FloatingPlacement =
  | 'bottom-start'
  | 'bottom-end'
  | 'top-start'
  | 'top-end'
  | 'top'
  | 'bottom'
  | 'left'
  | 'right';

export interface VirtualPoint {
  x: number;
  y: number;
}

export interface UseAnchoredFloatingOptions {
  /** 触发器 DOM Ref（与 virtualPoint 二选一） */
  referenceRef?: Ref<HTMLElement | null>;
  /** 浮层 DOM Ref（用于测量真实尺寸并执行翻转与边界夹紧） */
  floatingRef?: Ref<HTMLElement | null>;
  /** 虚拟点锚点（适用于 ContextMenu 右键坐标） */
  virtualPoint?: MaybeRef<VirtualPoint | null>;
  /** 仅在打开态挂载滚动/缩放/ResizeObserver 监听，关闭态零开销 */
  isOpen: Ref<boolean>;
  /** 首选方向 */
  placement?: MaybeRef<FloatingPlacement>;
  /** 触发器与浮层间距（px） */
  offset?: number;
  /** 视口安全边距（px） */
  viewportPadding?: number;
  /** 宽度匹配触发器（Select / AutocompleteInput） */
  matchReferenceWidth?: boolean;
  /** 固定宽度（如 StatusSelector 192px） */
  fixedWidth?: number;
  /** 最大宽度（px），会按视口宽度减去安全边距自动收紧，防止窄屏裁切 */
  maxWidth?: number;
  /** 上下翻转时允许的最小可用高度（px）；Tooltip 可传 0 以避免极矮视口下压住触发器 */
  minMaxHeight?: number;
  /** 首帧测量前预估高度，用于更准确的上下翻转判断 */
  estimatedHeight?: number;
  /** 首帧测量前预估宽度 */
  estimatedWidth?: number;
  /** 默认 z-index（可用动态 Ref 对接弹窗栈，或 CSS token var(--z-popover, 200)） */
  zIndex?: MaybeRef<number | string>;
  /** 打开期间监听祖先滚动并跟随重算，若希望缩放关闭可传回调 */
  onViewportResize?: () => void;
}

interface FloatingCoords {
  top: number;
  left: number;
  width?: number;
  maxHeight?: number;
  resolvedPlacement: FloatingPlacement;
}

function getViewportSize(): { width: number; height: number } {
  if (typeof window === 'undefined') return { width: 1024, height: 768 };
  const docEl = document.documentElement;
  // 优先使用 layout viewport（排除滚动条宽度），避免贴近右/下边缘的浮层被滚动条覆盖
  return {
    width: docEl?.clientWidth || window.innerWidth || 1024,
    height: docEl?.clientHeight || window.innerHeight || 768,
  };
}

function getReferenceRect(
  referenceEl: HTMLElement | null | undefined,
  virtualPoint: VirtualPoint | null | undefined
): DOMRect | { top: number; bottom: number; left: number; right: number; width: number; height: number } | null {
  if (virtualPoint && Number.isFinite(virtualPoint.x) && Number.isFinite(virtualPoint.y)) {
    return {
      top: virtualPoint.y,
      bottom: virtualPoint.y,
      left: virtualPoint.x,
      right: virtualPoint.x,
      width: 0,
      height: 0,
    };
  }
  if (!referenceEl || typeof referenceEl.getBoundingClientRect !== 'function') {
    return null;
  }
  return referenceEl.getBoundingClientRect();
}

/**
 * 统一浮层锚定定位原语：
 * - 仅打开态监听 capture scroll + resize + ResizeObserver，关闭态零开销
 * - 通过 rAF 节流合并同帧多次重排
 * - 支持四向自动翻转、视口四边安全夹紧与自适应 maxHeight
 */
export function useAnchoredFloating(options: UseAnchoredFloatingOptions) {
  const {
    referenceRef,
    floatingRef,
    virtualPoint,
    isOpen,
    placement = 'bottom-start',
    offset = 4,
    viewportPadding = 8,
    matchReferenceWidth = false,
    fixedWidth,
    maxWidth,
    minMaxHeight = 80,
    estimatedHeight = 220,
    estimatedWidth = 200,
    zIndex = 'var(--z-popover, 200)',
    onViewportResize,
  } = options;

  const coords = ref<FloatingCoords>({
    top: 0,
    left: 0,
    resolvedPlacement: unref(placement),
  });

  let rafId: number | null = null;
  let resizeObserver: ResizeObserver | null = null;
  let listenersAttached = false;

  const computePosition = (): void => {
    const refEl = referenceRef?.value;
    const point = unref(virtualPoint);
    const refRect = getReferenceRect(refEl, point);
    if (!refRect) return;

    const vp = getViewportSize();
    const floatingEl = floatingRef?.value;
    const measuredRect = floatingEl?.getBoundingClientRect?.();

    const targetWidth =
      fixedWidth ??
      (matchReferenceWidth && refRect.width > 0
        ? refRect.width
        : measuredRect && measuredRect.width > 0
          ? measuredRect.width
          : estimatedWidth);

    const targetHeight =
      measuredRect && measuredRect.height > 0 ? measuredRect.height : estimatedHeight;

    const preferred = unref(placement);
    let resolved: FloatingPlacement = preferred;
    let top = 0;
    let left = 0;
    let maxHeight: number | undefined;

    const spaceBelow = vp.height - refRect.bottom - offset - viewportPadding;
    const spaceAbove = refRect.top - offset - viewportPadding;
    const spaceRight = vp.width - refRect.right - offset - viewportPadding;
    const spaceLeft = refRect.left - offset - viewportPadding;

    if (preferred === 'bottom-start' || preferred === 'bottom-end' || preferred === 'bottom') {
      const shouldFlipTop = spaceBelow < targetHeight && spaceAbove > spaceBelow;
      if (shouldFlipTop) {
        resolved =
          preferred === 'bottom-start'
            ? 'top-start'
            : preferred === 'bottom-end'
              ? 'top-end'
              : 'top';
        const availableH = Math.max(minMaxHeight, spaceAbove);
        maxHeight = availableH;
        const usedH = Math.min(targetHeight, availableH);
        top = refRect.top - usedH - offset;
      } else {
        const availableH = Math.max(minMaxHeight, spaceBelow);
        maxHeight = availableH;
        top = refRect.bottom + offset;
      }
      if (preferred === 'bottom-start') {
        left = refRect.left;
      } else if (preferred === 'bottom-end') {
        left = refRect.right - targetWidth;
      } else {
        left = refRect.left + refRect.width / 2 - targetWidth / 2;
      }
    } else if (preferred === 'top-start' || preferred === 'top-end' || preferred === 'top') {
      const shouldFlipBottom = spaceAbove < targetHeight && spaceBelow > spaceAbove;
      if (shouldFlipBottom) {
        resolved =
          preferred === 'top-start'
            ? 'bottom-start'
            : preferred === 'top-end'
              ? 'bottom-end'
              : 'bottom';
        const availableH = Math.max(minMaxHeight, spaceBelow);
        maxHeight = availableH;
        top = refRect.bottom + offset;
      } else {
        const availableH = Math.max(minMaxHeight, spaceAbove);
        maxHeight = availableH;
        const usedH = Math.min(targetHeight, availableH);
        top = refRect.top - usedH - offset;
      }
      if (preferred === 'top-start') {
        left = refRect.left;
      } else if (preferred === 'top-end') {
        left = refRect.right - targetWidth;
      } else {
        left = refRect.left + refRect.width / 2 - targetWidth / 2;
      }
    } else if (preferred === 'left') {
      maxHeight = Math.max(0, vp.height - viewportPadding * 2);
      if (spaceLeft < targetWidth && spaceRight > spaceLeft) {
        resolved = 'right';
        left = refRect.right + offset;
      } else {
        left = refRect.left - targetWidth - offset;
      }
      top = refRect.top + refRect.height / 2 - targetHeight / 2;
    } else if (preferred === 'right') {
      maxHeight = Math.max(0, vp.height - viewportPadding * 2);
      if (spaceRight < targetWidth && spaceLeft > spaceRight) {
        resolved = 'left';
        left = refRect.left - targetWidth - offset;
      } else {
        left = refRect.right + offset;
      }
      top = refRect.top + refRect.height / 2 - targetHeight / 2;
    }

    // 四边视口安全夹紧（保证窄屏也不越界裁切）
    const maxLeft = Math.max(viewportPadding, vp.width - targetWidth - viewportPadding);
    left = Math.min(Math.max(viewportPadding, left), maxLeft);

    const effectiveHeight =
      maxHeight !== undefined ? Math.min(targetHeight, maxHeight) : targetHeight;
    const maxTop = Math.max(viewportPadding, vp.height - effectiveHeight - viewportPadding);
    top = Math.min(Math.max(viewportPadding, top), maxTop);

    coords.value = {
      top: Math.round(top),
      left: Math.round(left),
      width: matchReferenceWidth || fixedWidth ? Math.round(targetWidth) : undefined,
      maxHeight: maxHeight !== undefined ? Math.round(maxHeight) : undefined,
      resolvedPlacement: resolved,
    };
  };

  const scheduleUpdate = (): void => {
    if (!isOpen.value) return;
    if (typeof requestAnimationFrame !== 'function') {
      computePosition();
      return;
    }
    if (rafId !== null) return;
    rafId = requestAnimationFrame(() => {
      rafId = null;
      if (isOpen.value) {
        computePosition();
      }
    });
  };

  const handleResize = (): void => {
    if (onViewportResize) {
      onViewportResize();
      return;
    }
    scheduleUpdate();
  };

  const attachListeners = (): void => {
    if (listenersAttached || typeof window === 'undefined') return;
    listenersAttached = true;
    window.addEventListener('scroll', scheduleUpdate, { capture: true, passive: true });
    window.addEventListener('resize', handleResize, { passive: true });
    if (typeof ResizeObserver === 'function') {
      resizeObserver = new ResizeObserver(scheduleUpdate);
      if (referenceRef?.value) resizeObserver.observe(referenceRef.value);
      if (floatingRef?.value) resizeObserver.observe(floatingRef.value);
    }
  };

  const detachListeners = (): void => {
    if (rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (listenersAttached && typeof window !== 'undefined') {
      listenersAttached = false;
      window.removeEventListener('scroll', scheduleUpdate, { capture: true });
      window.removeEventListener('resize', handleResize);
    }
    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }
  };

  watch(
    isOpen,
    async (open) => {
      if (open) {
        computePosition();
        await nextTick();
        if (!isOpen.value) return;
        computePosition();
        attachListeners();
      } else {
        detachListeners();
      }
    },
    { immediate: true }
  );

  if (virtualPoint) {
    watch(
      () => {
        const pt = unref(virtualPoint);
        return pt ? `${pt.x}:${pt.y}` : '';
      },
      async () => {
        if (!isOpen.value) return;
        computePosition();
        await nextTick();
        if (isOpen.value) computePosition();
      }
    );
  }

  onUnmounted(() => {
    detachListeners();
  });

  const floatingStyle = computed(() => {
    const style: Record<string, string | number> = {
      top: `${coords.value.top}px`,
      left: `${coords.value.left}px`,
      zIndex: unref(zIndex),
    };
    if (coords.value.width !== undefined) {
      style.width = `${coords.value.width}px`;
    }
    if (maxWidth !== undefined) {
      const available = Math.max(0, getViewportSize().width - viewportPadding * 2);
      style.maxWidth = `${Math.max(0, Math.min(maxWidth, available))}px`;
    }
    if (coords.value.maxHeight !== undefined) {
      style.maxHeight = `${coords.value.maxHeight}px`;
    }
    return style;
  });

  return {
    coords,
    floatingStyle,
    update: computePosition,
    scheduleUpdate,
  };
}
