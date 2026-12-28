<template>
  <Teleport to="body">
    <transition
      enter-active-class="transition-opacity ease-out-expo duration-200 motion-reduce:transition-none"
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

            <!-- Header（向 #header 透传 titleId，未绑定 id 时自动降级 aria-label 防止悬空 aria-labelledby） -->
            <div
              v-if="title || $slots.header"
              class="flex items-center justify-between gap-2 border-b border-(--border-color) px-4 py-3.5 sm:px-6 sm:py-4"
            >
              <slot name="header" :title-id="modalTitleId">
                <h3 :id="modalTitleId" class="text-lg font-semibold text-(--text-main)">
                  {{ title }}
                </h3>
              </slot>
              <Tooltip v-if="closable" :content="t('common.close')">
                <button
                  type="button"
                  :aria-label="t('common.close')"
                  class="-mr-2 inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full text-(--text-muted) transition-colors hover:bg-(--bg-hover) hover:text-(--text-main) focus-visible:ring-2 focus-visible:ring-(--color-focus-ring,var(--color-primary)) focus:outline-none"
                  @click="close"
                >
                  <AppIcon name="x-mark" class="size-5" />
                </button>
              </Tooltip>
            </div>

            <!-- Body -->
            <div
              data-modal-body
              class="min-h-0 flex-1 overscroll-contain"
              :class="[
                bodyFlex ? 'flex flex-col overflow-hidden' : 'overflow-y-auto p-4 sm:p-6',
                bodyBottomSafeClass,
                bodyClass,
              ]"
            >
              <slot></slot>
            </div>

            <!-- Footer -->
            <div
              v-if="$slots.footer"
              class="flex justify-end gap-3 border-t border-(--border-color) bg-(--bg-muted)/50 px-4 py-3.5 sm:px-6 sm:py-4"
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
import { ref, computed, watch, nextTick, onUnmounted, useId, useSlots } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useModalStack } from '@/composables/useModalStack';
import { useFocusTrap } from '@/composables/useFocusTrap';
import AppIcon from '@/components/ui/AppIcon.vue';
import Tooltip from '@/components/ui/Tooltip.vue';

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
      ['sm', 'md', 'lg', 'xl', '2xl', '3xl', '4xl', '5xl', '6xl', '7xl', 'full'].includes(v),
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
const slots = useSlots();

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
// 当使用 #header 自定义插槽时，仅确认 DOM 内确实绑定了 modalTitleId 才输出 aria-labelledby，绝不产生悬空 ID 引用
const customHeaderHasTitleId = ref(false);

const hasCustomHeader = computed(() => Boolean(slots.header));

const syncCustomHeaderTitleBinding = () => {
  if (!hasCustomHeader.value) {
    customHeaderHasTitleId.value = false;
    return;
  }
  const surface = surfaceRef.value;
  if (!surface) {
    customHeaderHasTitleId.value = false;
    return;
  }
  customHeaderHasTitleId.value = Boolean(
    Array.from(surface.querySelectorAll('[id]')).some((el) => el.id === modalTitleId)
  );
};

const resolvedLabelledBy = computed(() => {
  if (props.labelledBy) return props.labelledBy;
  if (hasCustomHeader.value) {
    return customHeaderHasTitleId.value ? modalTitleId : undefined;
  }
  if (props.title) return modalTitleId;
  return undefined;
});

const resolvedAriaLabel = computed(() => {
  if (resolvedLabelledBy.value) return undefined;
  return props.ariaLabel || props.title || undefined;
});

const bodyBottomSafeClass = computed(() => {
  if (props.placement !== 'bottom-sheet' || Boolean(slots.footer)) return '';
  return 'pb-[max(1rem,env(safe-area-inset-bottom))] sm:pb-6';
});

const zStyle = computed(() => {
  if (props.zIndex !== null && props.zIndex !== undefined) {
    return { zIndex: props.zIndex };
  }
  return { zIndex: getZIndex(modalId.value) };
});

const backdropLeaveClass = computed(() =>
  props.placement === 'bottom-sheet'
    ? 'transition-opacity duration-200 motion-reduce:transition-none'
    : 'transition-opacity duration-150 motion-reduce:transition-none'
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
      enterActive:
        'transition-[transform,opacity] ease-out-expo duration-300 motion-reduce:transition-none',
      enterFrom:
        'opacity-0 translate-y-full sm:translate-y-3 sm:scale-[0.97] motion-reduce:translate-y-0 motion-reduce:scale-100',
      enterTo: 'opacity-100 translate-y-0 sm:scale-100',
      leaveActive: 'transition-[transform,opacity] ease-in duration-200 motion-reduce:transition-none',
      leaveFrom: 'opacity-100 translate-y-0 sm:scale-100',
      leaveTo:
        'opacity-0 translate-y-full sm:translate-y-2 sm:scale-[0.97] motion-reduce:translate-y-0 motion-reduce:scale-100',
    };
  }
  return {
    enterActive:
      'transition-[transform,opacity] ease-out-expo duration-250 motion-reduce:transition-none',
    enterFrom:
      'opacity-0 scale-[0.97] translate-y-3 motion-reduce:translate-y-0 motion-reduce:scale-100',
    enterTo: 'opacity-100 scale-100 translate-y-0',
    leaveActive: 'transition-[transform,opacity] duration-150 motion-reduce:transition-none',
    leaveFrom: 'opacity-100 scale-100 translate-y-0',
    leaveTo:
      'opacity-0 scale-[0.97] translate-y-2 motion-reduce:translate-y-0 motion-reduce:scale-100',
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
    '7xl': 'max-w-7xl',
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

let isRegistered = false;
const isOpen = computed(() => Boolean(props.modelValue));

const getModalSurface = () =>
  surfaceRef.value || document.querySelector(`[data-modal-surface="${modalId.value}"]`);

// 接入共享可见性感知焦点陷阱、归焦与栈顶 Escape 处理
useFocusTrap({
  active: isOpen,
  getContainer: getModalSurface,
  autoFocus: () => props.autoFocus,
  initialFocusScopeSelector: '[data-modal-body]',
  isTopGuard: isGlobalTop,
  onEscape: (e) => {
    if (props.closable) {
      e.preventDefault();
      close();
    }
  },
});

watch(
  () => props.modelValue,
  (visible) => {
    if (visible) {
      pointerDownStartedInside = false;
      if (!isRegistered) {
        register(modalId.value);
        isRegistered = true;
      }
      nextTick(syncCustomHeaderTitleBinding);
    } else if (isRegistered) {
      pointerDownStartedInside = false;
      isRegistered = false;
      customHeaderHasTitleId.value = false;
      unregister(modalId.value);
    }
  },
  { immediate: true }
);

onUnmounted(() => {
  if (isRegistered) {
    isRegistered = false;
    unregister(modalId.value);
  }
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
