<template>
  <div
    role="radiogroup"
    :aria-label="ariaLabel"
    class="kk-segmented relative inline-grid shrink-0 items-center rounded-full border border-(--border-color) bg-(--bg-card) p-[3px]"
    :class="[containerHeightClass, { 'w-full': block }]"
    :style="gridStyle"
  >
    <!-- 弹性滑动高亮胶囊 -->
    <span
      v-if="activeIndex >= 0"
      aria-hidden="true"
      class="kk-segmented-thumb pointer-events-none absolute top-[3px] bottom-[3px] left-[3px] rounded-full bg-(--color-primary) shadow-xs"
      :style="thumbStyle"
    />

    <button
      v-for="(option, index) in options"
      :key="option.value"
      :ref="(el) => setRadioRef(el, index)"
      type="button"
      role="radio"
      :aria-checked="modelValue === option.value ? 'true' : 'false'"
      :aria-label="option.ariaLabel || option.label"
      :title="option.title || option.ariaLabel || option.label"
      :tabindex="getOptionTabIndex(index)"
      :data-testid="option.testId"
      class="kk-segmented-opt relative z-10 inline-flex h-full min-w-0 items-center justify-center gap-1.5 rounded-full font-medium transition-colors duration-200 focus-visible:ring-2 focus-visible:ring-(--color-focus-ring) focus-visible:ring-offset-1 focus-visible:ring-offset-(--bg-card) focus:outline-none"
      :class="[
        optionPaddingClass,
        modelValue === option.value
          ? 'text-(--text-inverse)'
          : 'text-(--text-secondary) hover:text-(--text-main)',
      ]"
      @click="selectOption(option.value)"
      @keydown.right.prevent="moveSelection(index, 1)"
      @keydown.down.prevent="moveSelection(index, 1)"
      @keydown.left.prevent="moveSelection(index, -1)"
      @keydown.up.prevent="moveSelection(index, -1)"
    >
      <AppIcon v-if="option.icon" :name="option.icon" :class="iconClass" />
      <span v-if="option.label && !iconOnly" class="truncate text-xs">
        {{ option.label }}
      </span>
    </button>
  </div>
</template>

<script setup>
import { computed, nextTick } from 'vue';
import AppIcon from '@/components/ui/AppIcon.vue';

const props = defineProps({
  modelValue: { type: [String, Number], required: true },
  options: { type: Array, required: true }, // [{ value, label?, icon?, ariaLabel?, title?, testId? }]
  ariaLabel: { type: String, default: '' },
  size: { type: String, default: 'md' }, // 'sm' | 'md'
  iconOnly: { type: Boolean, default: false },
  block: { type: Boolean, default: false },
});

const emit = defineEmits(['update:modelValue']);

const radioEls = new Map();
const setRadioRef = (el, index) => {
  if (el) {
    radioEls.set(index, el);
  } else {
    radioEls.delete(index);
  }
};

const optionCount = computed(() => Math.max(1, props.options.length));
const activeIndex = computed(() =>
  props.options.findIndex((item) => item.value === props.modelValue)
);

// 无匹配选中项时第 0 项仍保持可 Tab 进入，满足 WAI-ARIA radiogroup Roving Tabindex 约定
const getOptionTabIndex = (index) => {
  if (activeIndex.value >= 0) {
    return index === activeIndex.value ? 0 : -1;
  }
  return index === 0 ? 0 : -1;
};

const gridStyle = computed(() => ({
  gridTemplateColumns: `repeat(${optionCount.value}, minmax(0, 1fr))`,
}));

const thumbStyle = computed(() => ({
  width: `calc((100% - 6px) / ${optionCount.value})`,
  transform: `translateX(${Math.max(0, activeIndex.value) * 100}%)`,
}));

const containerHeightClass = computed(() => (props.size === 'sm' ? 'h-9' : 'h-10'));
const optionPaddingClass = computed(() => {
  if (props.iconOnly) return props.size === 'sm' ? 'w-8 px-0' : 'w-9 px-0';
  return props.size === 'sm' ? 'px-2.5' : 'px-3.5';
});
const iconClass = computed(() => (props.size === 'sm' ? 'size-3.5' : 'size-4'));

const selectOption = (value) => {
  if (value !== props.modelValue) {
    emit('update:modelValue', value);
  }
};

const moveSelection = (currentIndex, delta) => {
  if (props.options.length === 0) return;
  const nextIndex = (currentIndex + delta + props.options.length) % props.options.length;
  selectOption(props.options[nextIndex].value);
  // Roving tabindex：方向键切换后立即将 DOM 焦点同步移至目标选项
  nextTick(() => {
    radioEls.get(nextIndex)?.focus?.();
  });
};
</script>

<style scoped>
.kk-segmented-thumb {
  transition: transform 360ms var(--ease-spring-snappy, cubic-bezier(0.34, 1.48, 0.64, 1));
}

@media (prefers-reduced-motion: reduce) {
  .kk-segmented-thumb {
    transition: none !important;
  }
}
</style>
