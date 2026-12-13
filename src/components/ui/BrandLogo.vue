<template>
  <svg
    v-if="isWordmark"
    xmlns="http://www.w3.org/2000/svg"
    viewBox="0 0 792 236"
    fill="none"
    :class="rootClasses"
    :aria-hidden="decorative ? 'true' : undefined"
    :role="decorative ? undefined : 'img'"
    :aria-label="decorative ? undefined : label"
  >
    <!-- B1OCK 品牌专属几何字标 1:1 矢量复刻 -->
    <g class="brand-logo__wordmark">
      <!-- B -->
      <path
        fill-rule="evenodd"
        d="M0 4.9H77.5C108.1 4.9 137.5 22.8 137.5 66.5C137.5 89.3 129.6 105.7 114.8 114.5C133 123.8 140.8 143.8 140.8 165.5C140.8 216.1 106.4 230.4 82.5 230.4H0ZM41.6 44.1V88.8H71.5C85 88.8 98.4 82.5 98.4 66.5C98.4 49.5 82.8 44.1 71.5 44.1ZM41.6 128.2V191H75.5C85.5 191 104.1 182.5 104.1 160.5C104.1 139.8 84.2 128.2 72.5 128.2Z"
      />
      <!-- 1 -->
      <path d="M159.2 4.5H238.5V229.8H198.8V39.8H159.2Z" />
      <!-- O -->
      <path
        fill-rule="evenodd"
        d="M351.7 0C406.3 0 428.6 33.3 428.6 68V168C428.6 202.7 406.3 236 351.7 236C297.2 236 274.9 202.7 274.9 168V68C274.9 33.3 297.2 0 351.7 0ZM351.7 38.1C330.8 38.1 317 52.1 317 74V161.3C317 183.2 330.8 197.2 351.7 197.2C372.5 197.2 386.4 183.2 386.4 161.3V74C386.4 52.1 372.5 38.1 351.7 38.1Z"
      />
      <!-- C -->
      <path
        d="M565.8 83.9V70C565.8 52 550.4 38.4 533.8 38.4C517.2 38.4 501.8 52 501.8 70V164.2C501.8 182.2 517.2 195.8 533.8 195.8C550.4 195.8 565.8 182.2 565.8 164.2V147.9H606.9V170.6C606.9 206.5 580.9 234.6 532.5 234.6C484.1 234.6 458.1 206.5 458.1 170.6V64C458.1 28.2 484.1 0 532.5 0C580.9 0 606.9 28.2 606.9 64V83.9Z"
      />
      <!-- K -->
      <path
        d="M639.9 4.7H682V55.6L739.8 4.7H791.4L682 106.1V128.1L789.5 230.7H735.6L682 182.2V230.7H639.9Z"
      />
    </g>
  </svg>

  <svg
    v-else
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
  auto: '',
};

const WORDMARK_SIZE_CLASSES = {
  xs: 'h-3 w-auto',
  sm: 'h-3.5 w-auto',
  md: 'h-4 w-auto',
  lg: 'h-6 w-auto',
  xl: 'h-7 w-auto',
  auto: 'w-auto',
};

const props = defineProps({
  /** 视觉形态：tile（暖石方章）、mark（无框画廊标）、monochrome（单色版画）、wordmark（B1OCK 几何字标） */
  variant: {
    type: String,
    default: 'tile',
    validator: (v) => ['tile', 'mark', 'monochrome', 'wordmark'].includes(v),
  },
  /** 预设尺寸（wordmark 支持 auto 交由外部字号 em 控制） */
  size: {
    type: String,
    default: 'sm',
    validator: (v) => ['xs', 'sm', 'md', 'lg', 'xl', 'auto'].includes(v),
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
const isWordmark = computed(() => props.variant === 'wordmark');

const rootClasses = computed(() => [
  'brand-logo shrink-0 select-none',
  `brand-logo--${props.variant}`,
  isWordmark.value
    ? (WORDMARK_SIZE_CLASSES[props.size] ?? WORDMARK_SIZE_CLASSES.sm)
    : (SIZE_CLASSES[props.size] ?? SIZE_CLASSES.sm),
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
  fill: var(--color-accent, var(--color-primary));
}

.brand-logo__ink-mark {
  fill: var(--text-main);
}

.brand-logo__accent-mark {
  fill: var(--color-accent-deep, var(--color-primary));
}

.brand-logo__fill-mono,
.brand-logo__wordmark {
  fill: currentColor;
}
</style>
