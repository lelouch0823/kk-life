<!--
  @deprecated 请直接使用 `@/design-system/composed/MetricTile.vue`。
  本组件现仅保留为薄委托壳层以保持历史调用方与契约测试兼容。
-->
<template>
  <MetricTile
    :label="label"
    :value="formattedValue"
    :icon="typeof icon === 'string' ? icon : ''"
    :tone="variant"
    :clickable="clickable"
    @click="$emit('click')"
  >
    <template v-if="$slots.default" #value>
      <slot />
    </template>
    <template v-if="$slots.footer || trend !== null" #meta>
      <template v-if="trend !== null">
        <span v-if="trend === 0" class="text-(--text-muted)">0%</span>
        <span
          v-else
          :class="trend > 0 ? 'text-(--color-success-text)' : 'text-(--color-danger-text)'"
        >
          {{ trend > 0 ? '↑' : '↓' }}{{ Math.abs(trend) }}%
        </span>
        <span class="ml-1 text-(--text-secondary)">{{ t('dashboard.vsLastPeriod') }}</span>
      </template>
      <slot name="footer" />
    </template>
  </MetricTile>
</template>

<script setup>
import { computed } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { formatAmount } from '@/utils/formatters';
import MetricTile from '@/design-system/composed/MetricTile.vue';

const { t } = useI18n();

const props = defineProps({
  label: { type: String, default: '' },
  value: { type: [String, Number], default: '' },
  variant: { type: String, default: 'neutral' },
  clickable: { type: Boolean, default: false },
  loading: { type: Boolean, default: false },
  trend: { type: Number, default: null },
  icon: { type: [String, Object, Function], default: null },
  glow: { type: Boolean, default: false },
  tilt: { type: Boolean, default: false },
});

defineEmits(['click']);

const formattedValue = computed(() => {
  if (typeof props.value === 'number') {
    return formatAmount(props.value);
  }
  return props.value;
});
</script>
