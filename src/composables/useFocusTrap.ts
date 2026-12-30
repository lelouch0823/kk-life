import { nextTick, onUnmounted, watch, type Ref } from 'vue';

export const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), details > summary:first-of-type';

export type AutoFocusStrategy = 'first' | 'container' | 'none';

export interface UseFocusTrapOptions {
  /** 焦点陷阱是否激活 */
  active: Ref<boolean>;
  /** 约束焦点的容器元素 getter 或 Ref */
  getContainer: () => HTMLElement | null | undefined;
  /** 初始聚焦策略：first（优先容器内可聚焦控件）| container（容器本身）| none */
  autoFocus?: AutoFocusStrategy | (() => AutoFocusStrategy);
  /** 优先聚焦子容器选择器（如 Modal 的 [data-modal-body]） */
  initialFocusScopeSelector?: string;
  /** 归焦时若原触发元素已卸载的兜底选择器 */
  restoreFallbackSelector?: string;
  /** 仅当返回 true 时接管 Tab/Escape（用于多弹窗堆叠仅栈顶生效） */
  isTopGuard?: () => boolean;
  /** 是否在关闭时自动将焦点归还到打开前的元素（默认 true） */
  restoreFocus?: boolean;
  /** 可选自定义 Escape 处理器（若未提供，Escape 不被截获） */
  onEscape?: (event: KeyboardEvent) => void;
}

export function isElementFocusableVisible(el: Element | null): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false;
  if (el.hasAttribute('disabled') || el.hasAttribute('hidden')) return false;
  if (el.closest('[inert], [hidden], [aria-hidden="true"]')) return false;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    let curr: HTMLElement | null = el;
    while (curr && curr !== document.body) {
      const style = window.getComputedStyle(curr);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      curr = curr.parentElement;
    }
  }
  return true;
}

export function getFocusableElements(rootEl: HTMLElement | null | undefined): HTMLElement[] {
  if (!rootEl) return [];
  return Array.from(rootEl.querySelectorAll(FOCUSABLE_SELECTOR)).filter(isElementFocusableVisible);
}

export function focusSafely(el: HTMLElement | null | undefined): void {
  if (!el || typeof el.focus !== 'function') return;
  try {
    el.focus({ preventScroll: true });
  } catch {
    el.focus();
  }
}

/**
 * 共享可见性感知焦点陷阱与焦点归还原语（Modal / Drawer / CommandPalette / Lightbox 统一复用）
 */
export function useFocusTrap(options: UseFocusTrapOptions) {
  const {
    active,
    getContainer,
    autoFocus = 'first',
    initialFocusScopeSelector,
    restoreFallbackSelector = 'main, [role="main"]',
    isTopGuard = () => true,
    restoreFocus = true,
    onEscape,
  } = options;

  let previouslyFocusedElement: HTMLElement | null = null;
  let listenerAttached = false;

  const resolveAutoFocus = (): AutoFocusStrategy =>
    typeof autoFocus === 'function' ? autoFocus() : autoFocus;

  const handleKeydown = (e: KeyboardEvent): void => {
    if (!active.value || !isTopGuard()) return;
    if (e.defaultPrevented) return;

    if (e.key === 'Escape' && typeof onEscape === 'function') {
      onEscape(e);
      return;
    }

    if (e.key !== 'Tab') return;

    const surface = getContainer();
    if (!surface) return;

    const focusableEls = getFocusableElements(surface);
    if (focusableEls.length === 0) {
      e.preventDefault();
      focusSafely(surface);
      return;
    }

    const first = focusableEls[0];
    const last = focusableEls[focusableEls.length - 1];
    const currentActive = document.activeElement as HTMLElement | null;
    const isInside = currentActive ? surface.contains(currentActive) : false;

    if (!isInside) {
      e.preventDefault();
      focusSafely(e.shiftKey ? last : first);
      return;
    }

    if (e.shiftKey && (currentActive === first || currentActive === surface)) {
      e.preventDefault();
      focusSafely(last);
    } else if (!e.shiftKey && currentActive === last) {
      e.preventDefault();
      focusSafely(first);
    }
  };

  const attach = (): void => {
    if (listenerAttached || typeof document === 'undefined') return;
    document.addEventListener('keydown', handleKeydown);
    listenerAttached = true;
  };

  const detach = (): void => {
    if (!listenerAttached || typeof document === 'undefined') return;
    document.removeEventListener('keydown', handleKeydown);
    listenerAttached = false;
  };

  let isUnmounted = false;

  const focusInitial = (): void => {
    const strategy = resolveAutoFocus();
    if (strategy === 'none') return;
    nextTick(() => {
      if (isUnmounted || !active.value || typeof HTMLElement === 'undefined') return;
      const surface = getContainer();
      if (!surface) return;
      if (strategy === 'container') {
        focusSafely(surface);
        return;
      }
      if (initialFocusScopeSelector) {
        const scopedEl = surface.querySelector(initialFocusScopeSelector);
        if (scopedEl instanceof HTMLElement) {
          const scopedFocusable = getFocusableElements(scopedEl);
          if (scopedFocusable.length > 0) {
            focusSafely(scopedFocusable[0]);
            return;
          }
        }
      }
      const allFocusable = getFocusableElements(surface);
      focusSafely(allFocusable[0] || surface);
    });
  };

  const restorePreviousFocus = (): void => {
    if (!restoreFocus) {
      previouslyFocusedElement = null;
      return;
    }
    const target = previouslyFocusedElement;
    previouslyFocusedElement = null;
    if (!target) return;

    if (target.isConnected && typeof target.focus === 'function') {
      focusSafely(target);
      return;
    }
    if (typeof document !== 'undefined' && restoreFallbackSelector) {
      const fallback = document.querySelector(restoreFallbackSelector);
      if (fallback instanceof HTMLElement) {
        if (!fallback.hasAttribute('tabindex')) {
          fallback.setAttribute('tabindex', '-1');
        }
        focusSafely(fallback);
      }
    }
  };

  watch(
    active,
    (isActive, wasActive) => {
      if (isActive) {
        if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
          previouslyFocusedElement = document.activeElement;
        }
        attach();
        focusInitial();
      } else if (wasActive || listenerAttached) {
        detach();
        restorePreviousFocus();
      }
    },
    { immediate: true }
  );

  onUnmounted(() => {
    isUnmounted = true;
    detach();
  });

  return {
    getFocusableElements: () => getFocusableElements(getContainer()),
    focusInitial,
    restorePreviousFocus,
    detach,
  };
}
