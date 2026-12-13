<template>
  <div ref="container" class="relative" v-bind="rootAttrs">
    <!-- 输入框 -->
    <div class="relative">
      <input
        :id="inputId"
        ref="inputEl"
        v-model="inputValue"
        v-bind="inputAttrs"
        :placeholder="placeholder"
        :disabled="disabled"
        class="block h-10 w-full rounded-lg border border-(--border-control) bg-(--bg-card) px-3 text-base text-(--text-main) placeholder-(--text-muted) transition-colors duration-150 focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/20 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50 sm:text-sm"
        :class="[inputClass, { 'pr-9': loading }]"
        role="combobox"
        aria-autocomplete="list"
        aria-haspopup="listbox"
        :aria-expanded="isDropdownVisible"
        :aria-controls="isDropdownVisible ? `${inputId}-listbox` : undefined"
        :aria-activedescendant="
          isDropdownVisible && highlightedIndex >= 0
            ? `${inputId}-opt-${highlightedIndex}`
            : undefined
        "
        @focus="handleFocus"
        @blur="handleBlur"
        @input="handleInput"
        @compositionstart="handleCompositionStart"
        @compositionend="handleCompositionEnd"
        @keydown="handleKeydown"
      />
      <!-- 加载指示器 -->
      <div v-if="loading" class="pointer-events-none absolute inset-y-0 right-3 flex items-center">
        <AppIcon name="spinner" class="size-4 animate-spin text-(--text-muted)" />
      </div>
    </div>

    <!-- 下拉建议列表（Teleport 到 body，避免被 Modal 的 overflow 裁剪） -->
    <Teleport to="body">
      <Transition
        enter-active-class="transition duration-150 ease-out-expo"
        enter-from-class="transform scale-[0.97] opacity-0 -translate-y-1"
        enter-to-class="transform scale-100 opacity-100 translate-y-0"
        leave-active-class="transition duration-100"
        leave-from-class="transform scale-100 opacity-100"
        leave-to-class="transform scale-[0.98] opacity-0"
      >
        <div
          v-if="isDropdownVisible"
          :id="`${inputId}-listbox`"
          ref="listboxEl"
          role="listbox"
          class="fixed overflow-hidden rounded-lg border border-(--border-color) bg-(--bg-card) shadow-lg"
          :style="dropdownStyle"
          @mousedown.prevent
        >
          <div class="overflow-y-auto py-1" :style="{ maxHeight: listMaxHeight }">
            <div
              v-if="label"
              class="bg-(--bg-muted) px-3 py-1.5 text-xs font-medium text-(--text-secondary)"
            >
              {{ label }}
            </div>
            <button
              v-for="(suggestion, index) in displaySuggestions"
              :id="`${inputId}-opt-${index}`"
              :key="suggestion.value"
              type="button"
              role="option"
              :aria-selected="isSuggestionSelected(suggestion)"
              class="w-full px-3 py-2 text-left text-sm text-(--text-main) transition-colors"
              :class="getOptionClasses(suggestion, index)"
              @mousedown.prevent="selectSuggestion(suggestion)"
              @mouseenter="highlightedIndex = index"
            >
              <span v-html="highlightMatch(suggestion.label)" />
            </button>
          </div>
        </div>
      </Transition>
    </Teleport>
  </div>
</template>

<script setup>
import { ref, computed, watch, useAttrs, useId, useTemplateRef, onUnmounted } from 'vue';
import { escapeHtml } from '@/utils/html';
import { useAnchoredFloating } from '@/composables/useAnchoredFloating';
import AppIcon from '@/components/ui/AppIcon.vue';

defineOptions({
  inheritAttrs: false,
});

const attrs = useAttrs();
const rootAttrs = computed(() => {
  const result = {};
  if (attrs.class !== undefined) result.class = attrs.class;
  if (attrs.style !== undefined) result.style = attrs.style;
  return result;
});
const inputAttrs = computed(() =>
  Object.fromEntries(Object.entries(attrs).filter(([k]) => k !== 'class' && k !== 'style'))
);

/**
 * @typedef {Object} SuggestionItem
 * @property {string} value - 唯一标识
 * @property {string} label - 显示文本
 */

const props = defineProps({
  /** v-model 绑定值 */
  modelValue: { type: String, default: '' },
  /**
   * 建议列表
   * 支持字符串数组（向后兼容）或 { value, label } 对象数组
   */
  suggestions: { type: Array, default: () => [] },
  placeholder: { type: String, default: '' },
  inputClass: { type: String, default: '' },
  label: { type: String, default: '' },
  /** 是否在本地过滤建议（false 时显示全部，适用于远程搜索场景） */
  filterMode: { type: Boolean, default: true },
  /** 是否正在加载远程数据 */
  loading: { type: Boolean, default: false },
  /** 是否禁用 */
  disabled: { type: Boolean, default: false },
  /** 触发显示下拉的最小字符数（仅远程模式有意义） */
  minChars: { type: Number, default: 0 },
});

const emit = defineEmits(['update:modelValue', 'select', 'search']);

const containerRef = useTemplateRef('container');
const inputEl = useTemplateRef('inputEl');
const listboxEl = useTemplateRef('listboxEl');
const inputValue = ref(props.modelValue);
const showDropdown = ref(false);
const highlightedIndex = ref(-1);
const isComposing = ref(false);
let lastCompositionEndAt = null;
const inputId = useId();

// 统一建议格式：将字符串或对象都转为 { value, label }
const normalizedSuggestions = computed(() => {
  return props.suggestions.map((item) => {
    if (typeof item === 'string') {
      return { value: item, label: item };
    }
    return item;
  });
});

// 过滤后的建议列表
const filteredSuggestions = computed(() => {
  if (!props.filterMode || !inputValue.value) {
    return normalizedSuggestions.value;
  }
  const query = inputValue.value.toLowerCase();
  return normalizedSuggestions.value.filter((s) => s.label.toLowerCase().includes(query));
});

// 用于展示的建议列表（远程模式下当输入不足 minChars 时不显示）
const displaySuggestions = computed(() => {
  if (!props.filterMode && inputValue.value.trim().length < props.minChars) {
    return [];
  }
  return filteredSuggestions.value;
});

const isDropdownVisible = computed(
  () => showDropdown.value && displaySuggestions.value.length > 0
);

const MAX_LIST_HEIGHT = 220;

const { coords, floatingStyle, update } = useAnchoredFloating({
  referenceRef: containerRef,
  floatingRef: listboxEl,
  isOpen: isDropdownVisible,
  placement: 'bottom-start',
  offset: 4,
  matchReferenceWidth: true,
  estimatedHeight: MAX_LIST_HEIGHT,
  zIndex: 'var(--z-popover, 200)',
});

const listMaxHeight = computed(() => {
  const available = coords.value.maxHeight;
  const px = available ? Math.min(MAX_LIST_HEIGHT, available) : MAX_LIST_HEIGHT;
  return `${px}px`;
});

const dropdownStyle = computed(() => ({
  ...floatingStyle.value,
  maxHeight: undefined,
}));

function isSuggestionSelected(suggestion) {
  return suggestion.value === props.modelValue || suggestion.label === props.modelValue;
}

function getOptionClasses(suggestion, index) {
  if (index === highlightedIndex.value) {
    return 'bg-(--bg-hover)';
  }
  if (isSuggestionSelected(suggestion)) {
    return 'bg-(--bg-muted) hover:bg-(--bg-hover)';
  }
  return 'hover:bg-(--bg-hover)';
}

// 高亮匹配文本：先对原始文本按匹配分段，再对每段单独 escapeHtml，
// 防止搜索 "a"/"amp" 时切碎已转义的 &amp; / &lt; 等 HTML 实体
function highlightMatch(text) {
  const raw = String(text ?? '');
  if (!inputValue.value || !props.filterMode) return escapeHtml(raw);
  const query = inputValue.value.trim();
  if (!query) return escapeHtml(raw);
  const escapedPattern = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(escapedPattern, 'gi');
  let result = '';
  let lastIndex = 0;
  for (const match of raw.matchAll(regex)) {
    const start = match.index ?? 0;
    if (start > lastIndex) {
      result += escapeHtml(raw.slice(lastIndex, start));
    }
    result += `<mark class="bg-primary/20 text-(--text-main) rounded-sm px-0.5">${escapeHtml(match[0])}</mark>`;
    lastIndex = start + match[0].length;
  }
  if (lastIndex < raw.length) {
    result += escapeHtml(raw.slice(lastIndex));
  }
  return result;
}

// 同步外部值
watch(
  () => props.modelValue,
  (val) => {
    inputValue.value = val;
  }
);

watch(isDropdownVisible, (visible) => {
  if (!visible) {
    highlightedIndex.value = -1;
  }
});

// 处理聚焦
const handleFocus = () => {
  if (blurTimer) {
    clearTimeout(blurTimer);
    blurTimer = null;
  }
  showDropdown.value = true;
  highlightedIndex.value = -1;
  update();
};

// 处理失焦
// 延迟关闭，让 mousedown 事件先触发；组件卸载时清理，避免已销毁表单仍触发回调
let blurTimer = null;
const handleBlur = () => {
  if (blurTimer) clearTimeout(blurTimer);
  blurTimer = setTimeout(() => {
    showDropdown.value = false;
    highlightedIndex.value = -1;
  }, 150);
};

onUnmounted(() => {
  if (blurTimer) clearTimeout(blurTimer);
});

const handleCompositionStart = () => {
  isComposing.value = true;
};

const handleCompositionEnd = (e) => {
  isComposing.value = false;
  lastCompositionEndAt = e?.timeStamp ?? null;
};

// 处理输入
const handleInput = () => {
  emit('update:modelValue', inputValue.value);
  emit('search', inputValue.value);
  highlightedIndex.value = -1;
  showDropdown.value = true;
  update();
};

const scrollToHighlighted = () => {
  if (highlightedIndex.value < 0) return;
  const optionEl = document.getElementById(`${inputId}-opt-${highlightedIndex.value}`);
  if (optionEl && typeof optionEl.scrollIntoView === 'function') {
    optionEl.scrollIntoView({ block: 'nearest' });
  }
};

// 处理键盘导航
const handleKeydown = (e) => {
  if (!isDropdownVisible.value) {
    if (e.key === 'Escape' && showDropdown.value) {
      // 仅当下拉确实打开时消费按键；阻止冒泡避免连带关闭底层 Modal
      e.preventDefault();
      e.stopPropagation();
      showDropdown.value = false;
      highlightedIndex.value = -1;
    }
    return;
  }

  switch (e.key) {
    case 'ArrowDown':
      e.preventDefault();
      highlightedIndex.value =
        highlightedIndex.value < displaySuggestions.value.length - 1
          ? highlightedIndex.value + 1
          : 0;
      scrollToHighlighted();
      break;
    case 'ArrowUp':
      e.preventDefault();
      highlightedIndex.value =
        highlightedIndex.value > 0
          ? highlightedIndex.value - 1
          : displaySuggestions.value.length - 1;
      scrollToHighlighted();
      break;
    case 'Home':
      e.preventDefault();
      highlightedIndex.value = 0;
      scrollToHighlighted();
      break;
    case 'End':
      e.preventDefault();
      highlightedIndex.value = displaySuggestions.value.length - 1;
      scrollToHighlighted();
      break;
    case 'Enter': {
      const withinSafariImeWindow =
        lastCompositionEndAt !== null &&
        typeof e.timeStamp === 'number' &&
        Math.abs(e.timeStamp - lastCompositionEndAt) < 50;
      if (isComposing.value || e.isComposing || e.keyCode === 229 || withinSafariImeWindow) {
        return;
      }
      if (highlightedIndex.value >= 0) {
        e.preventDefault();
        selectSuggestion(displaySuggestions.value[highlightedIndex.value]);
      }
      break;
    }
    case 'Escape':
      e.preventDefault();
      e.stopPropagation();
      showDropdown.value = false;
      highlightedIndex.value = -1;
      break;
    case 'Tab':
      showDropdown.value = false;
      highlightedIndex.value = -1;
      break;
  }
};

// 选择建议
const selectSuggestion = (suggestion) => {
  inputValue.value = suggestion.label;
  emit('update:modelValue', suggestion.label);
  emit('select', suggestion);
  showDropdown.value = false;
  highlightedIndex.value = -1;
};

// 暴露方法供外部调用
defineExpose({
  focus: () => inputEl.value?.focus(),
  blur: () => inputEl.value?.blur(),
  el: inputEl,
});
</script>
