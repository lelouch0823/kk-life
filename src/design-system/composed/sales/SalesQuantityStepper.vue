<template>
  <div
    class="kk-qty-stepper inline-flex shrink-0 items-center rounded-lg border border-(--border-color) bg-(--bg-card)"
    :class="{ 'is-nudged-up': nudgeDir === 'up', 'is-nudged-down': nudgeDir === 'down' }"
    role="group"
    :aria-label="resolvedAriaLabel"
  >
    <button
      type="button"
      :disabled="disabled || modelValue <= min"
      :aria-label="resolvedDecreaseLabel"
      class="sales-spring-press flex size-11 min-h-11 min-w-11 shrink-0 items-center justify-center rounded-l-[7px] text-(--text-main) hover:bg-(--bg-muted) focus-visible:ring-2 focus-visible:ring-(--sales-focus-ring) focus-visible:outline-none focus-visible:ring-inset disabled:cursor-not-allowed disabled:opacity-35"
      @click="update(modelValue - 1)"
    >
      <AppIcon name="minus" class="size-4" />
    </button>
    <span
      class="inline-flex min-w-11 items-center justify-center px-2 text-center text-sm font-medium text-(--text-main)"
      aria-live="polite"
      aria-atomic="true"
    >
      <RollingNumber :value="modelValue" class="sales-editorial-mono" />
    </span>
    <button
      type="button"
      :disabled="disabled || (max !== null && modelValue >= max)"
      :aria-label="resolvedIncreaseLabel"
      class="sales-spring-press flex size-11 min-h-11 min-w-11 shrink-0 items-center justify-center rounded-r-[7px] text-(--text-main) hover:bg-(--bg-muted) focus-visible:ring-2 focus-visible:ring-(--sales-focus-ring) focus-visible:outline-none focus-visible:ring-inset disabled:cursor-not-allowed disabled:opacity-35"
      @click="update(modelValue + 1)"
    >
      <AppIcon name="plus" class="size-4" />
    </button>
  </div>
</template>

<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useI18n } from '@/composables/useI18n';
import AppIcon from '@/components/ui/AppIcon.vue';
import RollingNumber from '@/components/ui/RollingNumber.vue';

const props = defineProps({
  modelValue: { type: Number, default: 1 },
  min: { type: Number, default: 1 },
  max: { type: Number, default: null },
  disabled: { type: Boolean, default: false },
  ariaLabel: { type: String, default: '' },
  decreaseLabel: { type: String, default: '' },
  increaseLabel: { type: String, default: '' },
});

const emit = defineEmits(['update:modelValue']);
const { t } = useI18n();

const nudgeDir = ref('');
let nudgeTimer = null;

watch(
  () => props.modelValue,
  (next, prev) => {
    if (prev !== undefined && next !== prev) {
      nudgeDir.value = next > prev ? 'up' : 'down';
      clearTimeout(nudgeTimer);
      nudgeTimer = setTimeout(() => {
        nudgeDir.value = '';
      }, 220);
    }
  }
);

onBeforeUnmount(() => {
  clearTimeout(nudgeTimer);
});

const resolvedAriaLabel = computed(
  () => props.ariaLabel || t('sales.quantity.label', '数量')
);
const resolvedDecreaseLabel = computed(
  () => props.decreaseLabel || t('sales.quantity.decrease', '减少数量')
);
const resolvedIncreaseLabel = computed(
  () => props.increaseLabel || t('sales.quantity.increase', '增加数量')
);

const update = (next) => {
  const clampedMin = Math.max(props.min, next);
  const clamped = props.max !== null ? Math.min(props.max, clampedMin) : clampedMin;
  emit('update:modelValue', clamped);
};
</script>

<style scoped>
.kk-qty-stepper {
  transition: transform 220ms var(--ease-spring-snappy, cubic-bezier(0.34, 1.48, 0.64, 1));
}

.kk-qty-stepper.is-nudged-up {
  transform: translateX(1.5px);
}

.kk-qty-stepper.is-nudged-down {
  transform: translateX(-1.5px);
}

@media (prefers-reduced-motion: reduce) {
  .kk-qty-stepper {
    transition: none !important;
    transform: none !important;
  }
}
</style>
