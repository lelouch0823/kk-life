import type { Directive } from 'vue';

interface ScrollFadeElement extends HTMLElement {
  __salesScrollFadeCleanup__?: () => void;
}

function syncScrollFadeState(el: HTMLElement): void {
  const remainingRight = el.scrollWidth - el.clientWidth - el.scrollLeft;
  const hasMoreRight = el.clientWidth > 0 && remainingRight > 4;
  if (hasMoreRight) {
    el.dataset.scrollMoreRight = 'true';
  } else {
    delete el.dataset.scrollMoreRight;
  }
}

/**
 * 横向滚动条动态右缘渐隐指令：
 * 仅当容器真实发生横向溢出且尚未滑到最右端时才挂载 data-scroll-more-right="true"，
 * 避免短列表或已滑到底时永久半透明裁切末尾胶囊/缩略图。
 */
export const vScrollFadeX: Directive<ScrollFadeElement> = {
  mounted(el) {
    const update = () => syncScrollFadeState(el);
    update();

    const rafId = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(update) : 0;
    el.addEventListener('scroll', update, { passive: true });

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(update);
      resizeObserver.observe(el);
    }

    let mutationObserver: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined') {
      mutationObserver = new MutationObserver(update);
      mutationObserver.observe(el, { childList: true, subtree: true });
    }

    el.__salesScrollFadeCleanup__ = () => {
      if (rafId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
      el.removeEventListener('scroll', update);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      delete el.dataset.scrollMoreRight;
    };
  },
  updated(el) {
    syncScrollFadeState(el);
  },
  unmounted(el) {
    el.__salesScrollFadeCleanup__?.();
    delete el.__salesScrollFadeCleanup__;
  },
};
