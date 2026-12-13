<template>
  <Teleport to="body">
    <transition
      enter-active-class="transition ease-out-expo duration-200"
      enter-from-class="opacity-0"
      enter-to-class="opacity-100"
      :leave-active-class="backdropLeaveClass"
      leave-from-class="opacity-100"
      leave-to-class="opacity-0"
    >
      <div
        v-if="modelValue"
        data-modal-backdrop
        :class="backdropClass"
        :style="backdropStyle"
        @pointerdown="handleBackdropPointerDown"
        @click.self="handleBackdropClick"
      >
        <transition
          :enter-active-class="panelTransitionClasses.enterActive"
          :enter-from-class="panelTransitionClasses.enterFrom"
          :enter-to-class="panelTransitionClasses.enterTo"
          :leave-active-class="panelTransitionClasses.leaveActive"
          :leave-from-class="panelTransitionClasses.leaveFrom"
          :leave-to-class="panelTransitionClasses.leaveTo"
        >
          <div
            v-if="modelValue"
            ref="surfaceRef"
            role="dialog"
            aria-modal="true"
            tabindex="-1"
            :aria-labelledby="resolvedLabelledBy"
            :aria-label="resolvedAriaLabel"
            :aria-describedby="describedBy || undefined"
            :data-modal-surface="modalId"
            :data-modal-placement="placement"
            class="flex w-full flex-col overflow-hidden border border-(--border-color) bg-(--color-modal-bg) text-(--text-main) shadow-2xl focus:outline-none"
            :class="[surfacePlacementClass, sizeClass]"
          >
            <!-- Mobile Bottom-Sheet Grab Handle -->
            <div
              v-if="placement === 'bottom-sheet'"
              aria-hidden="true"
              class="flex justify-center pt-2.5 pb-1 sm:hidden"
            >
              <span class="h-1 w-10 rounded-full bg-(--border-strong)/60" />
            </div>

            <!-- Header -->
            <div
              v-if="title || $slots.header"
              class="flex items-center justify-between gap-2 border-b border-(--border-color) px-5 py-3.5 sm:px-6 sm:py-4"
            >
              <slot name="header">
                <h3 :id="modalTitleId" class="text-lg font-semibold text-(--text-main)">
                  {{ title }}
                </h3>
              </slot>
              <button
                v-if="closable"
                type="button"
                :aria-label="t('common.close')"
                class="-mr-2 inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full text-(--text-muted) transition-colors hover:bg-(--bg-hover) hover:text-(--text-main) focus-visible:ring-2 focus-visible:ring-(--color-focus-ring,var(--color-primary)) focus:outline-none"
                @click="close"
              >
                <AppIcon name="x-mark" class="size-5" />
              </button>
            </div>

            <!-- Body -->
            <div
              data-modal-body
              class="min-h-0 flex-1 overscroll-contain"
              :class="[bodyFlex ? 'flex flex-col overflow-hidden' : 'overflow-y-auto p-6', bodyClass]"
            >
              <slot></slot>
            </div>

            <!-- Footer -->
            <div
              v-if="$slots.footer"
              class="flex justify-end gap-3 border-t border-(--border-color) bg-(--bg-muted)/50 px-5 py-3.5 sm:px-6 sm:py-4"
              :class="
                placement === 'bottom-sheet'
                  ? 'pb-[max(0.875rem,env(safe-area-inset-bottom))] sm:pb-4'
                  : ''
              "
            >
              <slot name="footer"></slot>
            </div>
          </div>
        </transition>
      </div>
    </transition>
  </Teleport>
</template>

<script setup>
import { ref, computed, watch, nextTick, onUnmounted, useId } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useModalStack } from '@/composables/useModalStack';
import AppIcon from '@/components/ui/AppIcon.vue';

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), details > summary:first-of-type';

const props = defineProps({
  modelValue: {
    type: Boolean,
    default: false,
  },
  title: {
    type: String,
    default: '',
  },
  size: {
    type: String,
    default: 'md',
    validator: (v) =>
      ['sm', 'md', 'lg', 'xl', '2xl', '3xl', '4xl', '5xl', '6xl', 'full'].includes(v),
  },
  closable: {
    type: Boolean,
    default: true,
  },
  closeOnBackdrop: {
    type: Boolean,
    default: true,
  },
  bodyClass: {
    type: String,
    default: '',
  },
  /** 将 [data-modal-body] 设为 flex-col 容器（供 OverlayScaffold 实现真正粘性头尾 + 仅主体滚动） */
  bodyFlex: {
    type: Boolean,
    default: false,
  },
  labelledBy: {
    type: String,
    default: '',
  },
  describedBy: {
    type: String,
    default: '',
  },
  ariaLabel: {
    type: String,
    default: '',
  },
  /** 打开后的初始聚焦策略：first（聚焦 body 首个交互控件）| container（聚焦弹窗容器，避免移动端抽屉误弹软键盘）| none */
  autoFocus: {
    type: String,
    default: 'first',
    validator: (v) => ['first', 'container', 'none'].includes(v),
  },
  zIndex: {
    type: [Number, String],
    default: null,
  },
  /** 对话框布局形态：center（默认居中）| bottom-sheet（移动端底部贴边抽屉，sm+ 自动居中） */
  placement: {
    type: String,
    default: 'center',
    validator: (v) => ['center', 'bottom-sheet'].includes(v),
  },
  /** 透传到 Teleport 根容器的主题类名（如 sales-editorial-theme） */
  themeClass: {
    type: String,
    default: '',
  },
});

const emit = defineEmits(['update:modelValue', 'close']);
const { t } = useI18n();

const {
  generateModalId,
  register,
  unregister,
  shouldShowBlur,
  isTopModal,
  isTopLayer,
  getZIndex,
} = useModalStack();

const isGlobalTop = () =>
  typeof isTopLayer === 'function' ? isTopLayer(modalId.value) : isTopModal(modalId.value);

const modalId = ref(generateModalId());
const modalTitleId = useId();
const surfaceRef = ref(null);

const resolvedLabelledBy = computed(() => {
  if (props.labelledBy) return props.labelledBy;
  if (props.title) return modalTitleId;
  return undefined;
});

const resolvedAriaLabel = computed(() => {
  if (resolvedLabelledBy.value) return undefined;
  return props.ariaLabel || undefined;
});

const zStyle = computed(() => {
  if (props.zIndex !== null && props.zIndex !== undefined) {
    return { zIndex: props.zIndex };
  }
  return { zIndex: getZIndex(modalId.value) };
});

const backdropLeaveClass = computed(() =>
  props.placement === 'bottom-sheet' ? 'transition duration-200' : 'transition duration-150'
);

const backdropClass = computed(() => {
  const layout =
    props.placement === 'bottom-sheet'
      ? 'fixed inset-0 flex items-end justify-center p-0 sm:items-center sm:px-4 sm:py-6 overflow-hidden'
      : 'fixed inset-0 flex items-center justify-center px-4 py-6 overflow-hidden';
  const blur = shouldShowBlur(modalId.value) ? 'backdrop-blur-sm' : '';
  return [layout, blur, props.themeClass].filter(Boolean).join(' ');
});

const surfacePlacementClass = computed(() =>
  props.placement === 'bottom-sheet'
    ? 'max-h-[90svh] sm:max-h-[90dvh] rounded-t-2xl rounded-b-none border-x-0 border-b-0 sm:rounded-2xl sm:border'
    : 'max-h-[90dvh] rounded-2xl'
);

const panelTransitionClasses = computed(() => {
  if (props.placement === 'bottom-sheet') {
    return {
      enterActive: 'transition-[transform,opacity] ease-out-expo duration-300',
      enterFrom: 'opacity-0 translate-y-full sm:translate-y-3 sm:scale-[0.97]',
      enterTo: 'opacity-100 translate-y-0 sm:scale-100',
      leaveActive: 'transition-[transform,opacity] ease-in duration-200',
      leaveFrom: 'opacity-100 translate-y-0 sm:scale-100',
      leaveTo: 'opacity-0 translate-y-full sm:translate-y-2 sm:scale-[0.97]',
    };
  }
  return {
    enterActive: 'transition-[transform,opacity] ease-out-expo duration-250',
    enterFrom: 'opacity-0 scale-[0.97] translate-y-3',
    enterTo: 'opacity-100 scale-100 translate-y-0',
    leaveActive: 'transition-[transform,opacity] duration-150',
    leaveFrom: 'opacity-100 scale-100 translate-y-0',
    leaveTo: 'opacity-0 scale-[0.97] translate-y-2',
  };
});

const backdropStyle = computed(() => {
  const bgColor = shouldShowBlur(modalId.value)
    ? 'var(--color-overlay-blur)'
    : 'var(--color-overlay-dim)';
  return {
    ...zStyle.value,
    backgroundColor: bgColor,
  };
});

const sizeClass = computed(() => {
  const sizes = {
    sm: 'max-w-sm',
    md: 'max-w-md',
    lg: 'max-w-lg',
    xl: 'max-w-xl',
    '2xl': 'max-w-2xl',
    '3xl': 'max-w-3xl',
    '4xl': 'max-w-4xl',
    '5xl': 'max-w-5xl',
    '6xl': 'max-w-6xl',
    full: 'max-w-full',
  };
  return sizes[props.size];
});

// 记录 pointerdown 是否始于弹窗内部，防止表单内拖拽选字松手到遮罩上误关弹窗
let pointerDownStartedInside = false;

const handleBackdropPointerDown = (event) => {
  pointerDownStartedInside = event.target !== event.currentTarget;
};

const close = () => {
  pointerDownStartedInside = false;
  emit('update:modelValue', false);
  emit('close');
};

const handleBackdropClick = () => {
  if (pointerDownStartedInside) {
    pointerDownStartedInside = false;
    return;
  }
  if (props.closeOnBackdrop) {
    close();
  }
};

let previouslyFocusedElement = null;
let isRegistered = false;

const isElementFocusableVisible = (el) => {
  if (!(el instanceof HTMLElement)) return false;
  if (el.hasAttribute('disabled') || el.hasAttribute('hidden')) return false;
  if (el.closest('[inert], [hidden], [aria-hidden="true"]')) return false;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    let curr = el;
    while (curr && curr !== document.body) {
      const style = window.getComputedStyle(curr);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      curr = curr.parentElement;
    }
  }
  return true;
};

const getModalSurface = () =>
  surfaceRef.value || document.querySelector(`[data-modal-surface="${modalId.value}"]`);

const getFocusableElements = (rootEl = getModalSurface()) => {
  if (!rootEl) return [];
  return Array.from(rootEl.querySelectorAll(FOCUSABLE_SELECTOR)).filter(isElementFocusableVisible);
};

const focusSafely = (el) => {
  if (!el || typeof el.focus !== 'function') return;
  try {
    el.focus({ preventScroll: true });
  } catch {
    el.focus();
  }
};

const handleKeydown = (e) => {
  if (!props.modelValue || !isGlobalTop()) return;
  if (e.defaultPrevented) return;

  if (e.key === 'Escape' && props.closable) {
    e.preventDefault();
    close();
    return;
  }

  // 可见性感知焦点陷阱：兼容 0 可聚焦元素、隐藏元素及焦点外逸场景
  if (e.key === 'Tab') {
    const surface = getModalSurface();
    const focusableEls = getFocusableElements(surface);
    if (focusableEls.length === 0) {
      e.preventDefault();
      focusSafely(surface);
      return;
    }

    const first = focusableEls[0];
    const last = focusableEls[focusableEls.length - 1];
    const active = document.activeElement;
    const isInside = surface ? surface.contains(active) : false;

    if (!isInside) {
      e.preventDefault();
      focusSafely(e.shiftKey ? last : first);
      return;
    }

    if (e.shiftKey && (active === first || active === surface)) {
      e.preventDefault();
      focusSafely(last);
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      focusSafely(first);
    }
  }
};

watch(
  () => props.modelValue,
  (visible) => {
    if (visible) {
      pointerDownStartedInside = false;
      previouslyFocusedElement = document.activeElement;
      if (!isRegistered) {
        register(modalId.value);
        isRegistered = true;
      }
      document.addEventListener('keydown', handleKeydown);

      if (props.autoFocus !== 'none') {
        nextTick(() => {
          const modalEl = getModalSurface();
          if (!modalEl) return;
          if (props.autoFocus === 'container') {
            focusSafely(modalEl);
            return;
          }
          // 优先聚焦 body 内容里首个可见交互控件（避免默认聚焦关闭钮导致回车误关）
          const bodyEl = modalEl.querySelector('[data-modal-body]');
          const bodyFocusable = getFocusableElements(bodyEl);
          if (bodyFocusable.length > 0) {
            focusSafely(bodyFocusable[0]);
            return;
          }
          const allFocusable = getFocusableElements(modalEl);
          focusSafely(allFocusable[0] || modalEl);
        });
      }
    } else if (isRegistered) {
      pointerDownStartedInside = false;
      isRegistered = false;
      unregister(modalId.value);
      document.removeEventListener('keydown', handleKeydown);

      // 焦点归还：触发元素仍在 DOM 中则直接归焦，若已卸载（如删除行）则安全兜底至 main 或 body
      if (previouslyFocusedElement) {
        const target = previouslyFocusedElement;
        previouslyFocusedElement = null;
        if (target.isConnected && typeof target.focus === 'function') {
          focusSafely(target);
        } else if (typeof document !== 'undefined') {
          const fallback = document.querySelector('main, [role="main"]');
          if (fallback instanceof HTMLElement) {
            if (!fallback.hasAttribute('tabindex')) fallback.setAttribute('tabindex', '-1');
            focusSafely(fallback);
          }
        }
      }
    }
  },
  { immediate: true }
);

onUnmounted(() => {
  if (isRegistered) {
    isRegistered = false;
    unregister(modalId.value);
  }
  document.removeEventListener('keydown', handleKeydown);
});
</script>

<style>
@media print {
  [data-modal-backdrop] {
    background: transparent !important;
    position: static !important;
    padding: 0 !important;
    overflow: visible !important;
  }

  [data-modal-surface] {
    box-shadow: none !important;
    border: none !important;
    border-radius: 0 !important;
    max-height: none !important;
  }
}
</style>
