<template>
  <Teleport to="body">
    <transition
      enter-active-class="transition ease-out-expo duration-200"
      enter-from-class="opacity-0"
      enter-to-class="opacity-100"
      leave-active-class="transition duration-150"
      leave-from-class="opacity-100"
      leave-to-class="opacity-0"
    >
      <div
        v-if="modelValue"
        :class="backdropClass"
        :style="backdropStyle"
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
            role="dialog"
            aria-modal="true"
            :aria-labelledby="labelledBy || (title ? modalTitleId : undefined)"
            :data-modal-surface="modalId"
            :data-modal-placement="placement"
            class="flex w-full flex-col overflow-hidden border border-(--border-color) bg-(--color-modal-bg) text-(--text-main) shadow-2xl"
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
                <h3 :id="modalTitleId" class="text-primary text-lg font-semibold">{{ title }}</h3>
              </slot>
              <button
                v-if="closable"
                type="button"
                :aria-label="t('common.close')"
                class="-mr-2 inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full text-(--text-muted) transition-colors hover:bg-(--bg-hover) hover:text-(--text-main) focus-visible:ring-2 focus-visible:ring-(--sales-focus-ring,var(--color-primary)) focus:outline-none"
                @click="close"
              >
                <AppIcon name="x-mark" class="size-5" />
              </button>
            </div>

            <!-- Body -->
            <div
              data-modal-body
              class="min-h-0 flex-1 overflow-y-auto overscroll-contain p-6"
              :class="bodyClass"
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
import { ref, computed, watch, nextTick, onUnmounted } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useModalStack } from '@/composables/useModalStack';
import AppIcon from '@/components/ui/AppIcon.vue';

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
  labelledBy: {
    type: String,
    default: '',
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

// 智能堆叠管理
const {
  generateModalId,
  register,
  unregister,
  shouldShowBlur,
  isTopModal,
  getZIndex,
  hasOpenModals,
} = useModalStack();
const modalId = ref(generateModalId());
const modalTitleId = computed(() => `modal-title-${modalId.value}`);

// 动态 z-index 样式
// SOTA: 使用 inline style 而不是 Tailwind class，因为动态数值类名在生产构建中无法被正确提取
const zStyle = computed(() => {
  // 如果传入了有效的 zIndex prop，优先使用
  if (props.zIndex !== null && props.zIndex !== undefined) {
    return { zIndex: props.zIndex };
  }
  // 否则使用自动计算的层级
  return { zIndex: getZIndex(modalId.value) };
});

// 背景样式类（只有最顶层显示毛玻璃；支持 placement 与 themeClass 透传）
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

// 背景色样式（使用 inline style 因为 Tailwind 无法解析 rgba CSS 变量）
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

const close = () => {
  emit('update:modelValue', false);
  emit('close');
};

const handleBackdropClick = () => {
  if (props.closeOnBackdrop) {
    close();
  }
};

// 记录打开前的焦点元素，关闭时恢复
let previouslyFocusedElement = null;

const syncBodyScrollLock = () => {
  document.body.style.overflow = hasOpenModals.value ? 'hidden' : '';
};

// ESC 键关闭（仅最顶层响应）
const handleKeydown = (e) => {
  if (!props.modelValue || !isTopModal(modalId.value)) return;

  // 内层浮层（Select 下拉、Autocomplete、CommandPalette 等）处理 Esc 时会
  // preventDefault；已被消费的按键不应再冒泡关闭 Modal，否则收起下拉会连带丢弃整表单
  if (e.defaultPrevented) return;

  if (e.key === 'Escape' && props.closable) {
    close();
    return;
  }

  // 焦点陷阱：Tab 时焦点在 Modal 内循环
  if (e.key === 'Tab') {
    const focusableEls = getFocusableElements();
    if (focusableEls.length === 0) return;

    const first = focusableEls[0];
    const last = focusableEls[focusableEls.length - 1];

    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }
};

// 获取 Modal 内可聚焦元素（使用 modalId 精确匹配当前 Modal）
const getFocusableElements = () => {
  const modalEl = document.querySelector(`[data-modal-surface="${modalId.value}"]`);
  if (!modalEl) return [];
  return Array.from(
    modalEl.querySelectorAll(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )
  );
};

// 注册/注销 Modal
watch(
  () => props.modelValue,
  (visible) => {
    if (visible) {
      // 保存当前焦点元素，关闭后恢复
      previouslyFocusedElement = document.activeElement;
      register(modalId.value);
      syncBodyScrollLock();
      document.addEventListener('keydown', handleKeydown);
      // 自动聚焦：优先聚焦 body 内容里第一个可交互元素（通常是表单字段），
      // header 的关闭按钮排在 DOM 最前，直接取第一个会总是聚焦到"关闭"，
      // 用户开弹窗后直接回车会误关弹窗
      nextTick(() => {
        const modalEl = document.querySelector(`[data-modal-surface="${modalId.value}"]`);
        const bodyEl = modalEl?.querySelector('[data-modal-body]');
        const scope = bodyEl || modalEl;
        const focusableEls = scope
          ? Array.from(
              scope.querySelectorAll(
                'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
              )
            )
          : [];
        if (focusableEls.length > 0) {
          focusableEls[0].focus();
        }
      });
    } else {
      unregister(modalId.value);
      syncBodyScrollLock();
      document.removeEventListener('keydown', handleKeydown);
      // 恢复焦点到打开前的元素
      if (previouslyFocusedElement && typeof previouslyFocusedElement.focus === 'function') {
        previouslyFocusedElement.focus();
        previouslyFocusedElement = null;
      }
    }
  },
  { immediate: true }
);

onUnmounted(() => {
  unregister(modalId.value);
  document.removeEventListener('keydown', handleKeydown);
  syncBodyScrollLock();
});
</script>

<style scoped>
@media print {
  /* Remove dark backdrop */
  :deep(.fixed.inset-0) {
    background: transparent !important;
    position: static !important;
    padding: 0 !important;
    overflow: visible !important;
  }

  /* Remove modal card shadow and border */
  :deep([data-modal-surface]) {
    box-shadow: none !important;
    border: none !important;
    border-radius: 0 !important;
    max-height: none !important;
  }

  /* Ensure muted text uses variables */
  button[aria-label] {
    display: none !important;
  }
}
</style>
