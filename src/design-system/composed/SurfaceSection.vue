<template>
  <section
    data-surface-section
    :data-surface-variant="variant"
    class="min-w-0 rounded-2xl border border-(--border-color) bg-(--bg-card)"
    :class="sectionClass"
  >
    <header
      v-if="title || $slots.header || $slots.actions"
      data-surface-section-header
      class="flex flex-wrap items-center justify-between gap-3 border-b border-(--border-color) px-4 py-3.5 sm:px-5 sm:py-4"
    >
      <div class="min-w-0 flex-1">
        <slot name="header">
          <h3 class="text-base font-semibold whitespace-nowrap text-(--text-main)">{{ title }}</h3>
          <p v-if="description" class="mt-1 text-sm leading-6 text-(--text-secondary)">
            {{ description }}
          </p>
        </slot>
      </div>
      <div
        v-if="$slots.actions"
        data-surface-section-actions
        class="flex min-w-0 max-w-full flex-wrap items-center gap-2"
      >
        <slot name="actions" />
      </div>
    </header>

    <div data-surface-section-body class="min-w-0 px-4 py-4 sm:px-5" :class="bodyClass">
      <slot />
    </div>
  </section>
</template>

<script setup>
import { computed } from 'vue';

const props = defineProps({
  title: {
    type: String,
    default: '',
  },
  description: {
    type: String,
    default: '',
  },
  variant: {
    type: String,
    default: 'panel',
  },
  bodyClass: {
    type: String,
    default: '',
  },
});

const sectionClass = computed(() => {
  if (props.variant === 'muted') {
    return 'bg-(--bg-muted)/35';
  }

  return 'shadow-card transition-shadow duration-200 hover:shadow-md';
});
</script>
