<template>
  <div class="inline-flex items-center gap-3" :class="{ 'w-full justify-between': label || description }">
    <div v-if="label || description" class="min-w-0 flex-1">
      <label
        v-if="label"
        :for="resolvedId"
        class="block cursor-pointer text-sm font-medium text-(--text-main)"
        :class="{ 'cursor-not-allowed opacity-50': disabled }"
      >
        {{ label }}
      </label>
      <p v-if="description" :id="descId" class="mt-0.5 text-xs text-(--text-secondary)">
        {{ description }}
      </p>
    </div>

    <button
      :id="resolvedId"
      type="button"
      role="switch"
      :aria-checked="modelValue ? 'true' : 'false'"
      :aria-label="!label ? ariaLabel || undefined : undefined"
      :aria-describedby="description ? descId : undefined"
      :disabled="disabled"
      class="kk-switch-hit relative inline-flex shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent transition-colors duration-200 focus-visible:ring-2 focus-visible:ring-(--color-focus-ring,var(--color-primary)) focus-visible:ring-offset-2 focus-visible:ring-offset-(--bg-card) focus:outline-none disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:transition-none"
      :class="[
        trackSizeClass,
        modelValue ? 'bg-(--color-primary)' : 'bg-(--border-strong)/70',
      ]"
      @click="toggle"
    >
      <span
        aria-hidden="true"
        class="pointer-events-none inline-block rounded-full bg-(--bg-card) shadow-sm ring-0 transition-transform duration-200 ease-out-expo motion-reduce:transition-none"
        :class="[thumbSizeClass, modelValue ? thumbTranslateClass : 'translate-x-0']"
      />
    </button>
  </div>
</template>

<script setup>
import { computed, useId } from 'vue';

const props = defineProps({
  modelValue: {
    type: Boolean,
    default: false,
  },
  label: {
    type: String,
    default: '',
  },
  description: {
    type: String,
    default: '',
  },
  ariaLabel: {
    type: String,
    default: '',
  },
  id: {
    type: String,
    default: '',
  },
  disabled: {
    type: Boolean,
    default: false,
  },
  size: {
    type: String,
    default: 'md',
    validator: (v) => ['sm', 'md'].includes(v),
  },
});

const emit = defineEmits(['update:modelValue', 'change']);

const generatedId = useId();
const resolvedId = computed(() => props.id || `switch-${generatedId}`);
const descId = computed(() => `${resolvedId.value}-desc`);

const trackSizeClass = computed(() => (props.size === 'sm' ? 'h-5 w-9' : 'h-6 w-11'));
const thumbSizeClass = computed(() => (props.size === 'sm' ? 'size-4' : 'size-5'));
const thumbTranslateClass = computed(() => (props.size === 'sm' ? 'translate-x-4' : 'translate-x-5'));

const toggle = () => {
  if (props.disabled) return;
  const next = !props.modelValue;
  emit('update:modelValue', next);
  emit('change', next);
};
</script>

<style scoped>
/* 粗指针触控设备通过伪元素自动扩展至 >=44px 触控热区，不改变视觉轨道尺寸 */
@media (pointer: coarse) {
  .kk-switch-hit::after {
    content: '';
    position: absolute;
    inset: -10px -4px;
  }
}
</style>
