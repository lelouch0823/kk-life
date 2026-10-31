<template>
  <div class="relative">
    <input
      :id="inputId"
      :value="modelValue"
      type="text"
      :placeholder="placeholder"
      class="block w-full rounded-lg border border-(--border-color) bg-(--bg-card) text-(--text-main) placeholder-(--text-muted) transition-all duration-150 focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/15 focus:outline-none"
      :class="[sizeClass, inputClass, { 'pr-8': clearable && modelValue }]"
      @input="handleInput"
      @keydown="handleKeydown"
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
      @click="clear"
    >
      <AppIcon name="x-mark" class="size-4" />
    </button>
  </div>
</template>

<script setup>
import { computed, useId, onUnmounted } from 'vue';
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
  debounce: {
    type: Number,
    default: 300,
  },
  clearable: {
    type: Boolean,
    default: true,
  },
  size: {
    type: String,
    default: 'default',
    validator: (v) => ['default', 'sm'].includes(v),
  },
  inputClass: { type: String, default: '' },
});

const emit = defineEmits(['update:modelValue', 'search', 'clear']);

const sizeClass = computed(() =>
  props.size === 'sm' ? 'h-9 pl-9 text-sm' : 'h-10 pl-9 text-sm'
);

let debounceTimer = null;

// 组件销毁后不再触发挂起的防抖搜索，避免向已离开的页面发请求
onUnmounted(() => {
  if (debounceTimer) clearTimeout(debounceTimer);
});

const handleInput = (e) => {
  const value = e.target.value;
  emit('update:modelValue', value);

  if (props.debounce > 0) {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      emit('search', value);
    }, props.debounce);
  } else {
    emit('search', value);
  }
};

const handleKeydown = (e) => {
  if (e.key === 'Enter') {
    clearTimeout(debounceTimer);
    emit('search', props.modelValue);
  }
};

const clear = () => {
  emit('update:modelValue', '');
  emit('search', '');
  emit('clear');
};

const inputId = useId();
</script>
