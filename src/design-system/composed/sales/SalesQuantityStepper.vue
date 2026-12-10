<template>
  <div
    class="inline-flex shrink-0 items-center rounded-lg border border-(--border-color) bg-(--bg-card)"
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
      <span
        :key="changeSeq"
        class="sales-editorial-mono"
        :class="{ 'sales-num-pop': changeSeq > 0 }"
      >
        {{ modelValue }}
      </span>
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
import { computed, ref, watch } from 'vue';
import { useI18n } from '@/composables/useI18n';
import AppIcon from '@/components/ui/AppIcon.vue';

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

const changeSeq = ref(0);

watch(
  () => props.modelValue,
  (next, prev) => {
    if (prev !== undefined && next !== prev) {
      changeSeq.value += 1;
    }
  }
);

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
