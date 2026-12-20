<template>
  <Teleport to="body">
    <Transition
      enter-active-class="transition-[transform,opacity] duration-250 ease-out-expo motion-reduce:transition-none"
      enter-from-class="transform translate-y-3 opacity-0 motion-reduce:translate-y-0"
      enter-to-class="transform translate-y-0 opacity-100"
      leave-active-class="transition-[transform,opacity] duration-150 ease-out-expo motion-reduce:transition-none"
      leave-from-class="transform translate-y-0 opacity-100"
      leave-to-class="transform translate-y-2 opacity-0 motion-reduce:translate-y-0"
    >
      <div
        v-if="visible"
        role="region"
        :aria-label="resolvedAriaLabel"
        class="fixed bottom-[calc(1.5rem+env(safe-area-inset-bottom))] left-1/2 z-[var(--z-floating,40)] flex max-w-[calc(100vw-2rem)] -translate-x-1/2 flex-wrap items-center justify-center gap-3 rounded-2xl border border-(--border-color) bg-(--bg-card)/95 px-4 py-3 shadow-2xl backdrop-blur-xl sm:gap-4 sm:px-6"
      >
        <div class="flex items-center gap-3">
          <slot name="summary" />
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <slot />
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<script setup>
import { computed } from 'vue';
import { useI18n } from '@/composables/useI18n';

const { t } = useI18n();

const props = defineProps({
  visible: {
    type: Boolean,
    default: false,
  },
  ariaLabel: {
    type: String,
    default: '',
  },
});

const resolvedAriaLabel = computed(() => props.ariaLabel || t('common.actions', '操作'));
</script>
