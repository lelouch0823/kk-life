<template>
  <button
    type="button"
    :role="asTab ? 'tab' : undefined"
    :aria-selected="asTab ? (active ? 'true' : 'false') : undefined"
    :aria-pressed="asTab || removable ? undefined : active ? 'true' : 'false'"
    :disabled="disabled"
    class="kk-chip-hit relative inline-flex max-w-full shrink-0 items-center justify-center gap-1.5 border font-medium whitespace-nowrap transition-[color,background-color,border-color,transform] duration-150 focus-visible:ring-2 focus-visible:ring-(--color-focus-ring,var(--color-primary)) focus-visible:ring-offset-1 focus-visible:ring-offset-(--bg-page) focus:outline-none active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-45 motion-reduce:transition-none motion-reduce:transform-none"
    :class="[shapeClass, sizeClass, stateClass]"
    @click="handleClick"
  >
    <slot name="icon-left">
      <span
        v-if="showCheck"
        aria-hidden="true"
        class="inline-flex size-3.5 shrink-0 items-center justify-center"
      >
        <AppIcon
          v-if="active"
          name="check"
          class="size-3.5"
          stroke-width="2.2"
        />
        <span
          v-else
          class="size-1.5 rounded-full bg-(--border-strong) opacity-45"
        />
      </span>
      <span
        v-else-if="dot"
        aria-hidden="true"
        class="size-1.5 rounded-full transition-transform duration-200 motion-reduce:transition-none motion-reduce:transform-none"
        :class="
          active
            ? 'scale-125 bg-(--text-inverse)'
            : 'scale-100 bg-(--sales-gold,var(--color-primary))'
        "
      />
    </slot>

    <span
      class="min-w-0 truncate"
      :class="{ 'font-mono tracking-wider uppercase': uppercase }"
    >
      <slot>{{ label }}</slot>
    </span>

    <span
      v-if="count !== null && count !== undefined"
      class="font-mono text-[11px] tabular-nums"
      :class="active ? 'opacity-85' : 'text-(--text-muted)'"
    >
      {{ count }}
    </span>

    <AppIcon
      v-if="removable"
      name="x-mark"
      class="size-3.5 shrink-0 opacity-80"
      aria-hidden="true"
    />
  </button>
</template>

<script setup>
import { computed } from 'vue';
import AppIcon from '@/components/ui/AppIcon.vue';

const props = defineProps({
  label: {
    type: String,
    default: '',
  },
  active: {
    type: Boolean,
    default: false,
  },
  removable: {
    type: Boolean,
    default: false,
  },
  disabled: {
    type: Boolean,
    default: false,
  },
  showCheck: {
    type: Boolean,
    default: false,
  },
  dot: {
    type: Boolean,
    default: false,
  },
  uppercase: {
    type: Boolean,
    default: false,
  },
  /** 置入 role="tablist" 内时启用，自动输出 role="tab" 与 aria-selected */
  asTab: {
    type: Boolean,
    default: false,
  },
  count: {
    type: [Number, String],
    default: null,
  },
  shape: {
    type: String,
    default: 'pill',
    validator: (v) => ['pill', 'tile'].includes(v),
  },
  size: {
    type: String,
    default: 'sm',
    validator: (v) => ['xs', 'sm', 'md'].includes(v),
  },
});

const emit = defineEmits(['click', 'remove']);

const shapeClass = computed(() => (props.shape === 'tile' ? 'rounded-lg' : 'rounded-full'));

const sizeClass = computed(() => {
  if (props.size === 'xs') return 'h-7 px-2.5 text-xs';
  if (props.size === 'md') return 'h-9 px-3.5 text-sm';
  return 'h-8 px-3 text-xs';
});

const stateClass = computed(() => {
  if (props.active) {
    return 'border-(--color-primary) bg-(--color-primary) text-(--text-inverse)';
  }
  return 'border-(--border-color) bg-(--bg-card) text-(--text-secondary) hover:border-(--border-hover) hover:bg-(--bg-hover) hover:text-(--text-main)';
});

const handleClick = (event) => {
  if (props.disabled) return;
  emit('click', event);
  if (props.removable) {
    emit('remove', event);
  }
};
</script>

<style scoped>
@media (pointer: coarse) {
  .kk-chip-hit::after {
    content: '';
    position: absolute;
    inset: -6px 0;
  }
}
</style>
