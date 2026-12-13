<template>
  <div class="min-h-dvh bg-(--bg-page) text-(--text-main)">
    <div
      class="sales-sticky-parent mx-auto w-full"
      :class="[horizontalPaddingClass, maxWidthClass, topPaddingClass, bottomPaddingClass]"
    >
      <PageHeader
        v-if="!hideHeader && (title || description || $slots.actions)"
        :title="title"
        :description="description"
      >
        <template v-if="$slots.actions" #actions><slot name="actions" /></template>
      </PageHeader>
      <main :class="hideHeader ? '' : 'mt-4'">
        <slot />
      </main>
    </div>
  </div>
</template>

<script setup>
import { computed } from 'vue';
import PageHeader from '@/design-system/composed/PageHeader.vue';

const props = defineProps({
  title: { type: String, default: '' },
  description: { type: String, default: '' },
  hideHeader: { type: Boolean, default: false },
  /** 全出血模式（如空间详情页）：移除外层左右与顶部留白，避免与子视图双倍边距 */
  flush: { type: Boolean, default: false },
  /** 仅移除顶部留白（保留左右安全边距，适用于内置 SalesStickyHeader 的编辑页） */
  topFlush: { type: Boolean, default: false },
  bottomSpace: { type: String, default: 'nav' }, // 'nav' | 'action' | 'none'
  maxWidth: { type: String, default: 'xl' },
});

const maxWidthClass = computed(() => {
  if (props.maxWidth === 'md') return 'max-w-lg';
  if (props.maxWidth === 'lg') return 'max-w-3xl lg:max-w-5xl xl:max-w-6xl';
  return 'max-w-screen-xl';
});

const horizontalPaddingClass = computed(() =>
  props.flush
    ? 'px-0'
    : 'pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] min-[360px]:pl-[max(1rem,env(safe-area-inset-left))] min-[360px]:pr-[max(1rem,env(safe-area-inset-right))] sm:pl-[max(1.5rem,env(safe-area-inset-left))] sm:pr-[max(1.5rem,env(safe-area-inset-right))]'
);
const topPaddingClass = computed(() => (props.flush || props.topFlush ? 'pt-0' : 'pt-4'));

const bottomPaddingClass = computed(() => {
  if (props.bottomSpace === 'action') return 'sales-pad-bottom-action';
  if (props.bottomSpace === 'none') {
    return props.flush
      ? 'pb-[env(safe-area-inset-bottom)]'
      : 'pb-[calc(2rem+env(safe-area-inset-bottom))]';
  }
  return 'sales-pad-bottom-nav';
});
</script>
