<template>
  <div ref="container" class="relative" v-bind="rootAttrs">
    <!-- Optional Field Label（与 AppInput 对齐，消除孤立 <label>） -->
    <label
      v-if="label"
      :for="resolvedTriggerId"
      class="mb-1.5 block text-xs font-medium text-(--text-secondary)"
    >
      {{ label }}
      <span v-if="required" class="text-(--color-danger-text)" aria-hidden="true">*</span>
    </label>

    <!-- Trigger -->
    <button
      :id="resolvedTriggerId"
      ref="trigger"
      type="button"
      role="combobox"
      aria-haspopup="listbox"
      :aria-expanded="isOpen"
      :aria-controls="isOpen ? `${triggerId}-listbox` : undefined"
      :aria-invalid="error ? 'true' : undefined"
      :aria-required="required ? 'true' : undefined"
      :aria-describedby="resolvedDescribedBy"
      :disabled="disabled"
      v-bind="triggerAttrs"
      :aria-activedescendant="
        isOpen && highlightIndex >= 0 ? `${triggerId}-option-${highlightIndex}` : undefined
      "
      class="flex w-full items-center justify-between rounded-lg border bg-(--bg-card) text-left transition-colors duration-150 focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/20 focus:outline-none motion-reduce:transition-none"
      :class="[
        sizeClasses,
        error ? 'border-(--color-danger)' : 'border-(--border-control)',
        !selectedLabel ? 'text-(--text-secondary)' : 'text-(--text-main)',
        disabled ? 'cursor-not-allowed opacity-50' : 'hover:border-(--text-muted)',
      ]"
      @click="toggle"
      @keydown="handleKeydown"
    >
      <span class="truncate">{{ selectedLabel || resolvedPlaceholder }}</span>
      <AppIcon
        name="chevron-down"
        class="ml-2 shrink-0 text-(--text-secondary) transition-transform duration-200 motion-reduce:transition-none"
        :class="[normalizedSize === 'sm' ? 'size-3.5' : 'size-4', { 'rotate-180': isOpen }]"
      />
    </button>

    <p
      v-if="error"
      :id="`${resolvedTriggerId}-error`"
      role="alert"
      class="mt-1 text-xs text-(--color-danger-text)"
    >
      {{ error }}
    </p>
    <p v-else-if="hint" :id="`${resolvedTriggerId}-hint`" class="mt-1 text-xs text-(--text-muted)">
      {{ hint }}
    </p>

    <!-- Dropdown -->
    <Teleport to="body">
      <Transition
        enter-active-class="transition-[transform,opacity] duration-150 ease-out-expo motion-reduce:transition-none"
        enter-from-class="transform scale-[0.97] opacity-0 -translate-y-1 motion-reduce:translate-y-0 motion-reduce:scale-100"
        enter-to-class="transform scale-100 opacity-100 translate-y-0"
        leave-active-class="transition-[transform,opacity] duration-100 motion-reduce:transition-none"
        leave-from-class="transform scale-100 opacity-100"
        leave-to-class="transform scale-[0.98] opacity-0 motion-reduce:scale-100"
      >
        <div
          v-if="isOpen"
          :id="`${triggerId}-listbox`"
          ref="listbox"
          role="listbox"
          :data-select-id="triggerId"
          class="fixed overflow-auto rounded-lg border border-(--border-color) bg-(--bg-card) p-1 shadow-lg focus:outline-none"
          :style="dropdownStyle"
          @keydown.escape.prevent.stop="closeDropdownFromListbox"
        >
          <!-- 选项必须是 listbox 的直接子元素（ARIA 归属），padding 提到 listbox 上 -->
          <div
            v-if="options.length === 0"
            class="px-4 py-3 text-center text-sm text-(--text-secondary)"
          >
            {{ resolvedEmptyText }}
          </div>
          <button
            v-for="(option, index) in options"
            v-else
            :id="`${triggerId}-option-${index}`"
            :key="String(option.value)"
            type="button"
            role="option"
            :disabled="Boolean(option.disabled)"
            :aria-disabled="option.disabled ? 'true' : undefined"
            :aria-selected="modelValue === option.value"
            class="flex w-full items-center justify-between rounded-md px-3 py-2 text-sm transition-colors"
            :class="getOptionClasses(option, index)"
            @click="select(option)"
            @mouseenter="handleOptionMouseEnter(option, index)"
          >
            <span class="block flex-1 truncate text-left">{{ option.label }}</span>
            <AppIcon
              v-if="modelValue === option.value"
              name="check"
              class="ml-2 size-4 shrink-0 text-(--color-primary-text)"
            />
          </button>
        </div>
      </Transition>
    </Teleport>
  </div>
</template>

<script setup>
import { ref, computed, useId, useTemplateRef, watch, useAttrs, onUnmounted } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useAnchoredFloating } from '@/composables/useAnchoredFloating';
import AppIcon from '@/components/ui/AppIcon.vue';

defineOptions({
  inheritAttrs: false,
});

const { t } = useI18n();

// 可访问性属性（aria-*/title）路由到 combobox 触发按钮，其余（含 data-testid/class）留在根包装上
const attrs = useAttrs();
const A11Y_ATTR_KEYS = ['aria-label', 'aria-labelledby', 'aria-describedby', 'title'];
const triggerAttrs = computed(() =>
  Object.fromEntries(
    A11Y_ATTR_KEYS.filter((k) => k !== 'aria-describedby' && attrs[k] !== undefined).map((k) => [
      k,
      attrs[k],
    ])
  )
);
const rootAttrs = computed(() =>
  Object.fromEntries(Object.entries(attrs).filter(([k]) => !A11Y_ATTR_KEYS.includes(k)))
);

const props = defineProps({
  modelValue: {
    type: [String, Number],
    default: '',
  },
  options: {
    type: Array,
    required: true,
  },
  label: {
    type: String,
    default: '',
  },
  error: {
    type: String,
    default: '',
  },
  hint: {
    type: String,
    default: '',
  },
  required: {
    type: Boolean,
    default: false,
  },
  placeholder: {
    type: String,
    default: '',
  },
  emptyText: {
    type: String,
    default: '',
  },
  size: {
    type: String,
    default: 'default', // 历史值；'md' 为规范写法，内部统一归一化
    validator: (v) => ['default', 'sm', 'md', 'lg'].includes(v),
  },
  disabled: {
    type: Boolean,
    default: false,
  },
  // 外部可传入 id 以支持 <label for="..."> 关联；缺省时使用内部生成的 id
  id: {
    type: String,
    default: '',
  },
});

const emit = defineEmits(['update:modelValue', 'change']);

// 尺寸词汇表归一化：'default' 视作 'md'，与 AppInput/AppButton 的 sm|md|lg 对齐
const normalizedSize = computed(() => (props.size === 'default' ? 'md' : props.size));

const sizeClasses = computed(() => {
  const sizes = {
    sm: 'h-8 px-2.5 text-base sm:text-xs',
    md: 'h-10 px-3 text-base sm:text-sm',
    lg: 'h-12 px-4 text-base',
  };
  return sizes[normalizedSize.value] || sizes.md;
});

const resolvedPlaceholder = computed(
  () => props.placeholder || String(t('common.validation.pleaseSelect', { name: '' })).trim()
);
const resolvedEmptyText = computed(() => props.emptyText || t('common.noData', '暂无数据'));

const isOpen = ref(false);
const highlightIndex = ref(-1);
const containerRef = useTemplateRef('container');
const triggerRef = useTemplateRef('trigger');
const listboxRef = useTemplateRef('listbox');
const triggerId = useId();
const resolvedTriggerId = computed(() => props.id || triggerId);
const resolvedDescribedBy = computed(() => {
  const ids = [];
  if (typeof attrs['aria-describedby'] === 'string' && attrs['aria-describedby'].trim()) {
    ids.push(attrs['aria-describedby'].trim());
  }
  if (props.error) {
    ids.push(`${resolvedTriggerId.value}-error`);
  } else if (props.hint) {
    ids.push(`${resolvedTriggerId.value}-hint`);
  }
  return ids.length > 0 ? ids.join(' ') : undefined;
});

const MAX_DROPDOWN_HEIGHT = 240;

const { coords, floatingStyle, update } = useAnchoredFloating({
  referenceRef: containerRef,
  floatingRef: listboxRef,
  isOpen,
  placement: 'bottom-start',
  offset: 4,
  matchReferenceWidth: true,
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

const selectedLabel = computed(() => {
  const option = props.options.find((o) => o.value === props.modelValue);
  return option ? option.label : '';
});

function isOptionDisabled(option) {
  return Boolean(option?.disabled);
}

function findNextEnabledIndex(startIndex, delta) {
  const count = props.options.length;
  if (count === 0) return -1;
  for (let step = 0; step < count; step += 1) {
    const candidate = (startIndex + delta * (step + 1) + count * (step + 2)) % count;
    if (!isOptionDisabled(props.options[candidate])) {
      return candidate;
    }
  }
  return -1;
}

function findFirstEnabledIndex() {
  return props.options.findIndex((o) => !isOptionDisabled(o));
}

function findLastEnabledIndex() {
  for (let i = props.options.length - 1; i >= 0; i -= 1) {
    if (!isOptionDisabled(props.options[i])) return i;
  }
  return -1;
}

function getOptionClasses(option, index) {
  if (isOptionDisabled(option)) {
    return 'cursor-not-allowed text-(--text-muted) opacity-50';
  }
  const isHighlighted = highlightIndex.value === index;
  const isSelected = props.modelValue === option.value;
  if (isHighlighted) {
    return 'bg-(--bg-hover) text-(--text-main)';
  }
  if (isSelected) {
    return 'bg-(--bg-muted) font-medium text-(--text-main) hover:bg-(--bg-hover)';
  }
  return 'text-(--text-main) hover:bg-(--bg-hover)';
}

function handleOptionMouseEnter(option, index) {
  if (isOptionDisabled(option)) return;
  highlightIndex.value = index;
}

const open = () => {
  if (props.disabled) return;
  isOpen.value = true;
  const selectedIndex = props.options.findIndex(
    (o) => o.value === props.modelValue && !isOptionDisabled(o)
  );
  highlightIndex.value = selectedIndex >= 0 ? selectedIndex : findFirstEnabledIndex();
  update();
};

const close = () => {
  if (isOpen.value) {
    isOpen.value = false;
    highlightIndex.value = -1;
  }
};

const toggle = () => {
  if (props.disabled) return;
  if (!isOpen.value) {
    open();
  } else {
    close();
  }
};

const select = (option) => {
  if (!option || isOptionDisabled(option)) return;
  emit('update:modelValue', option.value);
  emit('change', option.value);
  close();
  triggerRef.value?.focus?.();
};

// 字符前缀快速检索（ARIA combobox typeahead）
let typeaheadBuffer = '';
let typeaheadTimer = null;

function handleTypeahead(char) {
  if (typeaheadTimer) clearTimeout(typeaheadTimer);
  typeaheadBuffer += char.toLowerCase();
  typeaheadTimer = setTimeout(() => {
    typeaheadBuffer = '';
  }, 500);

  const count = props.options.length;
  if (count === 0) return;
  const start = highlightIndex.value >= 0 ? highlightIndex.value : 0;
  for (let i = 0; i < count; i += 1) {
    const idx = (start + i) % count;
    const option = props.options[idx];
    if (
      !isOptionDisabled(option) &&
      String(option.label ?? '')
        .toLowerCase()
        .startsWith(typeaheadBuffer)
    ) {
      if (!isOpen.value) {
        isOpen.value = true;
        update();
      }
      highlightIndex.value = idx;
      scrollToHighlighted();
      return;
    }
  }
}

const handleKeydown = (event) => {
  const { key } = event;
  const optionCount = props.options.length;

  if (key === 'Tab') {
    if (isOpen.value) {
      close();
    }
    return;
  }

  if (optionCount === 0) {
    if (key === 'Escape' && isOpen.value) {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
    return;
  }

  switch (key) {
    case 'ArrowDown': {
      event.preventDefault();
      if (!isOpen.value) {
        open();
      } else {
        const next = findNextEnabledIndex(highlightIndex.value, 1);
        if (next >= 0) {
          highlightIndex.value = next;
          scrollToHighlighted();
        }
      }
      break;
    }
    case 'ArrowUp': {
      event.preventDefault();
      if (!isOpen.value) {
        open();
      } else {
        const prev = findNextEnabledIndex(
          highlightIndex.value >= 0 ? highlightIndex.value : 0,
          -1
        );
        if (prev >= 0) {
          highlightIndex.value = prev;
          scrollToHighlighted();
        }
      }
      break;
    }
    case 'Enter': {
      event.preventDefault();
      if (isOpen.value && highlightIndex.value >= 0 && highlightIndex.value < optionCount) {
        select(props.options[highlightIndex.value]);
      } else if (!isOpen.value) {
        open();
      }
      break;
    }
    case ' ': {
      // ARIA combobox 键盘约定：Space 打开下拉（与 Enter 等效），并阻止页面滚动
      event.preventDefault();
      if (!isOpen.value) {
        open();
      } else if (highlightIndex.value >= 0 && highlightIndex.value < optionCount) {
        select(props.options[highlightIndex.value]);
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
        const first = findFirstEnabledIndex();
        if (first >= 0) {
          highlightIndex.value = first;
          scrollToHighlighted();
        }
      }
      break;
    }
    case 'End': {
      if (isOpen.value) {
        event.preventDefault();
        const last = findLastEnabledIndex();
        if (last >= 0) {
          highlightIndex.value = last;
          scrollToHighlighted();
        }
      }
      break;
    }
    default: {
      if (key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
        handleTypeahead(key);
      }
    }
  }
};

const scrollToHighlighted = () => {
  if (highlightIndex.value < 0) return;
  const optionEl = document.getElementById(`${triggerId}-option-${highlightIndex.value}`);
  if (optionEl && typeof optionEl.scrollIntoView === 'function') {
    optionEl.scrollIntoView({ block: 'nearest' });
  }
};

// 焦点在 teleport 的选项按钮上时按 Esc：必须在此吞掉，
// 否则会冒泡到 document 上的 Modal 键盘监听，连带关闭底层弹窗
const closeDropdownFromListbox = () => {
  close();
  // 通过模板 ref 归还焦点到触发器，兼容外部传入自定义 id 的场景
  triggerRef.value?.focus?.();
};

const handleClickOutside = (event) => {
  const target = event.target;
  if (containerRef.value && containerRef.value.contains(target)) return;
  if (listboxRef.value && listboxRef.value.contains(target)) return;
  const dropdownEl = document.querySelector(`[data-select-id="${triggerId}"]`);
  if (dropdownEl && dropdownEl.contains(target)) return;
  close();
};

// 仅在下拉展开态挂载外部点击监听，关闭态零全局事件开销
watch(isOpen, (val) => {
  if (typeof document === 'undefined') return;
  if (val) {
    document.addEventListener('click', handleClickOutside);
  } else {
    document.removeEventListener('click', handleClickOutside);
  }
});

onUnmounted(() => {
  if (typeaheadTimer) clearTimeout(typeaheadTimer);
  if (typeof document !== 'undefined') {
    document.removeEventListener('click', handleClickOutside);
  }
});

defineExpose({
  focus: () => triggerRef.value?.focus?.(),
  el: triggerRef,
});
</script>
