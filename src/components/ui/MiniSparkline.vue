<template>
  <svg
    v-if="pathData"
    :viewBox="`0 0 ${width} ${height}`"
    :style="{ width: `${width}px`, height: `${height}px` }"
    class="shrink-0 overflow-visible"
    aria-hidden="true"
  >
    <path
      :d="pathData"
      fill="none"
      :stroke="strokeColor"
      stroke-width="1.8"
      stroke-linecap="round"
      stroke-linejoin="round"
      opacity="0.88"
    />
    <circle
      v-if="lastPoint"
      :cx="lastPoint.x"
      :cy="lastPoint.y"
      r="2.2"
      :fill="strokeColor"
    />
  </svg>
</template>

<script setup>
import { computed } from 'vue';
import { normalizeTone } from '@/design-system/toneContract';

const TONE_STROKE_MAP = Object.freeze({
  primary: 'var(--color-primary)',
  success: 'var(--color-success)',
  warning: 'var(--color-warning)',
  danger: 'var(--color-danger)',
  info: 'var(--color-info)',
  neutral: 'var(--text-muted)',
});

const props = defineProps({
  values: {
    type: Array,
    default: () => [],
  },
  tone: {
    type: String,
    default: 'primary',
  },
  width: {
    type: Number,
    default: 64,
  },
  height: {
    type: Number,
    default: 20,
  },
  showFlat: {
    type: Boolean,
    default: false,
  },
});

const normalizedPoints = computed(() => {
  const nums = (Array.isArray(props.values) ? props.values : [])
    .map((v) => Number(v))
    .filter((v) => Number.isFinite(v));
  if (nums.length < 2) return [];
  const hasNonZero = nums.some((v) => v !== 0);
  if (!hasNonZero && !props.showFlat) return [];

  const max = Math.max(...nums, 1);
  const min = Math.min(...nums, 0);
  const span = max - min || 1;
  const pad = 2;
  const innerW = Math.max(1, props.width - pad * 2);
  const innerH = Math.max(1, props.height - pad * 2);

  return nums.map((value, idx) => ({
    x: Number((pad + (idx / (nums.length - 1)) * innerW).toFixed(1)),
    y: Number((props.height - pad - ((value - min) / span) * innerH).toFixed(1)),
  }));
});

const pathData = computed(() => {
  if (normalizedPoints.value.length < 2) return '';
  return normalizedPoints.value
    .map((pt, idx) => `${idx === 0 ? 'M' : 'L'}${pt.x},${pt.y}`)
    .join(' ');
});

const lastPoint = computed(() => {
  const pts = normalizedPoints.value;
  return pts.length > 0 ? pts[pts.length - 1] : null;
});

const strokeColor = computed(() => {
  const tone = normalizeTone(props.tone || 'primary');
  return TONE_STROKE_MAP[tone] || TONE_STROKE_MAP.primary;
});
</script>
