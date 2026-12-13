<template>
  <div class="min-w-0 space-y-6">
    <PageHeader :title="title" :description="description">
      <template v-if="$slots.title" #title><slot name="title" /></template>
      <template v-if="$slots.description" #description><slot name="description" /></template>
      <template v-if="$slots.actions" #actions><slot name="actions" /></template>
    </PageHeader>
    <div class="grid min-w-0 gap-6 xl:grid-cols-12">
      <div class="min-w-0 space-y-6" :class="$slots.aside ? 'xl:col-span-8' : 'xl:col-span-12'">
        <slot />
      </div>
      <aside v-if="$slots.aside" class="min-w-0 space-y-6 xl:col-span-4">
        <slot name="aside" />
      </aside>
    </div>
  </div>
</template>

<script setup>
import PageHeader from '@/design-system/composed/PageHeader.vue';

defineProps({
  title: { type: String, default: '' },
  description: { type: String, default: '' },
});
</script>
