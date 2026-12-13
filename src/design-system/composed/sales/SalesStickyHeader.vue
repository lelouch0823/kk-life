<template>
  <div
    class="sales-sticky-header-wrap -mx-3 min-[360px]:-mx-4 sm:-mx-6"
    :class="{ 'is-stuck': stuck }"
  >
    <header
      class="sales-sticky-header relative pt-[calc(0.5rem+env(safe-area-inset-top))] pb-2.5 pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] min-[360px]:pl-[max(1rem,env(safe-area-inset-left))] min-[360px]:pr-[max(1rem,env(safe-area-inset-right))] sm:pl-[max(1.5rem,env(safe-area-inset-left))] sm:pr-[max(1.5rem,env(safe-area-inset-right))]"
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

      <!-- 后台刷新/筛选重载双峰香槟金流光线 -->
      <div
        v-if="loading"
        class="sales-refetch-track absolute right-0 bottom-0 left-0 h-[2px] overflow-hidden"
        role="progressbar"
        aria-valuemin="0"
        aria-valuemax="100"
        :aria-label="resolvedLoadingLabel"
      >
        <div class="sales-refetch-indicator absolute inset-y-0 left-0 w-2/5 rounded-full" />
        <div class="sales-refetch-indicator-echo absolute inset-y-0 left-0 w-1/4 rounded-full" />
      </div>

      <!-- 超过 260ms 慢响应时柔和浮现的毛玻璃律动微胶囊，快请求零闪烁 -->
      <Transition name="fade">
        <div
          v-if="showSlowPill"
          role="status"
          aria-live="polite"
          data-testid="sales-header-loading-pill"
          class="pointer-events-none absolute top-full left-1/2 z-30 mt-2 flex -translate-x-1/2 items-center gap-2 rounded-full border border-(--border-hover) px-3 py-1 text-[11px] font-medium text-(--text-main) shadow-md backdrop-blur-md"
          style="background-color: var(--sales-frosted-pill)"
        >
          <span class="kk-rhythm-bars" aria-hidden="true">
            <span />
            <span />
            <span />
          </span>
          <span class="whitespace-nowrap">{{ resolvedLoadingLabel }}</span>
        </div>
      </Transition>
    </header>
  </div>
</template>

<script setup>
import { computed, onBeforeUnmount, onDeactivated, ref, watch } from 'vue';
import { useI18n } from '@/composables/useI18n';

const SLOW_PILL_DELAY_MS = 260;

const props = defineProps({
  stuck: { type: Boolean, default: false },
  loading: { type: Boolean, default: false },
  loadingLabel: { type: String, default: '' },
  bordered: { type: Boolean, default: false },
  align: { type: String, default: 'left' }, // 'left' | 'center'
});

const { t } = useI18n();
const centerAlignClass = computed(() => (props.align === 'center' ? 'text-center' : 'text-left'));
const resolvedLoadingLabel = computed(
  () => props.loadingLabel || t('loadingStage.refetchingCatalog', '正在同步最新图鉴')
);

const showSlowPill = ref(false);
let slowPillTimer = null;

const clearSlowPillTimer = () => {
  if (slowPillTimer) {
    clearTimeout(slowPillTimer);
    slowPillTimer = null;
  }
};

watch(
  () => props.loading,
  (isLoading) => {
    clearSlowPillTimer();
    if (!isLoading) {
      showSlowPill.value = false;
      return;
    }
    slowPillTimer = setTimeout(() => {
      showSlowPill.value = true;
    }, SLOW_PILL_DELAY_MS);
  },
  { immediate: true }
);

onDeactivated(() => {
  clearSlowPillTimer();
  showSlowPill.value = false;
});

onBeforeUnmount(() => {
  clearSlowPillTimer();
});
</script>
