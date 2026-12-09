<template>
  <div class="min-h-dvh bg-(--bg-page) text-(--text-main)">
    <div
      class="sales-sticky-parent mx-auto w-full px-4 sm:px-6"
      :class="[maxWidthClass, topPaddingClass, bottomPaddingClass]"
    >
      <PageHeader v-if="!hideHeader && (title || description || $slots.actions)" :title="title" :description="description">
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
  flush: { type: Boolean, default: false },
  topFlush: { type: Boolean, default: false },
  bottomSpace: { type: String, default: 'nav' }, // 'nav' | 'action' | 'none'
  maxWidth: { type: String, default: 'xl' },
});

const maxWidthClass = computed(() => {
  if (props.maxWidth === 'md') return 'max-w-lg';
  if (props.maxWidth === 'lg') return 'max-w-3xl';
  return 'max-w-screen-xl';
});

const topPaddingClass = computed(() => (props.flush || props.topFlush ? 'pt-0' : 'pt-4'));

const bottomPaddingClass = computed(() => {
  if (props.bottomSpace === 'action') return 'sales-pad-bottom-action';
  if (props.bottomSpace === 'none') return 'pb-8';
  return 'sales-pad-bottom-nav';
});
</script>
