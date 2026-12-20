<template>
  <span
    class="inline-flex shrink-0 items-center gap-1.5 rounded-full border whitespace-nowrap transition-colors duration-200"
    :data-tone="resolvedTone"
    :class="[sizeClasses, computedClasses]"
  >
    <span v-if="dot" class="size-1.5 shrink-0 rounded-full bg-current opacity-75"></span>
    <slot>{{ label }}</slot>
  </span>
</template>

<script setup>
import { computed } from 'vue';
import { getToneClasses, normalizeTone } from '@/design-system/toneContract';

const props = defineProps({
  variant: { type: String, default: 'neutral' },
  label: { type: String, default: '' },
  dot: { type: Boolean, default: false },
  outline: { type: Boolean, default: false },
  size: {
    type: String,
    default: 'md',
    validator: (v) => ['xs', 'sm', 'md'].includes(v),
  },
});

const resolvedTone = computed(() => normalizeTone(props.variant || 'neutral'));

const sizeClasses = computed(() => {
  if (props.size === 'xs') return 'px-2 py-0.5 text-xs font-medium';
  if (props.size === 'sm') return 'px-2.5 py-0.5 text-xs font-medium';
  return 'px-3 py-1 text-xs font-semibold';
});

const computedClasses = computed(() => {
  const tones = getToneClasses(resolvedTone.value);
  return props.outline ? tones.badgeOutline : tones.badge;
});
</script>
