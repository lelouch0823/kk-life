<template>
  <div
    class="relative inline-flex"
    @mouseenter="handleTriggerEnter"
    @mouseleave="handleTriggerLeave"
    @focusin="handleFocus"
    @focusout="handleBlur"
  >
    <div
      ref="trigger"
      class="min-w-0 flex-1"
      :aria-describedby="isVisible && content ? tooltipId : undefined"
    >
      <slot></slot>
    </div>

    <Teleport to="body">
      <transition
        enter-active-class="transition-[transform,opacity] ease-out-expo duration-150 motion-reduce:transition-none"
        enter-from-class="opacity-0 translate-y-1 motion-reduce:translate-y-0"
        enter-to-class="opacity-100 translate-y-0"
        leave-active-class="transition-[transform,opacity] duration-100 motion-reduce:transition-none"
        leave-from-class="opacity-100 translate-y-0"
        leave-to-class="opacity-0 translate-y-1 motion-reduce:translate-y-0"
      >
        <div
          v-if="isVisible && content"
          :id="tooltipId"
          ref="contentRef"
          role="tooltip"
          :style="floatingStyle"
          class="pointer-events-auto fixed inline-flex max-w-xs items-center gap-1.5 overflow-x-hidden overflow-y-auto overscroll-contain rounded-lg bg-(--text-main) px-2.5 py-1.5 text-xs leading-snug font-medium break-words whitespace-normal text-(--bg-card) shadow-lg"
          @mouseenter="handleTooltipEnter"
          @mouseleave="handleTooltipLeave"
        >
          <span class="min-w-0">{{ content }}</span>
          <kbd
            v-if="shortcut"
            class="inline-flex shrink-0 items-center justify-center rounded border border-(--bg-card)/25 bg-(--bg-card)/15 px-1 py-0.5 font-mono text-[10px] leading-none text-(--bg-card)"
          >
            {{ shortcut }}
          </kbd>
        </div>
      </transition>
    </Teleport>
  </div>
</template>

<script setup>
import { ref, onUnmounted, watch, useId, useTemplateRef, computed } from 'vue';
import { useAnchoredFloating } from '@/composables/useAnchoredFloating';

const props = defineProps({
  content: {
    type: String,
    required: true,
  },
  delay: {
    type: Number,
    default: 400,
  },
  /** WCAG 1.4.13 Hoverable：允许指针移入气泡内容的宽限延迟（ms），传 0 时立刻关闭 */
  hideDelay: {
    type: Number,
    default: 100,
  },
  position: {
    type: String,
    default: 'top',
    validator: (value) => ['top', 'bottom', 'left', 'right'].includes(value),
  },
  shortcut: {
    type: String,
    default: '',
  },
});

const isVisible = ref(false);
const triggerRef = useTemplateRef('trigger');
const contentRef = useTemplateRef('contentRef');
const tooltipId = useId();

let showTimer = null;
let hideTimer = null;

const placementRef = computed(() => props.position);

const { floatingStyle, update: updatePosition } = useAnchoredFloating({
  referenceRef: triggerRef,
  floatingRef: contentRef,
  isOpen: isVisible,
  placement: placementRef,
  offset: 8,
  viewportPadding: 8,
  maxWidth: 320,
  minMaxHeight: 0,
  estimatedWidth: 180,
  estimatedHeight: 32,
  zIndex: 'var(--z-tooltip, 280)',
});

const clearTimers = () => {
  if (showTimer !== null) {
    clearTimeout(showTimer);
    showTimer = null;
  }
  if (hideTimer !== null) {
    clearTimeout(hideTimer);
    hideTimer = null;
  }
};

const show = () => {
  clearTimers();
  if (!props.content) return;
  if (props.delay <= 0) {
    isVisible.value = true;
    return;
  }
  showTimer = setTimeout(() => {
    showTimer = null;
    isVisible.value = true;
  }, props.delay);
};

const hideImmediate = () => {
  clearTimers();
  isVisible.value = false;
};

const scheduleHide = () => {
  clearTimers();
  if (props.hideDelay <= 0) {
    isVisible.value = false;
    return;
  }
  hideTimer = setTimeout(() => {
    hideTimer = null;
    isVisible.value = false;
  }, props.hideDelay);
};

const handleTriggerEnter = () => show();
const handleTriggerLeave = () => scheduleHide();
const handleTooltipEnter = () => {
  if (hideTimer !== null) {
    clearTimeout(hideTimer);
    hideTimer = null;
  }
};
const handleTooltipLeave = () => scheduleHide();
const handleFocus = () => show();
const handleBlur = () => hideImmediate();

// WCAG 1.4.13 Dismissible：打开期间按 Escape 无需移动鼠标或焦点即可立即关闭 Tooltip
const handleDocumentKeydown = (event) => {
  if (event.key === 'Escape' && isVisible.value) {
    event.preventDefault();
    event.stopPropagation();
    hideImmediate();
  }
};

// 将 aria-describedby 同步至触发容器内首个交互子元素，并在关闭时清除防悬空引用
const syncChildAriaDescribedBy = (visible) => {
  const triggerEl = triggerRef.value;
  if (!triggerEl) return;
  const interactive = triggerEl.querySelector(
    'button, a[href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
  );
  if (!(interactive instanceof HTMLElement)) return;
  if (visible && props.content) {
    const existing = interactive.getAttribute('aria-describedby') || '';
    const tokens = existing.split(/\s+/).filter(Boolean);
    if (!tokens.includes(tooltipId)) {
      tokens.push(tooltipId);
      interactive.setAttribute('aria-describedby', tokens.join(' '));
      interactive.dataset.tooltipDescribed = tooltipId;
    }
  } else if (interactive.dataset.tooltipDescribed === tooltipId) {
    const existing = interactive.getAttribute('aria-describedby') || '';
    const remaining = existing
      .split(/\s+/)
      .filter((t) => t && t !== tooltipId);
    if (remaining.length > 0) {
      interactive.setAttribute('aria-describedby', remaining.join(' '));
    } else {
      interactive.removeAttribute('aria-describedby');
    }
    delete interactive.dataset.tooltipDescribed;
  }
};

watch(isVisible, (visible) => {
  syncChildAriaDescribedBy(visible);
  if (typeof document === 'undefined') return;
  if (visible) {
    document.addEventListener('keydown', handleDocumentKeydown, true);
  } else {
    document.removeEventListener('keydown', handleDocumentKeydown, true);
  }
});

onUnmounted(() => {
  clearTimers();
  syncChildAriaDescribedBy(false);
  if (typeof document !== 'undefined') {
    document.removeEventListener('keydown', handleDocumentKeydown, true);
  }
});

defineExpose({
  isVisible,
  show,
  hide: hideImmediate,
  updatePosition,
});
</script>
