<template>
  <div
    class="min-w-0 overflow-hidden rounded-2xl border border-(--border-color) bg-(--bg-card) shadow-card transition-shadow hover:shadow-md"
  >
    <div
      v-if="!hideHeader"
      class="border-b border-(--border-color) bg-(--bg-muted) px-4 py-3.5 sm:px-6 sm:py-4"
    >
      <div class="flex flex-wrap items-center gap-3">
        <div
          v-if="icon"
          class="flex size-10 shrink-0 items-center justify-center rounded-lg bg-(--color-primary-bg) text-(--color-primary-text)"
        >
          <AppIcon :name="icon" class="size-5" />
        </div>
        <div class="min-w-0 flex-1">
          <h3 class="text-base font-semibold text-(--text-main)">{{ title }}</h3>
          <p v-if="description" class="text-secondary text-sm">{{ description }}</p>
        </div>
        <div v-if="$slots.action" class="shrink-0 sm:ml-auto">
          <slot name="action" />
        </div>
      </div>
    </div>
    <div
      v-else-if="$slots.action"
      class="flex justify-end border-b border-(--border-color) px-4 py-3 sm:px-6"
    >
      <slot name="action" />
    </div>
    <div class="min-w-0 p-4 sm:p-6">
      <slot />
    </div>
    <div
      v-if="$slots.footer"
      class="border-t border-(--border-color) bg-(--bg-muted) px-4 py-3.5 sm:px-6 sm:py-4"
    >
      <slot name="footer" />
    </div>
  </div>
</template>

<script setup>
import AppIcon from '@/components/ui/AppIcon.vue';

defineProps({
  title: {
    type: String,
    required: true,
  },
  description: {
    type: String,
    default: '',
  },
  icon: {
    type: [String, Object],
    default: null,
  },
  hideHeader: {
    type: Boolean,
    default: false,
  },
});
</script>
