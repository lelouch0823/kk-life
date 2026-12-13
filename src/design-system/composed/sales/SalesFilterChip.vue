<template>
  <button
    type="button"
    :role="asTab ? 'tab' : undefined"
    :aria-selected="asTab ? (active ? 'true' : 'false') : undefined"
    :aria-pressed="asTab ? undefined : active ? 'true' : 'false'"
    :disabled="disabled"
    class="sales-spring-press relative inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap border focus-visible:ring-2 focus-visible:ring-(--sales-focus-ring) focus-visible:ring-offset-1 focus-visible:ring-offset-(--bg-page) focus:outline-none disabled:cursor-not-allowed disabled:opacity-45"
    :class="[
      shapeClass,
      sizeClass,
      active
        ? 'border-(--color-primary) bg-(--color-primary) text-(--text-inverse)'
        : 'border-(--border-color) bg-(--bg-card) text-(--text-secondary) hover:border-(--border-hover) hover:text-(--text-main)',
    ]"
    @click="$emit('click', $event)"
  >
    <span
      v-if="showCheck"
      aria-hidden="true"
      class="inline-flex size-3.5 shrink-0 items-center justify-center"
    >
      <AppIcon
        v-if="active"
        name="check"
        class="sales-chip-check size-3.5"
        stroke-width="2.2"
      />
      <span
        v-else
        class="size-1.5 rounded-full opacity-45"
        style="background-color: var(--border-strong)"
      />
    </span>
    <span
      v-else-if="dot"
      aria-hidden="true"
      class="size-1.5 rounded-full motion-safe:transition-transform duration-200"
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
  /** 置入 role="tablist" 内时启用，自动输出 role="tab" 与 aria-selected */
  asTab: { type: Boolean, default: false },
  count: { type: [Number, String], default: null },
  shape: { type: String, default: 'pill' }, // 'pill' | 'tile'
  size: { type: String, default: 'md' }, // 'sm' | 'md'
});

defineEmits(['click']);

const shapeClass = computed(() => (props.shape === 'tile' ? 'rounded-lg' : 'rounded-full'));
const sizeClass = computed(() =>
  props.size === 'sm'
    ? "min-h-9 px-3.5 py-1.5 text-xs font-medium after:absolute after:-inset-y-1 after:inset-x-0 after:content-['']"
    : 'min-h-11 px-4 py-2 text-xs font-medium'
);
</script>
