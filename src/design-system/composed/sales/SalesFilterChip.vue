<template>
  <button
    type="button"
    :aria-pressed="active"
    :disabled="disabled"
    class="sales-spring-press inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap border focus-visible:ring-2 focus-visible:ring-(--color-primary)/30 focus:outline-none disabled:cursor-not-allowed disabled:opacity-45"
    :class="[
      shapeClass,
      sizeClass,
      active
        ? 'border-(--color-primary) bg-(--color-primary) text-(--text-inverse)'
        : 'border-(--border-color) bg-(--bg-card) text-(--text-secondary) hover:border-(--border-hover) hover:text-(--text-main)',
    ]"
    @click="$emit('click', $event)"
  >
    <AppIcon v-if="showCheck && active" name="check" class="sales-chip-check size-3.5" stroke-width="2.2" />
    <span
      v-else-if="dot"
      class="size-1.5 rounded-full transition-transform duration-200"
      :class="active ? 'scale-125' : 'scale-100'"
      :style="{ backgroundColor: active ? 'var(--text-inverse)' : 'var(--sales-gold)' }"
    />
    <span :class="{ 'sales-editorial-mono tracking-wider uppercase': uppercase }">
      <slot>{{ label }}</slot>
    </span>
    <span
      v-if="count !== null && count !== undefined"
      class="sales-editorial-mono text-[11px]"
      :class="active ? 'opacity-85' : 'text-(--text-muted)'"
    >
      {{ count }}
    </span>
  </button>
</template>

<script setup>
import { computed } from 'vue';
import AppIcon from '@/components/ui/AppIcon.vue';

const props = defineProps({
  label: { type: String, default: '' },
  active: { type: Boolean, default: false },
  disabled: { type: Boolean, default: false },
  showCheck: { type: Boolean, default: false },
  dot: { type: Boolean, default: false },
  uppercase: { type: Boolean, default: false },
  count: { type: [Number, String], default: null },
  shape: { type: String, default: 'pill' }, // 'pill' | 'tile'
  size: { type: String, default: 'md' }, // 'sm' | 'md'
});

defineEmits(['click']);

const shapeClass = computed(() => (props.shape === 'tile' ? 'rounded-lg' : 'rounded-full'));
const sizeClass = computed(() =>
  props.size === 'sm' ? 'min-h-8 px-3 py-1 text-xs font-medium' : 'min-h-10 px-4 py-1.5 text-xs font-medium'
);
</script>
