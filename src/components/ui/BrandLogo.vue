<template>
  <svg
    xmlns="http://www.w3.org/2000/svg"
    viewBox="0 0 80 80"
    fill="none"
    :class="rootClasses"
    :aria-hidden="decorative ? 'true' : undefined"
    :role="decorative ? undefined : 'img'"
    :aria-label="decorative ? undefined : label"
  >
    <rect
      v-if="isTile"
      x="2"
      y="2"
      width="76"
      height="76"
      rx="18"
      class="brand-logo__tile"
      stroke-width="2"
    />

    <g :transform="isTile ? 'translate(6.4 6.4) scale(0.84)' : undefined">
      <!-- 东方一笔手书圆相（右上保留呼吸气口） -->
      <path
        d="M68.48 41.62A29.2 29.2 0 1 1 57.28 17.59Q59.2 19.1 57.43 19.74A25.4 25.4 0 1 0 66.44 40.97Q67.6 39.8 68.48 41.62Z"
        :class="inkFillClass"
      />
      <!-- 中央索引方柱（1 / I） -->
      <rect x="36.5" y="21" width="6.2" height="38" rx="2.2" :class="accentFillClass" />
      <!-- 右下沉默体块（Block） -->
      <rect x="46.8" y="43.2" width="11.2" height="11.2" rx="2.2" :class="inkFillClass" />
      <!-- 圆相气口处策展朱点 -->
      <circle cx="62" cy="27" r="3" :class="accentFillClass" />
    </g>
  </svg>
</template>

<script setup>
import { computed } from 'vue';
import { APP_NAME } from '@/utils/constants';

const SIZE_CLASSES = {
  xs: 'size-6',
  sm: 'size-8',
  md: 'size-11',
  lg: 'size-14',
  xl: 'size-16',
};

const props = defineProps({
  /** 视觉形态：tile（暖石方章）、mark（无框画廊标）、monochrome（单色版画） */
  variant: {
    type: String,
    default: 'tile',
    validator: (v) => ['tile', 'mark', 'monochrome'].includes(v),
  },
  /** 预设尺寸 */
  size: {
    type: String,
    default: 'sm',
    validator: (v) => ['xs', 'sm', 'md', 'lg', 'xl'].includes(v),
  },
  /** 是否作为装饰性图标（与可见品牌文案并列时默认隐藏于读屏器） */
  decorative: {
    type: Boolean,
    default: true,
  },
  /** 独立展示时的无障碍标签 */
  label: {
    type: String,
    default: APP_NAME,
  },
});

const isTile = computed(() => props.variant === 'tile');

const rootClasses = computed(() => [
  'brand-logo shrink-0 select-none',
  `brand-logo--${props.variant}`,
  SIZE_CLASSES[props.size] || SIZE_CLASSES.sm,
]);

const inkFillClass = computed(() => {
  if (props.variant === 'tile') return 'brand-logo__ink-tile';
  if (props.variant === 'monochrome') return 'brand-logo__fill-mono';
  return 'brand-logo__ink-mark';
});

const accentFillClass = computed(() => {
  if (props.variant === 'tile') return 'brand-logo__accent-tile';
  if (props.variant === 'monochrome') return 'brand-logo__fill-mono';
  return 'brand-logo__accent-mark';
});
</script>

<style scoped>
.brand-logo__tile {
  fill: var(--color-gray-900);
  stroke: var(--border-color);
}

:global(.dark) .brand-logo__tile {
  fill: var(--bg-hover);
  stroke: var(--border-hover);
}

.brand-logo__ink-tile {
  fill: var(--color-gray-50);
}

.brand-logo__accent-tile {
  fill: var(--sales-gold, var(--color-primary));
}

.brand-logo__ink-mark {
  fill: var(--text-main);
}

.brand-logo__accent-mark {
  fill: var(--sales-gold-deep, var(--color-primary));
}

.brand-logo__fill-mono {
  fill: currentColor;
}
</style>
