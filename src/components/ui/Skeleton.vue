<template>
  <div role="status" :aria-label="t('common.loading')">
    <template v-for="i in count" :key="i">
      <!-- Simple Text/Block Skeleton -->
      <div
        v-if="!template"
        class="skeleton-shimmer rounded bg-(--bg-muted)"
        :class="[widthClass, heightClass, containerClass]"
        :style="[customStyle, heightStyle]"
      />

      <!-- Avatar Template -->
      <div
        v-else-if="template === 'avatar'"
        class="skeleton-shimmer rounded-full bg-(--bg-muted)"
        :class="avatarSizeClass"
        :style="avatarSizeStyle"
      />

      <!-- Stat Card Template -->
      <div
        v-else-if="template === 'stat-card'"
        class="skeleton-shimmer rounded-2xl border border-(--border-color) bg-(--bg-muted) p-4"
      >
        <div class="mb-2 h-4 w-16 rounded bg-(--border-color)" />
        <div class="h-8 w-24 rounded bg-(--border-color)" />
      </div>

      <!-- List Card Template (for Order/Customer lists) -->
      <div
        v-else-if="template === 'list-card'"
        class="skeleton-shimmer rounded-2xl border border-(--border-color) bg-(--bg-card) p-4"
        :class="{ 'mb-3': i < count }"
      >
        <div class="flex gap-3">
          <div class="size-16 flex-shrink-0 rounded-lg bg-(--bg-muted)" />
          <div class="flex-1 space-y-2">
            <div class="h-4 w-3/4 rounded bg-(--bg-muted)" />
            <div class="h-3 w-1/2 rounded bg-(--bg-muted)" />
            <div class="h-3 w-1/3 rounded bg-(--bg-muted)" />
          </div>
        </div>
      </div>

      <!-- Table Row Template -->
      <div
        v-else-if="template === 'table-row'"
        class="flex gap-4 border-b border-(--border-color) py-4"
      >
        <div
          v-for="c in columns"
          :key="c"
          class="skeleton-shimmer h-4 flex-1 rounded bg-(--bg-muted)"
        ></div>
      </div>
    </template>
  </div>
</template>

<script setup>
import { computed } from 'vue';
import { useI18n } from '@/composables/useI18n';

const { t } = useI18n();

const props = defineProps({
  template: {
    type: String,
    default: null,
    validator: (v) => [null, 'stat-card', 'list-card', 'avatar', 'table-row'].includes(v),
  },
  width: { type: String, default: 'full' },
  height: { type: String, default: '' },
  count: { type: Number, default: 1 },
  columns: { type: Number, default: 4 }, // For table-row
  containerClass: { type: String, default: '' },
});

// Tailwind v4 按源码字面量扫描生成 CSS，动态拼接 `w-${value}` 在生产构建中
// 提取不到任何类名（参见 Modal.vue 中同类问题的注释）。此处必须用白名单映射，
// 未收录的值回退到 inline style。
const FRACTION_WIDTHS = {
  full: 'w-full',
  '3/4': 'w-3/4',
  '2/3': 'w-2/3',
  '1/2': 'w-1/2',
  '1/3': 'w-1/3',
  '1/4': 'w-1/4',
};

const FIXED_HEIGHTS = {
  2: 'h-2',
  3: 'h-3',
  4: 'h-4',
  5: 'h-5',
  6: 'h-6',
  8: 'h-8',
  9: 'h-9',
  10: 'h-10',
  12: 'h-12',
  16: 'h-16',
  20: 'h-20',
  24: 'h-24',
  32: 'h-32',
};

const AVATAR_SIZES = {
  8: 'size-8',
  10: 'size-10',
  12: 'size-12',
  16: 'size-16',
};

const widthClass = computed(() => FRACTION_WIDTHS[props.width] || '');

const customStyle = computed(() => {
  if (!FRACTION_WIDTHS[props.width]) {
    return { width: props.width };
  }
  return {};
});

const heightClass = computed(() => {
  if (!props.height) return 'h-4';
  return FIXED_HEIGHTS[props.height] || '';
});

const heightStyle = computed(() => {
  if (!props.height || FIXED_HEIGHTS[props.height]) return {};
  return { height: `${props.height}${/^\d+$/.test(String(props.height)) ? 'rem' : ''}` };
});

const avatarSizeClass = computed(() => {
  if (!props.height) return 'size-10';
  return AVATAR_SIZES[props.height] || FIXED_HEIGHTS[props.height]?.replace('h-', 'size-') || '';
});

const avatarSizeStyle = computed(() => {
  if (!props.height || AVATAR_SIZES[props.height] || FIXED_HEIGHTS[props.height]) return {};
  const value = /^\d+$/.test(String(props.height)) ? `${props.height}rem` : props.height;
  return { width: value, height: value };
});
</script>

<style scoped>
.skeleton-shimmer {
  position: relative;
  overflow: hidden;
  background: var(--bg-muted);
}

.skeleton-shimmer::after {
  content: '';
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  left: 0;
  transform: translateX(-100%);
  background: linear-gradient(90deg, transparent 0%, var(--shimmer-from) 50%, transparent 100%);
  animation: shimmer 2s infinite;
}

@keyframes shimmer {
  100% {
    transform: translateX(100%);
  }
}

@media (prefers-reduced-motion: reduce) {
  .skeleton-shimmer::after {
    animation: none;
    display: none;
  }
}
</style>
