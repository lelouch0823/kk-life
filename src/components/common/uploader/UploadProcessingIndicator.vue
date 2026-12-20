<template>
  <div
    class="flex aspect-square animate-pulse flex-col items-center justify-center rounded-lg border-2 border-dashed border-(--color-info) bg-(--color-info-bg)/40"
  >
    <AppIcon name="spinner" class="size-6 animate-spin text-(--color-info-text)" />
    <span class="mt-1 text-xs font-medium text-(--color-info-text)">{{ status }}</span>
  </div>
</template>

<script setup>
import AppIcon from '@/components/ui/AppIcon.vue';

defineProps({
  status: { type: String, required: true },
});
</script>
