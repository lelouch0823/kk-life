<template>
  <div
    class="group relative overflow-hidden rounded-2xl border bg-(--bg-card) transition-[border-color,box-shadow,transform,background-color] duration-200 motion-reduce:transition-none motion-reduce:transform-none"
    :data-tone="accentTone"
    :role="clickable ? 'button' : undefined"
    :tabindex="clickable ? 0 : undefined"
    :class="[
      borderClass,
      clickable
        ? 'kk-hover-lift cursor-pointer hover:shadow-lg focus-visible:ring-2 focus-visible:ring-primary/30 focus-visible:shadow-lg focus:outline-none active:scale-[0.99] active:shadow-sm'
        : 'shadow-card',
    ]"
    @click="clickable && $emit('click', $event)"
    @keydown="handleKeydown"
    @keyup="handleKeyup"
  >
    <div
      v-if="$slots.header || indicator"
      class="border-b border-(--border-color) px-4 py-3"
      :class="headerClass"
    >
      <div v-if="indicator" class="flex items-center gap-2">
        <span class="size-2 rounded-full" :class="indicatorClass"></span>
        <slot name="header" />
      </div>
      <slot v-else name="header" />
    </div>

    <!-- Body -->
    <div :class="bodyClass">
      <slot />
    </div>

    <!-- Glow effect (if enabled) -->
    <div
      v-if="glow"
      aria-hidden="true"
      class="pointer-events-none absolute -top-6 -right-6 rounded-full p-12 opacity-20 blur-2xl transition-opacity group-hover:opacity-40"
      :class="blobClass"
    ></div>

    <!-- Footer -->
    <div
      v-if="$slots.footer"
      class="border-t border-(--border-color) bg-(--bg-muted)/30 px-4 py-3"
      :class="footerClass"
    >
      <slot name="footer" />
    </div>
  </div>
</template>

<script setup>
import { computed } from 'vue';
import { getToneClasses, normalizeTone } from '@/design-system/toneContract';

const props = defineProps({
  clickable: { type: Boolean, default: false },
  selected: { type: Boolean, default: false },
  padding: { type: String, default: 'p-4' },
  bodyClass: { type: String, default: '' },
  headerClass: { type: String, default: '' },
  footerClass: { type: String, default: '' },
  activeBorder: { type: Boolean, default: false }, // Highlight border on active/selected
  indicator: { type: String, default: null }, // Color for the title indicator (e.g. 'rose', 'blue')
  glow: { type: Boolean, default: false },
});

const emit = defineEmits(['click']);

// 仅当焦点位于卡片自身时响应 Enter/Space，防止误吞内部按钮或输入框按键
const handleKeydown = (e) => {
  if (!props.clickable || e.target !== e.currentTarget) return;
  if (e.key === 'Enter') {
    e.preventDefault();
    emit('click', e);
  } else if (e.key === ' ') {
    e.preventDefault();
  }
};

const handleKeyup = (e) => {
  if (!props.clickable || e.target !== e.currentTarget) return;
  if (e.key === ' ') {
    e.preventDefault();
    emit('click', e);
  }
};

const accentTone = computed(() => normalizeTone(props.indicator || 'primary'));

const indicatorClass = computed(() => {
  if (!props.indicator) return '';
  return getToneClasses(props.indicator).dot;
});

const bodyClass = computed(() => {
  return props.bodyClass ? [props.padding, props.bodyClass] : props.padding;
});

const blobClass = computed(() => {
  return getToneClasses(accentTone.value).blob;
});

const borderClass = computed(() => {
  if (props.selected || props.activeBorder) {
    return 'border-primary ring-1 ring-primary';
  }
  return 'border-(--border-color) hover:border-(--border-hover)';
});
</script>
