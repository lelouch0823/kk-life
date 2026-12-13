<template>
  <div class="w-full space-y-2">
    <label v-if="label" :for="inputId" class="block text-sm font-medium text-(--text-main)">
      {{ label }}
    </label>

    <div
      class="flex items-center gap-3 rounded-xl border border-(--border-control) bg-(--bg-card) p-2"
    >
      <div
        class="flex h-10 w-14 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-(--border-color) bg-(--bg-muted)"
      >
        <input
          :id="inputId"
          :value="normalizedValue"
          type="color"
          :disabled="disabled"
          :aria-describedby="hint ? `${inputId}-hint` : undefined"
          class="h-full w-full cursor-pointer border-none bg-transparent p-0 focus-visible:ring-2 focus-visible:ring-primary/30 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
          @input="handleInput"
          @change="$emit('change', $event.target.value)"
        />
      </div>

      <div class="min-w-0 flex-1">
        <p class="font-mono text-sm font-medium text-(--text-main)">
          {{ normalizedValue }}
        </p>
        <p v-if="hint" :id="`${inputId}-hint`" class="text-xs text-(--text-secondary)">
          {{ hint }}
        </p>
      </div>
    </div>
  </div>
</template>

<script setup>
import { computed, ref, useId, watch } from 'vue';

const props = defineProps({
  modelValue: {
    type: String,
    default: '#ffffff',
  },
  id: {
    type: String,
    default: undefined,
  },
  label: {
    type: String,
    default: '',
  },
  hint: {
    type: String,
    default: '',
  },
  disabled: {
    type: Boolean,
    default: false,
  },
});

const emit = defineEmits(['update:modelValue', 'change']);

const uid = useId();
const inputId = computed(() => props.id || uid);
const currentValue = ref(String(props.modelValue || '#ffffff'));
const normalizedValue = computed(() => String(currentValue.value || '#ffffff'));

watch(
  () => props.modelValue,
  (value) => {
    currentValue.value = String(value || '#ffffff');
  },
  { immediate: true }
);

const handleInput = (event) => {
  currentValue.value = event.target.value;
  emit('update:modelValue', event.target.value);
};
</script>
