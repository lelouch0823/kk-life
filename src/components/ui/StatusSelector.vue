<template>
  <div ref="container" class="relative">
    <label
      v-if="label"
      :for="resolvedTriggerId"
      class="mb-1.5 block text-xs font-medium text-(--text-secondary)"
    >
      {{ label }}
    </label>
    <!-- Trigger -->
    <button
      :id="resolvedTriggerId"
      ref="trigger"
      type="button"
      role="combobox"
      aria-haspopup="listbox"
      :aria-expanded="isOpen"
      :aria-controls="isOpen ? listboxId : undefined"
      :aria-label="ariaLabel || undefined"
      :aria-activedescendant="
        isOpen && highlightedIndex >= 0 ? `${listboxId}-option-${highlightedIndex}` : undefined
      "
      :disabled="disabled"
      class="flex items-center gap-2 rounded-full border border-(--border-control) bg-(--bg-card) px-3 py-1.5 text-sm font-medium text-(--text-main) transition-colors focus-visible:ring-2 focus-visible:ring-primary/25 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
      :class="disabled ? '' : 'hover:bg-(--bg-hover)'"
      @click="toggle"
      @keydown="handleKeydown"
    >
      <span class="size-2 shrink-0 rounded-full" :class="getStatusColorClass(modelValue)"></span>
      <span>{{ resolveLabel(modelValue) }}</span>
      <AppIcon
        name="chevron-down"
        class="size-4 text-(--text-secondary) transition-transform duration-200"
        :class="{ 'rotate-180': isOpen }"
      />
    </button>

    <!-- Dropdown（Teleport 到 body，避免被 Modal 的 overflow 裁剪） -->
    <Teleport to="body">
      <div
        v-if="isOpen"
        :id="listboxId"
        ref="listbox"
        role="listbox"
        class="fixed overflow-auto rounded-lg border border-(--border-color) bg-(--bg-card) p-1 shadow-lg ring-1 ring-(--border-color)/40 focus:outline-none"
        :style="dropdownStyle"
        @keydown.escape.prevent.stop="closeFromListbox"
      >
        <button
          v-for="(status, index) in options"
          :id="`${listboxId}-option-${index}`"
          :key="status"
          type="button"
          role="option"
          :aria-selected="modelValue === status"
          class="flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm text-(--text-main) transition-colors"
          :class="getOptionClasses(status, index)"
          @click="select(status)"
          @mouseenter="highlightedIndex = index"
        >
          <span class="size-2 shrink-0 rounded-full" :class="getStatusColorClass(status)"></span>
          <span class="flex-1 text-left">{{ resolveLabel(status) }}</span>
          <AppIcon
            v-if="modelValue === status"
            name="check"
            class="size-4 shrink-0 text-(--color-primary-text)"
          />
        </button>
      </div>
    </Teleport>
  </div>
</template>

<script setup>
import { ref, computed, watch, onUnmounted, useId, useTemplateRef } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useAnchoredFloating } from '@/composables/useAnchoredFloating';
import AppIcon from '@/components/ui/AppIcon.vue';
import { getStatusDotClass } from '@/design-system/toneContract';
import { formatOrderStatusLabel } from '@/utils/display-labels';

const props = defineProps({
  modelValue: {
    type: String,
    required: true,
  },
  options: {
    type: Array,
    required: true,
  },
  /** 可选自定义文案格式化函数，缺省沿用订单状态文案以向后兼容 */
  formatLabel: {
    type: Function,
    default: null,
  },
  disabled: {
    type: Boolean,
    default: false,
  },
  label: {
    type: String,
    default: '',
  },
  id: {
    type: String,
    default: '',
  },
  ariaLabel: {
    type: String,
    default: '',
  },
});

const emit = defineEmits(['update:modelValue']);

const { t } = useI18n();
const isOpen = ref(false);
const highlightedIndex = ref(-1);
const containerRef = useTemplateRef('container');
const triggerRef = useTemplateRef('trigger');
const listboxRef = useTemplateRef('listbox');
const listboxId = useId();
const triggerUid = useId();
const resolvedTriggerId = computed(() => props.id || `status-selector-${triggerUid}`);

const DROPDOWN_WIDTH = 192; // w-48
const MAX_DROPDOWN_HEIGHT = 240;

const { coords, floatingStyle, update } = useAnchoredFloating({
  referenceRef: containerRef,
  floatingRef: listboxRef,
  isOpen,
  placement: 'bottom-end',
  offset: 4,
  fixedWidth: DROPDOWN_WIDTH,
  estimatedHeight: MAX_DROPDOWN_HEIGHT,
  zIndex: 'var(--z-popover, 200)',
});

const dropdownStyle = computed(() => {
  const available = coords.value.maxHeight;
  const maxHeight = available ? Math.min(MAX_DROPDOWN_HEIGHT, available) : MAX_DROPDOWN_HEIGHT;
  return {
    ...floatingStyle.value,
    maxHeight: `${maxHeight}px`,
  };
});

const resolveLabel = (status) => {
  if (typeof props.formatLabel === 'function') {
    return props.formatLabel(status);
  }
  return formatOrderStatusLabel(t, status);
};

const getOptionClasses = (status, index) => {
  if (highlightedIndex.value === index) {
    return 'bg-(--bg-hover)';
  }
  if (props.modelValue === status) {
    return 'bg-(--bg-muted) font-medium hover:bg-(--bg-hover)';
  }
  return 'hover:bg-(--bg-hover)';
};

const open = () => {
  if (props.disabled) return;
  isOpen.value = true;
  const currentIndex = props.options.indexOf(props.modelValue);
  highlightedIndex.value = currentIndex >= 0 ? currentIndex : 0;
  update();
};

const close = () => {
  if (isOpen.value) {
    isOpen.value = false;
    highlightedIndex.value = -1;
  }
};

const closeFromListbox = () => {
  close();
  triggerRef.value?.focus?.();
};

const toggle = () => {
  if (props.disabled) return;
  if (!isOpen.value) {
    open();
  } else {
    close();
  }
};

const select = (status) => {
  emit('update:modelValue', status);
  close();
  triggerRef.value?.focus?.();
};

const handleKeydown = (event) => {
  if (props.disabled) return;
  const optionCount = props.options.length;

  if (event.key === 'Tab') {
    if (isOpen.value) close();
    return;
  }

  if (optionCount === 0) return;

  switch (event.key) {
    case 'ArrowDown': {
      event.preventDefault();
      if (!isOpen.value) {
        open();
      } else {
        highlightedIndex.value = (highlightedIndex.value + 1) % optionCount;
        scrollToHighlighted();
      }
      break;
    }
    case 'ArrowUp': {
      event.preventDefault();
      if (!isOpen.value) {
        open();
      } else {
        highlightedIndex.value = (highlightedIndex.value - 1 + optionCount) % optionCount;
        scrollToHighlighted();
      }
      break;
    }
    case 'Enter':
    case ' ': {
      event.preventDefault();
      if (isOpen.value && highlightedIndex.value >= 0 && highlightedIndex.value < optionCount) {
        select(props.options[highlightedIndex.value]);
      } else if (!isOpen.value) {
        open();
      }
      break;
    }
    case 'Escape': {
      if (isOpen.value) {
        event.preventDefault();
        // 阻止冒泡到 document 上的 Modal 键盘监听，避免收起下拉时连带关闭底层弹窗
        event.stopPropagation();
        close();
      }
      break;
    }
    case 'Home': {
      if (isOpen.value) {
        event.preventDefault();
        highlightedIndex.value = 0;
        scrollToHighlighted();
      }
      break;
    }
    case 'End': {
      if (isOpen.value) {
        event.preventDefault();
        highlightedIndex.value = optionCount - 1;
        scrollToHighlighted();
      }
      break;
    }
  }
};

const scrollToHighlighted = () => {
  if (highlightedIndex.value < 0) return;
  const optionEl = document.getElementById(`${listboxId}-option-${highlightedIndex.value}`);
  if (optionEl && typeof optionEl.scrollIntoView === 'function') {
    optionEl.scrollIntoView({ block: 'nearest' });
  }
};

// 获取状态颜色类（仅圆点颜色）
const getStatusColorClass = (status) => {
  return getStatusDotClass(status);
};

// 点击外部关闭（Teleport 后需放行落在下拉容器内的点击；仅打开态挂载监听）
const handleClickOutside = (event) => {
  const target = event.target;
  if (containerRef.value && containerRef.value.contains(target)) return;
  if (listboxRef.value && listboxRef.value.contains(target)) return;
  const dropdownEl = document.getElementById(listboxId);
  if (dropdownEl && dropdownEl.contains(target)) return;
  close();
};

watch(isOpen, (val) => {
  if (typeof document === 'undefined') return;
  if (val) {
    document.addEventListener('click', handleClickOutside);
  } else {
    document.removeEventListener('click', handleClickOutside);
  }
});

onUnmounted(() => {
  if (typeof document !== 'undefined') {
    document.removeEventListener('click', handleClickOutside);
  }
});
</script>
