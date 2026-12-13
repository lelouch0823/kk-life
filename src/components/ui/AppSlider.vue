<template>
  <div class="w-full space-y-2">
    <div v-if="label || valueText" class="flex items-center justify-between gap-3">
      <label v-if="label" :for="inputId" class="text-sm font-medium text-(--text-main)">
        {{ label }}
      </label>
      <span v-if="valueText" class="text-xs font-medium text-(--text-secondary)">
        {{ valueText }}
      </span>
    </div>

    <div class="flex min-h-8 items-center">
      <input
        :id="inputId"
        :value="modelValue"
        type="range"
        :min="min"
        :max="max"
        :step="step"
        :disabled="disabled"
        :aria-valuetext="valueText || undefined"
        :aria-describedby="hint ? `${inputId}-hint` : undefined"
        class="app-slider h-2 w-full cursor-pointer appearance-none rounded-full bg-(--border-color) transition-opacity focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
        @input="handleInput"
        @change="handleChange"
      />
    </div>

    <p v-if="hint" :id="`${inputId}-hint`" class="text-xs text-(--text-secondary)">
      {{ hint }}
    </p>
  </div>
</template>

<script setup>
import { computed, useId } from 'vue';

const props = defineProps({
  modelValue: {
    type: [String, Number],
    default: 0,
  },
  id: {
    type: String,
    default: undefined,
  },
  label: {
    type: String,
    default: '',
  },
  valueText: {
    type: String,
    default: '',
  },
  min: {
    type: [String, Number],
    default: 0,
  },
  max: {
    type: [String, Number],
    default: 100,
  },
  step: {
    type: [String, Number],
    default: 1,
  },
  hint: {
    type: String,
    default: '',
  },
  disabled: {
    type: Boolean,
    default: false,
  },
  /** 开启后 update:modelValue 与 change 发射 Number 而非原始字符串 */
  numeric: {
    type: Boolean,
    default: false,
  },
});

const emit = defineEmits(['update:modelValue', 'change']);

const uid = useId();
const inputId = computed(() => props.id || uid);

function normalizeValue(raw) {
  if (!props.numeric) return raw;
  const num = Number(raw);
  return Number.isFinite(num) ? num : raw;
}

function handleInput(event) {
  emit('update:modelValue', normalizeValue(event.target.value));
}

function handleChange(event) {
  emit('change', normalizeValue(event.target.value));
}
</script>

<style scoped>
/* appearance-none 会移除原生手柄，为各引擎显式提供 20px（触控设备 24px）手柄 */
.app-slider::-webkit-slider-thumb {
  -webkit-appearance: none;
  appearance: none;
  width: 1.25rem;
  height: 1.25rem;
  border-radius: 9999px;
  border: 2px solid var(--bg-card);
  background: var(--color-primary);
  box-shadow: 0 1px 3px rgb(0 0 0 / 0.25);
  cursor: pointer;
}

.app-slider::-moz-range-thumb {
  width: 1.25rem;
  height: 1.25rem;
  border-radius: 9999px;
  border: 2px solid var(--bg-card);
  background: var(--color-primary);
  box-shadow: 0 1px 3px rgb(0 0 0 / 0.25);
  cursor: pointer;
}

@media (pointer: coarse) {
  .app-slider::-webkit-slider-thumb {
    width: 1.5rem;
    height: 1.5rem;
  }

  .app-slider::-moz-range-thumb {
    width: 1.5rem;
    height: 1.5rem;
  }
}

.app-slider:focus-visible::-webkit-slider-thumb {
  box-shadow:
    0 0 0 3px var(--color-primary),
    0 1px 3px rgb(0 0 0 / 0.25);
}

.app-slider:focus-visible::-moz-range-thumb {
  box-shadow:
    0 0 0 3px var(--color-primary),
    0 1px 3px rgb(0 0 0 / 0.25);
}

@media (forced-colors: active) {
  .app-slider {
    border: 1px solid CanvasText;
  }

  .app-slider::-webkit-slider-thumb,
  .app-slider::-moz-range-thumb {
    background: Highlight;
    border: 2px solid CanvasText;
  }
}
</style>
