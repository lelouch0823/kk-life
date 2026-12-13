<template>
  <div class="min-w-0 sm:min-w-[11rem]">
    <Select
      :model-value="modelValue"
      :options="options"
      :placeholder="placeholder"
      size="sm"
      @update:model-value="$emit('update:modelValue', $event)"
      @change="$emit('change', $event)"
    />
  </div>
</template>

<script setup>
import Select from '@/components/ui/Select.vue';

defineProps({
  modelValue: {
    type: [String, Number],
    default: '',
  },
  options: {
    type: Array,
    default: () => [],
  },
  // 设计系统层不带语言：默认空串，由调用方传入本地化占位文案
  placeholder: {
    type: String,
    default: '',
  },
});

defineEmits(['update:modelValue', 'change']);
</script>
