<template>
  <Teleport to="body">
    <div
      class="pointer-events-none fixed top-4 right-4 z-[11000] flex flex-col items-end gap-2.5"
      aria-live="polite"
      aria-atomic="false"
    >
      <transition-group name="kk-toast-stack">
        <div
          v-for="(toast, index) in toasts"
          :key="toast.id"
          class="kk-toast-item pointer-events-auto flex w-full max-w-xs items-center rounded-2xl border border-(--border-color) bg-(--bg-card)/95 px-3.5 py-3 shadow-lg backdrop-blur-md"
          :style="{ '--toast-depth': Math.min(index, 3) }"
          :role="toast.type === 'error' ? 'alert' : 'status'"
        >
          <div
            class="kk-toast-badge inline-flex size-8 shrink-0 items-center justify-center rounded-full"
            :class="{
              'bg-(--color-success-bg) text-(--color-success-text)': toast.type === 'success',
              'bg-(--color-danger-bg) text-(--color-danger-text)': toast.type === 'error',
              'bg-(--color-warning-bg) text-(--color-warning-text)': toast.type === 'warning',
              'bg-(--color-info-bg) text-(--color-info-text)': toast.type === 'info',
            }"
          >
            <AppIcon v-if="toast.type === 'success'" name="check-circle-solid" class="size-5" />
            <AppIcon v-else-if="toast.type === 'error'" name="x-circle-solid" class="size-5" />
            <AppIcon
              v-else-if="toast.type === 'warning'"
              name="exclamation-triangle-solid"
              class="size-5"
            />
            <AppIcon v-else-if="toast.type === 'info'" name="information-circle" class="size-5" />
          </div>
          <div class="ml-3 text-sm leading-snug font-medium text-(--text-main)">{{ toast.message }}</div>
          <button
            type="button"
            class="-m-1 ml-auto inline-flex size-7 shrink-0 items-center justify-center rounded-full bg-transparent text-(--text-muted) transition-colors hover:bg-(--bg-hover) hover:text-(--text-main)"
            @click="removeToast(toast.id)"
          >
            <span class="sr-only">{{ t('common.close') }}</span>
            <AppIcon name="x-mark" class="size-4" />
          </button>
        </div>
      </transition-group>
    </div>
  </Teleport>
</template>

<script setup>
import { useToast } from '@/composables/useToast';
import { useI18n } from '@/composables/useI18n';
import AppIcon from '@/components/ui/AppIcon.vue';

const { toasts, removeToast } = useToast();
const { t } = useI18n();
</script>

<style scoped>
.kk-toast-item {
  transform-origin: top right;
  transition:
    transform 280ms var(--ease-spring-snappy, cubic-bezier(0.34, 1.48, 0.64, 1)),
    box-shadow 220ms ease;
}

.kk-toast-item:hover {
  transform: translateY(-1px) scale(1.01);
}

.kk-toast-badge {
  animation: kk-heart-pop 420ms var(--ease-spring-bouncy, cubic-bezier(0.34, 1.6, 0.64, 1));
}

.kk-toast-stack-enter-active {
  transition:
    transform 380ms var(--ease-spring-snappy, cubic-bezier(0.34, 1.48, 0.64, 1)),
    opacity 240ms ease;
}

.kk-toast-stack-leave-active {
  transition:
    transform 220ms cubic-bezier(0.4, 0, 1, 1),
    opacity 180ms ease;
}

.kk-toast-stack-enter-from {
  opacity: 0;
  transform: translateY(-14px) translateX(24px) scale(0.92);
}

.kk-toast-stack-leave-to {
  opacity: 0;
  transform: translateX(36px) scale(0.94);
}

.kk-toast-stack-move {
  transition: transform 340ms var(--ease-spring-snappy, cubic-bezier(0.34, 1.48, 0.64, 1));
}

@media (prefers-reduced-motion: reduce) {
  .kk-toast-item,
  .kk-toast-badge,
  .kk-toast-stack-enter-active,
  .kk-toast-stack-leave-active,
  .kk-toast-stack-move {
    animation: none !important;
    transition: none !important;
  }
}
</style>
