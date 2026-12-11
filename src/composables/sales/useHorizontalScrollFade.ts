import type { Directive } from 'vue';

interface ScrollFadeElement extends HTMLElement {
  __salesScrollFadeCleanup__?: () => void;
}

function syncScrollFadeState(el: HTMLElement): void {
  const hasMoreLeft = el.clientWidth > 0 && el.scrollLeft > 4;
  if (hasMoreLeft) {
    el.dataset.scrollMoreLeft = 'true';
  } else {
    delete el.dataset.scrollMoreLeft;
  }

  const remainingRight = el.scrollWidth - el.clientWidth - el.scrollLeft;
  const hasMoreRight = el.clientWidth > 0 && remainingRight > 4;
  if (hasMoreRight) {
    el.dataset.scrollMoreRight = 'true';
  } else {
    delete el.dataset.scrollMoreRight;
  }
}

/**
 * 横向滚动条动态边缘渐隐指令：
 * 仅当容器真实发生横向溢出且对应方向仍有更多内容时才挂载渐隐标记，
 * 避免短列表或已滑到底时永久半透明裁切首尾胶囊/缩略图。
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
      delete el.dataset.scrollMoreLeft;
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
