<template>
  <div class="min-w-0 sm:min-w-[11rem]" :class="rootClass" :style="rootStyle">
    <Select
      v-bind="selectAttrs"
      :model-value="modelValue"
      :options="options"
      :placeholder="placeholder"
      :size="size"
      @update:model-value="$emit('update:modelValue', $event)"
      @change="$emit('change', $event)"
    />
  </div>
</template>

<script setup>
import { computed, useAttrs } from 'vue';
import Select from '@/components/ui/Select.vue';

defineOptions({
  inheritAttrs: false,
});

const attrs = useAttrs();
const rootClass = computed(() => attrs.class);
const rootStyle = computed(() => attrs.style);
const selectAttrs = computed(() =>
  Object.fromEntries(Object.entries(attrs).filter(([k]) => k !== 'class' && k !== 'style'))
);

defineProps({
  modelValue: {
    type: [String, Number],
    default: '',
  },
  options: {
    type: Array,
    default: () => [],
  },
  // 设计系统层不带语言：默认空串，由调用方传入本地化占位文案或由 Select 本地化兜底
  placeholder: {
    type: String,
    default: '',
  },
  size: {
    type: String,
    default: 'sm',
    validator: (v) => ['default', 'sm', 'md', 'lg'].includes(v),
  },
});

defineEmits(['update:modelValue', 'change']);
</script>
