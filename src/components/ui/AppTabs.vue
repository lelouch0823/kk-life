<template>
  <div
    ref="listRef"
    role="tablist"
    :aria-label="ariaLabel || undefined"
    :aria-orientation="orientation"
    class="kk-tabs relative flex"
    :class="listClasses"
  >
    <!-- 平滑滑动指示条（仅在 underline 变体且浏览器完成几何测量后激活，严格遵守 motion-reduce） -->
    <span
      v-if="variant === 'underline' && indicator.ready"
      aria-hidden="true"
      data-testid="app-tabs-indicator"
      class="kk-tabs-indicator pointer-events-none absolute rounded-full bg-(--color-primary) transition-[transform,width,height] duration-200 ease-out-expo motion-reduce:transition-none"
      :class="
        orientation === 'vertical'
          ? 'top-0 left-0 w-[3px]'
          : 'bottom-0 left-0 h-0.5'
      "
      :style="indicatorStyle"
    />

    <button
      v-for="(tab, index) in tabs"
      :id="getTabId(tab)"
      :key="tab.value"
      :ref="(el) => setTabRef(el, index)"
      type="button"
      role="tab"
      :aria-selected="isActive(tab.value) ? 'true' : 'false'"
      :aria-controls="tab.controls || undefined"
      :aria-label="tab.ariaLabel || undefined"
      :aria-disabled="tab.disabled ? 'true' : undefined"
      :disabled="Boolean(tab.disabled)"
      :tabindex="getTabIndex(index)"
      :data-testid="tab.testId"
      class="relative inline-flex shrink-0 items-center gap-1.5 font-medium whitespace-nowrap transition-[color,background-color,border-color] duration-150 focus-visible:ring-2 focus-visible:ring-(--color-focus-ring,var(--color-primary)) focus-visible:ring-offset-1 focus-visible:ring-offset-(--bg-card) focus:outline-none disabled:cursor-not-allowed disabled:opacity-45 motion-reduce:transition-none"
      :class="getTabClasses(tab)"
      @click="selectTab(tab)"
      @keydown="handleKeydown($event, index)"
    >
      <slot name="tab" :tab="tab" :active="isActive(tab.value)" :index="index">
        <AppIcon
          v-if="tab.icon"
          :name="tab.icon"
          class="size-4 shrink-0"
          aria-hidden="true"
        />
        <span class="truncate">{{ tab.label }}</span>
        <span
          v-if="tab.count !== undefined && tab.count !== null"
          class="rounded-full px-1.5 py-0.5 font-mono text-[11px] leading-none tabular-nums"
          :class="
            isActive(tab.value)
              ? variant === 'pill'
                ? 'bg-(--text-inverse)/20 text-(--text-inverse)'
                : 'bg-(--color-primary-bg) text-(--color-primary-text)'
              : 'bg-(--bg-muted) text-(--text-muted)'
          "
        >
          {{ tab.count }}
        </span>
        <span
          v-if="tab.dot"
          aria-hidden="true"
          class="inline-flex size-2 shrink-0 rounded-full bg-(--color-primary)"
        />
      </slot>
    </button>
  </div>
</template>

<script setup>
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, useId, watch } from 'vue';
import AppIcon from '@/components/ui/AppIcon.vue';

const props = defineProps({
  modelValue: {
    type: [String, Number],
    required: true,
  },
  /** [{ value, label, icon?, count?, dot?, disabled?, controls?, id?, ariaLabel?, testId? }] */
  tabs: {
    type: Array,
    required: true,
  },
  ariaLabel: {
    type: String,
    default: '',
  },
  orientation: {
    type: String,
    default: 'horizontal',
    validator: (v) => ['horizontal', 'vertical'].includes(v),
  },
  variant: {
    type: String,
    default: 'underline',
    validator: (v) => ['underline', 'pill'].includes(v),
  },
  size: {
    type: String,
    default: 'md',
    validator: (v) => ['sm', 'md'].includes(v),
  },
  stretch: {
    type: Boolean,
    default: false,
  },
  idPrefix: {
    type: String,
    default: '',
  },
});

const emit = defineEmits(['update:modelValue', 'change']);

const generatedPrefix = useId();
const resolvedIdPrefix = computed(() => props.idPrefix || generatedPrefix);

const listRef = ref(null);
const tabRefs = new Map();

const setTabRef = (el, index) => {
  if (el) {
    tabRefs.set(index, el);
  } else {
    tabRefs.delete(index);
  }
};

const isActive = (value) => props.modelValue === value;

const activeIndex = computed(() =>
  props.tabs.findIndex((tab) => !tab.disabled && tab.value === props.modelValue)
);

const firstEnabledIndex = computed(() => props.tabs.findIndex((tab) => !tab.disabled));

// WAI-ARIA Roving Tabindex：激活项为 0，若无激活项则首个可用项为 0
const getTabIndex = (index) => {
  const tab = props.tabs[index];
  if (tab?.disabled) return -1;
  if (activeIndex.value >= 0) {
    return index === activeIndex.value ? 0 : -1;
  }
  return index === firstEnabledIndex.value ? 0 : -1;
};

const getTabId = (tab) => tab.id || `${resolvedIdPrefix.value}-tab-${tab.value}`;

const listClasses = computed(() => {
  if (props.orientation === 'vertical') {
    return props.variant === 'pill'
      ? 'flex-col gap-1'
      : 'flex-col border-r border-(--border-color)';
  }
  if (props.variant === 'pill') {
    return 'flex-row items-center gap-1.5 overflow-x-auto scrollbar-hide';
  }
  return 'flex-row items-center gap-6 overflow-x-auto border-b border-(--border-color) scrollbar-hide';
});

const getTabClasses = (tab) => {
  const active = isActive(tab.value);
  const stretchClass = props.orientation === 'horizontal' && props.stretch ? 'flex-1 justify-center' : '';

  if (props.variant === 'pill') {
    const sizeCls = props.size === 'sm' ? 'h-8 px-3 text-xs' : 'h-9 px-3.5 text-sm';
    const stateCls = active
      ? 'bg-(--color-primary) text-(--text-inverse) shadow-xs'
      : 'bg-transparent text-(--text-secondary) hover:bg-(--bg-hover) hover:text-(--text-main)';
    return ['rounded-full justify-center', sizeCls, stateCls, stretchClass];
  }

  // underline 变体
  if (props.orientation === 'vertical') {
    const sizeCls =
      props.size === 'sm'
        ? 'min-h-10 w-full justify-between px-3 py-2 text-xs'
        : 'min-h-11 w-full justify-between px-3.5 py-2.5 text-sm';
    const fallbackBorder = !indicator.ready
      ? active
        ? 'border-l-2 border-(--color-primary)'
        : 'border-l-2 border-transparent'
      : '';
    const stateCls = active
      ? 'bg-(--bg-page) font-semibold text-(--text-main)'
      : 'text-(--text-secondary) hover:bg-(--bg-hover)/60 hover:text-(--text-main)';
    return ['rounded-none text-left', sizeCls, fallbackBorder, stateCls];
  }

  const sizeCls = props.size === 'sm' ? 'px-1 py-2.5 text-xs' : 'px-1 py-3.5 text-sm';
  // 未完成几何测量（SSR/jsdom）时优雅回退到底部 2px 边框，确保选中态清晰无闪烁
  const fallbackBorder = !indicator.ready
    ? active
      ? 'border-b-2 border-(--color-primary)'
      : 'border-b-2 border-transparent'
    : 'border-b-2 border-transparent';
  const stateCls = active
    ? 'font-semibold text-(--color-primary-text)'
    : 'text-(--text-secondary) hover:text-(--text-main)';
  return ['rounded-none justify-center', sizeCls, fallbackBorder, stateCls, stretchClass];
};

const selectTab = (tab) => {
  if (!tab || tab.disabled) return;
  if (tab.value !== props.modelValue) {
    emit('update:modelValue', tab.value);
    emit('change', tab.value);
  }
};

const findNextEnabledIndex = (startIndex, delta) => {
  const count = props.tabs.length;
  if (count === 0) return -1;
  for (let step = 1; step <= count; step += 1) {
    const idx = (startIndex + delta * step + count * step) % count;
    if (!props.tabs[idx]?.disabled) return idx;
  }
  return -1;
};

const findEdgeEnabledIndex = (fromEnd) => {
  const count = props.tabs.length;
  if (count === 0) return -1;
  if (fromEnd) {
    for (let idx = count - 1; idx >= 0; idx -= 1) {
      if (!props.tabs[idx]?.disabled) return idx;
    }
  } else {
    for (let idx = 0; idx < count; idx += 1) {
      if (!props.tabs[idx]?.disabled) return idx;
    }
  }
  return -1;
};

const activateAndFocus = (nextIndex) => {
  if (nextIndex < 0 || !props.tabs[nextIndex]) return;
  selectTab(props.tabs[nextIndex]);
  nextTick(() => {
    tabRefs.get(nextIndex)?.focus?.();
  });
};

const handleKeydown = (event, index) => {
  const key = event.key;
  const isVertical = props.orientation === 'vertical';
  let targetIndex = -1;

  if (key === 'Home') {
    targetIndex = findEdgeEnabledIndex(false);
  } else if (key === 'End') {
    targetIndex = findEdgeEnabledIndex(true);
  } else if ((!isVertical && key === 'ArrowRight') || (isVertical && key === 'ArrowDown')) {
    targetIndex = findNextEnabledIndex(index, 1);
  } else if ((!isVertical && key === 'ArrowLeft') || (isVertical && key === 'ArrowUp')) {
    targetIndex = findNextEnabledIndex(index, -1);
  }

  if (targetIndex >= 0) {
    event.preventDefault();
    activateAndFocus(targetIndex);
  }
};

// 平滑指示条位置测量（ResizeObserver + activeIndex 变更同步）
const indicator = reactive({
  ready: false,
  offset: 0,
  size: 0,
});

const measureIndicator = () => {
  if (props.variant !== 'underline') {
    indicator.ready = false;
    return;
  }
  const idx = activeIndex.value;
  const activeEl = idx >= 0 ? tabRefs.get(idx) : null;
  if (!activeEl) {
    indicator.ready = false;
    return;
  }
  if (props.orientation === 'vertical') {
    const height = activeEl.offsetHeight;
    if (!height) {
      indicator.ready = false;
      return;
    }
    indicator.offset = activeEl.offsetTop + 8;
    indicator.size = Math.max(12, height - 16);
    indicator.ready = true;
    return;
  }
  const width = activeEl.offsetWidth;
  if (!width) {
    indicator.ready = false;
    return;
  }
  indicator.offset = activeEl.offsetLeft;
  indicator.size = width;
  indicator.ready = true;
};

const indicatorStyle = computed(() => {
  if (props.orientation === 'vertical') {
    return {
      height: `${indicator.size}px`,
      transform: `translateY(${indicator.offset}px)`,
    };
  }
  return {
    width: `${indicator.size}px`,
    transform: `translateX(${indicator.offset}px)`,
  };
});

let resizeObserver = null;

onMounted(() => {
  nextTick(measureIndicator);
  if (typeof ResizeObserver !== 'undefined' && listRef.value) {
    resizeObserver = new ResizeObserver(() => {
      measureIndicator();
    });
    resizeObserver.observe(listRef.value);
  }
});

onUnmounted(() => {
  resizeObserver?.disconnect();
  resizeObserver = null;
});

watch(
  [() => props.modelValue, () => props.tabs, () => props.orientation, () => props.variant],
  () => {
    nextTick(measureIndicator);
  },
  { deep: true }
);
</script>
