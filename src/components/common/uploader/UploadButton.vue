<template>
  <!-- 显式按钮触发隐藏 input：display:none 的 input 不进 tab 序，
       label 包裹方案键盘用户无法触达，改为 button + 程序化点击 -->
  <button
    type="button"
    class="group flex aspect-square flex-col items-center justify-center rounded-lg border-2 border-dashed border-(--border-color) transition-colors"
    :class="
      disabled
        ? 'cursor-not-allowed opacity-50'
        : 'hover:border-primary hover:bg-(--bg-hover) cursor-pointer'
    "
    :disabled="disabled"
    :aria-label="text"
    @click="triggerSelect"
  >
    <input
      ref="inputEl"
      type="file"
      multiple
      class="hidden"
      :disabled="disabled"
      @change="$emit('select', $event)"
    />
    <AppIcon name="plus" class="text-muted size-6 transition-colors group-hover:text-primary" />
    <span class="text-secondary mt-1 text-xs transition-colors group-hover:text-primary">{{
      text
    }}</span>
  </button>
</template>

<script setup>
import { ref } from 'vue';
import AppIcon from '@/components/ui/AppIcon.vue';

defineProps({
  text: { type: String, required: true },
  // 处理中保持占位但禁用，避免按钮消失造成布局跳动
  disabled: { type: Boolean, default: false },
});

defineEmits(['select']);

const inputEl = ref(null);

const triggerSelect = () => {
  inputEl.value?.click();
};
</script>
