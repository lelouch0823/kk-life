<template>
  <div class="relative">
    <input
      :id="inputId"
      ref="inputEl"
      :value="modelValue"
      type="search"
      enterkeyhint="search"
      autocomplete="off"
      :placeholder="placeholder"
      :aria-label="ariaLabel || placeholder || t('sales.catalog.searchSubmit', '搜索')"
      class="sales-search-native-input block w-full rounded-lg border border-(--border-color) bg-(--bg-card) text-(--text-main) placeholder-(--text-muted) transition-colors duration-150 focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-(--sales-focus-ring,var(--color-primary))/25 focus:outline-none"
      :class="[sizeClass, inputClass, { 'pr-10': clearable && modelValue }]"
      @input="handleInput"
      @compositionstart="handleCompositionStart"
      @compositionupdate="handleCompositionUpdate"
      @compositionend="handleCompositionEnd"
      @keydown="handleKeydown"
      @focus="emit('focus', $event)"
      @blur="emit('blur', $event)"
    />
    <!-- 搜索图标 -->
    <AppIcon
      name="magnifying-glass"
      class="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-(--text-muted)"
    />
    <!-- 清除按钮 -->
    <button
      v-if="clearable && modelValue"
      type="button"
      :aria-label="t('common.clearSearch', '清除搜索')"
      class="absolute top-1/2 right-2 flex -translate-y-1/2 items-center justify-center p-1 text-(--text-muted) transition-colors hover:text-(--text-main)"
      :class="size === 'sm' ? 'min-h-9 min-w-9' : 'min-h-11 min-w-11'"
      @mousedown.prevent
      @click="clear"
    >
      <AppIcon name="x-mark" class="size-4" />
    </button>
  </div>
</template>

<script setup>
import { computed, ref, useId, onUnmounted } from 'vue';
import { useI18n } from '@/composables/useI18n';
import AppIcon from '@/components/ui/AppIcon.vue';

const { t } = useI18n();

const props = defineProps({
  modelValue: {
    type: String,
    default: '',
  },
  placeholder: {
    type: String,
    default: '',
  },
  ariaLabel: {
    type: String,
    default: '',
  },
  debounce: {
    type: Number,
    default: 300,
  },
  clearable: {
    type: Boolean,
    default: true,
  },
  /** 开启后允许在中文 IME 拼音输入未上屏阶段（如 h'h's / m'g）实时派发 live-input 与防抖 search，不打断原输入法缓冲 */
  liveComposition: {
    type: Boolean,
    default: false,
  },
  size: {
    type: String,
    default: 'default',
    validator: (v) => ['default', 'sm'].includes(v),
  },
  inputClass: { type: String, default: '' },
});

const emit = defineEmits([
  'update:modelValue',
  'search',
  'submit',
  'live-input',
  'clear',
  'focus',
  'blur',
]);

const inputEl = ref(null);
const sizeClass = computed(() =>
  props.size === 'sm' ? 'h-9 pl-9 text-base sm:text-sm' : 'h-10 pl-9 text-base sm:text-sm'
);

let debounceTimer = null;
const isComposing = ref(false);
let lastCompositionEndAt = null;

// 组件销毁后不再触发挂起的防抖搜索，避免向已离开的页面发请求
onUnmounted(() => {
  if (debounceTimer) clearTimeout(debounceTimer);
});

const scheduleSearch = (value) => {
  if (props.debounce > 0) {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      emit('search', value);
    }, props.debounce);
  } else {
    emit('search', value);
  }
};

const handleCompositionStart = () => {
  isComposing.value = true;
  if (!props.liveComposition) {
    clearTimeout(debounceTimer);
  }
};

const handleCompositionUpdate = (e) => {
  if (!props.liveComposition) return;
  const value = e?.target?.value ?? '';
  emit('live-input', value);
  scheduleSearch(value);
};

const handleCompositionEnd = (e) => {
  isComposing.value = false;
  lastCompositionEndAt = e?.timeStamp ?? null;
  const value = e.target.value;
  emit('update:modelValue', value);
  emit('live-input', value);
  scheduleSearch(value);
};

const handleInput = (e) => {
  const value = e.target.value;
  emit('update:modelValue', value);
  const composingNow = Boolean(isComposing.value || e.isComposing);
  if (props.liveComposition) {
    emit('live-input', value);
    scheduleSearch(value);
    return;
  }
  if (composingNow) return;
  emit('live-input', value);
  scheduleSearch(value);
};

const handleKeydown = (e) => {
  if (e.key !== 'Enter') return;
  // Safari WebKit 兼容（Modern Web Guidance ime-safe-enter-submit）：
  // 综合判断 isComposing、keyCode === 229 及 compositionend 50ms 窗口，避免确认汉字时误提交
  const withinSafariImeWindow =
    lastCompositionEndAt !== null &&
    typeof e.timeStamp === 'number' &&
    Math.abs(e.timeStamp - lastCompositionEndAt) < 50;
  if (isComposing.value || e.isComposing || e.keyCode === 229 || withinSafariImeWindow) {
    return;
  }
  e.preventDefault();
  clearTimeout(debounceTimer);
  const value = e.target?.value ?? props.modelValue;
  emit('search', value);
  emit('submit', value);
};

const clear = () => {
  clearTimeout(debounceTimer);
  isComposing.value = false;
  emit('update:modelValue', '');
  emit('live-input', '');
  emit('search', '');
  emit('clear');
  inputEl.value?.focus?.();
};

defineExpose({
  focus: () => inputEl.value?.focus?.(),
  blur: () => inputEl.value?.blur?.(),
  select: () => inputEl.value?.select?.(),
  el: inputEl,
});

const inputId = useId();
</script>

<style scoped>
/* 隐藏浏览器原生 search 框重复自带的蓝色叉号，统一使用本组件 44px 清除按钮 */
.sales-search-native-input::-webkit-search-cancel-button {
  -webkit-appearance: none;
  appearance: none;
}
</style>
