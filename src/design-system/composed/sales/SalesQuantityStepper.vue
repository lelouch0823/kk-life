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
      :title="resolvedDecreaseLabel"
      class="sales-spring-press flex size-11 min-h-11 min-w-11 shrink-0 items-center justify-center rounded-l-[7px] text-(--text-main) hover:bg-(--bg-muted) focus-visible:ring-2 focus-visible:ring-(--sales-focus-ring) focus-visible:outline-none focus-visible:ring-inset disabled:cursor-not-allowed disabled:opacity-35"
      @click="update(modelValue - 1)"
    >
      <AppIcon name="minus" class="size-4" />
    </button>

    <!-- 支持直接点击键盘录入大数量（如一次订 100 件），常态展示 RollingNumber -->
    <input
      v-if="editing"
      ref="inputRef"
      v-model="draftInput"
      type="text"
      inputmode="numeric"
      pattern="[0-9]*"
      :disabled="disabled"
      :aria-label="resolvedAriaLabel"
      data-testid="qty-stepper-input"
      class="sales-editorial-mono h-11 w-14 border-x border-(--border-subtle) bg-(--bg-page) px-1.5 text-center text-base font-medium text-(--text-main) focus:outline-none focus-visible:ring-2 focus-visible:ring-(--sales-focus-ring) focus-visible:ring-inset sm:text-sm"
      @blur="commitDraft"
      @keydown.enter.prevent="commitDraft"
      @keydown.escape.prevent="cancelEdit"
    />
    <button
      v-else
      type="button"
      :disabled="disabled"
      :aria-label="`${resolvedAriaLabel}: ${modelValue}`"
      data-testid="qty-stepper-value"
      class="inline-flex h-11 min-w-11 items-center justify-center px-2 text-center text-sm font-medium text-(--text-main) hover:bg-(--bg-muted)/60 focus-visible:ring-2 focus-visible:ring-(--sales-focus-ring) focus-visible:outline-none focus-visible:ring-inset disabled:cursor-not-allowed"
      aria-live="polite"
      aria-atomic="true"
      @click="enterEdit"
    >
      <RollingNumber :value="modelValue" class="sales-editorial-mono" />
    </button>

    <button
      type="button"
      :disabled="disabled || (max !== null && modelValue >= max)"
      :aria-label="resolvedIncreaseLabel"
      :title="resolvedIncreaseLabel"
      class="sales-spring-press flex size-11 min-h-11 min-w-11 shrink-0 items-center justify-center rounded-r-[7px] text-(--text-main) hover:bg-(--bg-muted) focus-visible:ring-2 focus-visible:ring-(--sales-focus-ring) focus-visible:outline-none focus-visible:ring-inset disabled:cursor-not-allowed disabled:opacity-35"
      @click="update(modelValue + 1)"
    >
      <AppIcon name="plus" class="size-4" />
    </button>
  </div>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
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

const editing = ref(false);
const draftInput = ref('');
const inputRef = ref(null);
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

const clampValue = (raw) => {
  const parsed = Number.parseInt(String(raw ?? '').replace(/[^\d-]/g, ''), 10);
  if (!Number.isFinite(parsed)) return props.modelValue;
  const clampedMin = Math.max(props.min, parsed);
  return props.max !== null ? Math.min(props.max, clampedMin) : clampedMin;
};

const update = (next) => {
  const clamped = clampValue(next);
  emit('update:modelValue', clamped);
};

const enterEdit = () => {
  if (props.disabled) return;
  draftInput.value = String(props.modelValue);
  editing.value = true;
  nextTick(() => {
    inputRef.value?.focus?.();
    inputRef.value?.select?.();
  });
};

const commitDraft = () => {
  if (!editing.value) return;
  const next = clampValue(draftInput.value);
  editing.value = false;
  if (next !== props.modelValue) {
    emit('update:modelValue', next);
  }
};

const cancelEdit = () => {
  editing.value = false;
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
