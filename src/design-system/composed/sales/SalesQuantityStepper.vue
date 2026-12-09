<template>
  <div
    class="inline-flex items-center overflow-hidden rounded-lg border border-(--border-color) bg-(--bg-card)"
    role="group"
    :aria-label="ariaLabel"
  >
    <button
      type="button"
      :disabled="disabled || modelValue <= min"
      :aria-label="decreaseLabel"
      class="sales-spring-press flex size-11 items-center justify-center text-(--text-main) hover:bg-(--bg-muted) disabled:cursor-not-allowed disabled:opacity-35"
      @click="update(modelValue - 1)"
    >
      <AppIcon name="minus" class="size-4" />
    </button>
    <span
      :key="modelValue"
      class="sales-editorial-mono sales-num-pop min-w-11 px-2 text-center text-sm font-medium text-(--text-main)"
      aria-live="polite"
    >
      {{ modelValue }}
    </span>
    <button
      type="button"
      :disabled="disabled || (max !== null && modelValue >= max)"
      :aria-label="increaseLabel"
      class="sales-spring-press flex size-11 items-center justify-center text-(--text-main) hover:bg-(--bg-muted) disabled:cursor-not-allowed disabled:opacity-35"
      @click="update(modelValue + 1)"
    >
      <AppIcon name="plus" class="size-4" />
    </button>
  </div>
</template>

<script setup>
import AppIcon from '@/components/ui/AppIcon.vue';

const props = defineProps({
  modelValue: { type: Number, default: 1 },
  min: { type: Number, default: 1 },
  max: { type: Number, default: null },
  disabled: { type: Boolean, default: false },
  ariaLabel: { type: String, default: 'Quantity' },
  decreaseLabel: { type: String, default: 'Decrease' },
  increaseLabel: { type: String, default: 'Increase' },
});

const emit = defineEmits(['update:modelValue']);

const update = (next) => {
  const clampedMin = Math.max(props.min, next);
  const clamped = props.max !== null ? Math.min(props.max, clampedMin) : clampedMin;
  emit('update:modelValue', clamped);
};
</script>
