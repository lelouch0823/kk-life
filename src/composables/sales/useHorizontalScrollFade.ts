import type { Directive } from 'vue';

interface ScrollFadeElement extends HTMLElement {
  __salesScrollFadeCleanup__?: () => void;
  __salesScrollFadeSchedule__?: () => void;
}

const EDGE_EPSILON = 4;

/**
 * 计算容器当前水平滚动的逻辑起/终边是否仍有未展示内容（兼容 LTR 与 RTL 负值/反向 scrollLeft）。
 * 同时保持 data-scroll-more-left / data-scroll-more-right 物理属性语义，便于 CSS 稳定映射。
 */
function syncScrollFadeState(el: HTMLElement): void {
  const clientWidth = el.clientWidth;
  const scrollWidth = el.scrollWidth;
  if (clientWidth <= 0 || scrollWidth <= clientWidth + EDGE_EPSILON) {
    delete el.dataset.scrollMoreLeft;
    delete el.dataset.scrollMoreRight;
    return;
  }

  const maxScroll = scrollWidth - clientWidth;
  const isRtl =
    typeof window !== 'undefined' &&
    typeof window.getComputedStyle === 'function' &&
    window.getComputedStyle(el).direction === 'rtl';

  let distanceFromVisualLeft: number;
  let distanceFromVisualRight: number;

  if (!isRtl) {
    const pos = Math.max(0, el.scrollLeft);
    distanceFromVisualLeft = pos;
    distanceFromVisualRight = maxScroll - pos;
  } else if (el.scrollLeft <= 0) {
    // 标准现代浏览器（Chrome / Firefox / Safari 15+）RTL：最右端为 0，向左滚动为负值 [-maxScroll, 0]
    const scrolledLeft = Math.abs(el.scrollLeft);
    distanceFromVisualRight = scrolledLeft;
    distanceFromVisualLeft = maxScroll - scrolledLeft;
  } else {
    // 兼容旧版反向正值 RTL：最左端为 0，最右端为 maxScroll
    const pos = Math.min(maxScroll, el.scrollLeft);
    distanceFromVisualLeft = pos;
    distanceFromVisualRight = maxScroll - pos;
  }

  if (distanceFromVisualLeft > EDGE_EPSILON) {
    el.dataset.scrollMoreLeft = 'true';
  } else {
    delete el.dataset.scrollMoreLeft;
  }

  if (distanceFromVisualRight > EDGE_EPSILON) {
    el.dataset.scrollMoreRight = 'true';
  } else {
    delete el.dataset.scrollMoreRight;
  }
}

/**
 * 横向滚动条动态边缘渐隐指令（rAF Leading+Trailing 节流 + ResizeObserver + RTL 兼容）：
 * - 避免每帧多次 scroll / DOM 更新同步强制重排（Forced Reflow）；
 * - 移除了高开销 subtree MutationObserver，仅在 ResizeObserver 与 rAF 合并后的更新时重算。
 */
export const vScrollFadeX: Directive<ScrollFadeElement> = {
  mounted(el) {
    let rafId = 0;
    let pendingTrailing = false;

    const flush = () => {
      rafId = 0;
      if (pendingTrailing) {
        pendingTrailing = false;
        syncScrollFadeState(el);
      }
    };

    // Leading + Trailing rAF 节流：首帧立即更新（零首帧延迟），同帧内高频事件合并到下一帧末执行
    const schedule = () => {
      if (rafId !== 0) {
        pendingTrailing = true;
        return;
      }
      syncScrollFadeState(el);
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(flush);
      }
    };

    // 异步合并触发（用于 Vue updated 钩子，绝不在渲染期同步强制重排）
    const scheduleDeferred = () => {
      pendingTrailing = true;
      if (rafId !== 0) return;
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(flush);
      } else {
        flush();
      }
    };

    syncScrollFadeState(el);
    const initialRafId =
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame(() => syncScrollFadeState(el))
        : 0;

    el.addEventListener('scroll', schedule, { passive: true });

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(scheduleDeferred);
      resizeObserver.observe(el);
    }

    el.__salesScrollFadeSchedule__ = scheduleDeferred;
    el.__salesScrollFadeCleanup__ = () => {
      if (initialRafId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(initialRafId);
      }
      if (rafId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
      rafId = 0;
      pendingTrailing = false;
      el.removeEventListener('scroll', schedule);
      resizeObserver?.disconnect();
      delete el.dataset.scrollMoreLeft;
      delete el.dataset.scrollMoreRight;
    };
  },
  updated(el) {
    el.__salesScrollFadeSchedule__?.();
  },
  unmounted(el) {
    el.__salesScrollFadeCleanup__?.();
    delete el.__salesScrollFadeCleanup__;
    delete el.__salesScrollFadeSchedule__;
  },
};
