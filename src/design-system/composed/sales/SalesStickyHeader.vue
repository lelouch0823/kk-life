<template>
  <div
    class="sales-sticky-header-wrap -mx-3 min-[360px]:-mx-4 sm:-mx-6"
    :class="{ 'is-stuck': stuck }"
  >
    <header
      class="sales-sticky-header relative px-3 pt-[calc(0.5rem+env(safe-area-inset-top))] pb-2.5 min-[360px]:px-4 sm:px-6"
      :class="{ 'is-bordered': bordered }"
    >
      <div class="flex min-h-11 items-center justify-between gap-2.5">
        <div v-if="$slots.left" class="flex shrink-0 items-center gap-1.5">
          <slot name="left" />
        </div>

        <div class="min-w-0 flex-1" :class="centerAlignClass">
          <slot />
        </div>

        <div v-if="$slots.right" class="flex shrink-0 items-center gap-1.5">
          <slot name="right" />
        </div>
      </div>

      <div v-if="$slots.below" class="mt-2.5">
        <slot name="below" />
      </div>

      <!-- 后台刷新/筛选重载细进度条：保留已有内容同时给予明确加载反馈 -->
      <div
        v-if="loading"
        class="sales-refetch-track absolute right-0 bottom-0 left-0 h-[2px] overflow-hidden"
        role="progressbar"
        aria-valuemin="0"
        aria-valuemax="100"
        :aria-label="t('sales.common.loading', '加载中')"
      >
        <div class="sales-refetch-indicator h-full w-2/5 rounded-full" />
      </div>
    </header>
  </div>
</template>

<script setup>
import { computed } from 'vue';
import { useI18n } from '@/composables/useI18n';

const props = defineProps({
  stuck: { type: Boolean, default: false },
  loading: { type: Boolean, default: false },
  bordered: { type: Boolean, default: false },
  align: { type: String, default: 'left' }, // 'left' | 'center'
});

const { t } = useI18n();
const centerAlignClass = computed(() => (props.align === 'center' ? 'text-center' : 'text-left'));
</script>
