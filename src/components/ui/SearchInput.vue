<template>
  <div class="relative" v-bind="rootAttrs">
    <input
      :id="inputId"
      ref="inputEl"
      v-bind="inputAttrs"
      :value="modelValue"
      type="search"
      enterkeyhint="search"
      autocomplete="off"
      :placeholder="placeholder"
      :aria-label="ariaLabel || placeholder || t('common.search', '搜索')"
      class="app-search-native-input block w-full rounded-lg border border-(--border-control) bg-(--bg-card) text-(--text-main) placeholder-(--text-muted) transition-colors duration-150 hover:border-(--text-muted) focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-(--color-focus-ring)/25 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
      :class="[sizeClass, inputClass, clearable && modelValue ? 'pr-11' : 'pr-3']"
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
      :title="t('common.clearSearch', '清除搜索')"
      class="absolute top-1/2 right-0.5 flex -translate-y-1/2 items-center justify-center rounded-md p-1 text-(--text-muted) transition-colors hover:text-(--text-main) focus-visible:ring-2 focus-visible:ring-primary/30 focus:outline-none"
      :class="normalizedSize === 'sm' ? 'min-h-8 min-w-8' : 'min-h-10 min-w-10'"
      @mousedown.prevent
      @click="clear"
    >
      <AppIcon name="x-mark" class="size-4" />
    </button>
  </div>
</template>

<script setup>
import { computed, getCurrentInstance, ref, useAttrs, useId, onUnmounted } from 'vue';
import { useI18n } from '@/composables/useI18n';
import AppIcon from '@/components/ui/AppIcon.vue';

defineOptions({
  inheritAttrs: false,
});

const { t } = useI18n();
const instance = getCurrentInstance();

const attrs = useAttrs();
// 布局属性与容器测试定位符（class/style/data-testid）留在根容器，其余表单属性透传给原生 <input>
const ROOT_ATTR_KEYS = new Set(['class', 'style', 'data-testid']);
const rootAttrs = computed(() =>
  Object.fromEntries(Object.entries(attrs).filter(([k]) => ROOT_ATTR_KEYS.has(k)))
);
const inputAttrs = computed(() =>
  Object.fromEntries(Object.entries(attrs).filter(([k]) => !ROOT_ATTR_KEYS.has(k)))
);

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
  /** 开启后允许在中文 IME 拼音输入未上屏阶段实时派发 live-input 与防抖 search，不打断输入法缓冲 */
  liveComposition: {
    type: Boolean,
    default: false,
  },
  size: {
    type: String,
    default: 'default',
    validator: (v) => ['default', 'sm', 'md', 'lg'].includes(v),
  },
  inputClass: { type: [String, Array, Object], default: '' },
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
const normalizedSize = computed(() => (props.size === 'default' ? 'md' : props.size));
const sizeClass = computed(() => {
  const sizes = {
    sm: 'h-8 pl-9 text-base sm:text-xs',
    md: 'h-10 pl-9 text-base sm:text-sm',
    lg: 'h-12 pl-9 text-base',
  };
  return sizes[normalizedSize.value] || sizes.md;
});

function hasListener(propName) {
  const vnodeProps = instance?.vnode?.props;
  return Boolean(vnodeProps && typeof vnodeProps[propName] === 'function');
}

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
  // Safari WebKit 兼容：综合判断 isComposing、keyCode === 229 及 compositionend 50ms 窗口，避免确认汉字时误提交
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
  emit('submit', value);
  // 仅当调用方只监听 @search 而未监听 @submit 时，兼容补发一次 search，避免同时监听二者时重复请求
  if (hasListener('onSearch') && !hasListener('onSubmit')) {
    emit('search', value);
  }
};

const clear = () => {
  clearTimeout(debounceTimer);
  isComposing.value = false;
  emit('update:modelValue', '');
  emit('live-input', '');
  emit('clear');
  // 仅当调用方只监听 @search 而未监听 @clear 时，兼容补发空串 search
  if (hasListener('onSearch') && !hasListener('onClear')) {
    emit('search', '');
  }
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
/* 隐藏浏览器原生 search 框重复自带的蓝色叉号，统一使用本组件清除按钮 */
.app-search-native-input::-webkit-search-cancel-button {
  -webkit-appearance: none;
  appearance: none;
}
</style>
