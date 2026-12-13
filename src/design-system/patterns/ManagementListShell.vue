<template>
  <div class="min-w-0 space-y-5 sm:space-y-6">
    <PageHeader :title="title" :description="description">
      <template v-if="$slots.title" #title><slot name="title" /></template>
      <template v-if="$slots.description" #description><slot name="description" /></template>
      <template v-if="$slots.actions" #actions><slot name="actions" /></template>
    </PageHeader>

    <StatePanel v-if="$slots.filters" :variant="filtersVariant" class="min-w-0">
      <div class="flex min-w-0 flex-wrap items-center gap-3">
        <slot name="filters" />
      </div>
    </StatePanel>

    <div v-if="$slots.summary" class="min-w-0">
      <slot name="summary" />
    </div>

    <StatePanel v-if="$slots.content" variant="panel" class="min-w-0">
      <slot name="content" />
    </StatePanel>

    <div v-if="$slots.detail" class="min-w-0">
      <slot name="detail" />
    </div>

    <slot />
  </div>
</template>

<script setup>
import PageHeader from '@/design-system/composed/PageHeader.vue';
import StatePanel from '@/design-system/composed/StatePanel.vue';

defineProps({
  title: { type: String, default: '' },
  description: { type: String, default: '' },
  filtersVariant: { type: String, default: 'toolbar' },
});
</script>
