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

    <g :transform="isTile ? 'translate(8 8) scale(0.8)' : undefined">
      <!-- 左上和纸格与右上釉色格（严格贴合外框 3.5 圆角） -->
      <path
        d="M17.5 14H32V36H14V17.5A3.5 3.5 0 0 1 17.5 14Z"
        :class="leftPaneClass"
      />
      <path
        d="M32 14H62.5A3.5 3.5 0 0 1 66 17.5V36H32Z"
        :class="rightPaneClass"
      />

      <!-- 障子木格骨架 -->
      <rect
        x="14"
        y="14"
        width="52"
        height="52"
        rx="3.5"
        :class="inkStrokeClass"
        :stroke-width="isTile ? '3' : '2.6'"
      />
      <line
        x1="32"
        y1="14"
        x2="32"
        y2="66"
        :class="inkStrokeClass"
        :stroke-width="isTile ? '3.6' : '3.2'"
      />
      <line
        x1="14"
        y1="36"
        x2="32"
        y2="36"
        :class="inkStrokeClass"
        :stroke-width="isTile ? '2.5' : '2.2'"
      />

      <!-- 窗格内 K 字斜光与木梁 -->
      <path
        d="M34 40.5L57.5 19.5"
        :class="accentStrokeClass"
        :stroke-width="isTile ? '4.2' : '3.8'"
        stroke-linecap="round"
      />
      <path
        d="M40 36.5L58 60.5"
        :class="inkStrokeClass"
        :stroke-width="isTile ? '4.2' : '3.8'"
        stroke-linecap="round"
      />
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

const inkStrokeClass = computed(() => {
  if (props.variant === 'tile') return 'brand-logo__stroke-tile';
  if (props.variant === 'monochrome') return 'brand-logo__stroke-mono';
  return 'brand-logo__stroke-mark';
});

const accentStrokeClass = computed(() => {
  if (props.variant === 'tile') return 'brand-logo__accent-tile';
  if (props.variant === 'monochrome') return 'brand-logo__stroke-mono';
  return 'brand-logo__accent-mark';
});

const leftPaneClass = computed(() => {
  if (props.variant === 'tile') return 'brand-logo__pane-left-tile';
  if (props.variant === 'monochrome') return 'brand-logo__pane-left-mono';
  return 'brand-logo__pane-left-mark';
});

const rightPaneClass = computed(() => {
  if (props.variant === 'tile') return 'brand-logo__pane-right-tile';
  if (props.variant === 'monochrome') return 'brand-logo__pane-right-mono';
  return 'brand-logo__pane-right-mark';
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

.brand-logo__stroke-tile {
  stroke: var(--color-gray-50);
}

.brand-logo__accent-tile {
  stroke: var(--sales-gold, var(--color-primary));
}

.brand-logo__pane-left-tile {
  fill: var(--color-gray-50);
  fill-opacity: 0.12;
}

.brand-logo__pane-right-tile {
  fill: var(--sales-gold, var(--color-primary));
  fill-opacity: 0.22;
}

.brand-logo__stroke-mark {
  stroke: var(--text-main);
}

.brand-logo__accent-mark {
  stroke: var(--sales-gold-deep, var(--color-primary));
}

.brand-logo__pane-left-mark {
  fill: var(--text-main);
  fill-opacity: 0.07;
}

.brand-logo__pane-right-mark {
  fill: var(--sales-gold, var(--color-primary));
  fill-opacity: 0.18;
}

.brand-logo__stroke-mono {
  stroke: currentColor;
}

.brand-logo__pane-left-mono {
  fill: currentColor;
  fill-opacity: 0.08;
}

.brand-logo__pane-right-mono {
  fill: currentColor;
  fill-opacity: 0.16;
}
</style>
