<template>
  <FilterChip
    :label="label"
    :active="active"
    :disabled="disabled"
    :removable="removable"
    :show-check="showCheck"
    :dot="dot"
    :uppercase="uppercase"
    :as-tab="asTab"
    :count="count"
    :shape="shape"
    :size="mappedSize"
    class="sales-spring-press focus-visible:ring-(--sales-focus-ring)"
    :class="editorialSizeClass"
    @click="$emit('click', $event)"
    @remove="$emit('remove', $event)"
  >
    <template v-if="$slots['icon-left']" #icon-left>
      <slot name="icon-left" />
    </template>
    <slot>{{ label }}</slot>
  </FilterChip>
</template>

<script setup>
import { computed } from 'vue';
import FilterChip from '@/components/ui/FilterChip.vue';

const props = defineProps({
  label: { type: String, default: '' },
  active: { type: Boolean, default: false },
  disabled: { type: Boolean, default: false },
  removable: { type: Boolean, default: false },
  showCheck: { type: Boolean, default: false },
  dot: { type: Boolean, default: false },
  uppercase: { type: Boolean, default: false },
  /** 置入 role="tablist" 内时启用，自动输出 role="tab" 与 aria-selected */
  asTab: { type: Boolean, default: false },
  count: { type: [Number, String], default: null },
  shape: { type: String, default: 'pill' }, // 'pill' | 'tile'
  size: { type: String, default: 'md' }, // 'sm' | 'md'
});

defineEmits(['click', 'remove']);

// 统一复用 FilterChip 视觉与无障碍原语，同时保留销售端移动端触控高度（sm: min-h-9, md: min-h-11）
const mappedSize = computed(() => (props.size === 'sm' ? 'sm' : 'md'));
const editorialSizeClass = computed(() =>
  props.size === 'sm'
    ? 'min-h-9 px-3.5 text-xs'
    : 'min-h-11 px-4 text-xs'
);
</script>
