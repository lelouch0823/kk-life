<template>
  <Teleport to="body">
    <div
      ref="containerRef"
      role="region"
      :aria-label="t('header.notifications', '通知')"
      class="pointer-events-none fixed inset-x-3 top-[calc(env(safe-area-inset-top,0px)+3.25rem)] z-[var(--z-toast,300)] flex flex-col items-center gap-2 sm:inset-x-auto sm:top-4 sm:right-4 sm:items-end sm:gap-2.5"
    >
      <transition-group name="kk-toast-stack">
        <div
          v-for="(toast, index) in toasts"
          :key="toast.id"
          class="kk-toast-item pointer-events-auto flex w-fit max-w-full items-center rounded-[22px] border border-(--toast-pill-border) bg-(--toast-pill-bg) py-2 pr-2.5 pl-2.5 text-(--toast-pill-ink) backdrop-blur-md sm:w-full sm:max-w-xs sm:rounded-2xl sm:border-(--border-color) sm:bg-(--bg-card)/95 sm:px-3.5 sm:py-3 sm:text-(--text-main) sm:shadow-lg"
          :role="resolveToastRole(toast.type)"
          @mouseenter="pauseToast(toast.id)"
          @mouseleave="resumeToast(toast.id)"
          @focusin="pauseToast(toast.id)"
          @focusout="resumeToast(toast.id)"
        >
          <div
            class="kk-toast-badge inline-flex size-5 shrink-0 items-center justify-center rounded-full sm:size-8"
            :class="{
              'kk-toast-badge--success bg-(--toast-pill-success-bg) text-(--toast-pill-badge-ink) sm:bg-(--color-success-bg) sm:text-(--color-success-text)':
                toast.type === 'success',
              'bg-(--toast-pill-error-bg) text-(--toast-pill-badge-ink) sm:bg-(--color-danger-bg) sm:text-(--color-danger-text)':
                toast.type === 'error',
              'bg-(--toast-pill-warning-bg) text-(--toast-pill-badge-ink) sm:bg-(--color-warning-bg) sm:text-(--color-warning-text)':
                toast.type === 'warning',
              'bg-(--toast-pill-info-bg) text-(--toast-pill-badge-ink) sm:bg-(--color-info-bg) sm:text-(--color-info-text)':
                toast.type === 'info',
            }"
          >
            <!-- 移动端灵动岛胶囊紧凑图标 -->
            <AppIcon
              v-if="toast.type === 'success'"
              name="check"
              class="size-3 stroke-[2.75] sm:hidden"
            />
            <AppIcon
              v-else-if="toast.type === 'error'"
              name="x-mark"
              class="size-3 stroke-[2.75] sm:hidden"
            />
            <AppIcon
              v-else-if="toast.type === 'warning'"
              name="exclamation-triangle"
              class="size-3 sm:hidden"
            />
            <AppIcon v-else name="information-circle" class="size-3.5 sm:hidden" />

            <!-- 桌面端卡片语义图标 -->
            <AppIcon
              v-if="toast.type === 'success'"
              name="check-circle-solid"
              class="hidden size-5 sm:block"
            />
            <AppIcon
              v-else-if="toast.type === 'error'"
              name="x-circle-solid"
              class="hidden size-5 sm:block"
            />
            <AppIcon
              v-else-if="toast.type === 'warning'"
              name="exclamation-triangle-solid"
              class="hidden size-5 sm:block"
            />
            <AppIcon v-else name="information-circle" class="hidden size-5 sm:block" />
          </div>

          <div
            class="min-w-0 px-2 text-[13px] leading-snug font-semibold break-words text-(--toast-pill-ink) sm:mr-2 sm:ml-3 sm:flex-1 sm:px-0 sm:text-sm sm:font-medium sm:text-(--text-main)"
          >
            {{ toast.message }}
          </div>

          <!-- 视觉保持紧凑，同时通过伪元素扩展移动端 >=44px 触控热区 -->
          <button
            type="button"
            data-toast-close
            :title="t('common.close')"
            class="relative ml-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-full bg-transparent text-(--toast-pill-muted) transition-colors after:absolute after:-inset-2 after:content-[''] hover:bg-(--toast-pill-hover) hover:text-(--toast-pill-ink) focus-visible:ring-2 focus-visible:ring-primary/50 focus-visible:outline-none sm:-m-1 sm:ml-auto sm:size-7 sm:text-(--text-muted) sm:after:inset-0 sm:hover:bg-(--bg-hover) sm:hover:text-(--text-main)"
            @click="handleDismiss(toast.id, index)"
          >
            <span class="sr-only">{{ t('common.close') }}</span>
            <AppIcon name="x-mark" class="size-3.5 sm:size-4" />
          </button>
        </div>
      </transition-group>
    </div>
  </Teleport>
</template>

<script setup>
import { nextTick, ref, watch } from 'vue';
import { useToast } from '@/composables/useToast';
import { useI18n } from '@/composables/useI18n';
import AppIcon from '@/components/ui/AppIcon.vue';

const { toasts, removeToast, pauseToast, resumeToast } = useToast();
const { t } = useI18n();
const containerRef = ref(null);
const announcedIds = new Set();

const supportsAriaNotify = () =>
  typeof document !== 'undefined' && typeof document.ariaNotify === 'function';

// 支持原生 document.ariaNotify 时仅由 ariaNotify 播报（置 neutral role="group"），
// 不支持时由项级 role="alert"/"status" 承担 live region，彻底消除双重/三重读屏播报
const resolveToastRole = (type) => {
  if (supportsAriaNotify()) return 'group';
  return type === 'error' ? 'alert' : 'status';
};

watch(
  () => toasts.value.map((item) => item.id),
  () => {
    const activeIds = new Set(toasts.value.map((item) => item.id));
    for (const oldId of announcedIds) {
      if (!activeIds.has(oldId)) announcedIds.delete(oldId);
    }

    if (!supportsAriaNotify()) {
      return;
    }

    for (const item of toasts.value) {
      if (announcedIds.has(item.id)) continue;
      announcedIds.add(item.id);
      try {
        document.ariaNotify(String(item.message || ''), {
          priority: item.type === 'error' ? 'high' : 'normal',
        });
      } catch {
        // 忽略异常环境调用失败
      }
    }
  },
  { immediate: true }
);

const handleDismiss = async (id, index) => {
  const wasFocusedInContainer =
    typeof document !== 'undefined' && containerRef.value?.contains(document.activeElement);
  removeToast(id);

  if (!wasFocusedInContainer) return;
  await nextTick();
  const remainingCloseButtons = containerRef.value?.querySelectorAll('[data-toast-close]');
  if (!remainingCloseButtons || remainingCloseButtons.length === 0) return;
  const targetIndex = Math.min(index, remainingCloseButtons.length - 1);
  remainingCloseButtons[targetIndex]?.focus?.();
};
</script>

<style scoped>
.kk-toast-item {
  transform-origin: top center;
  transition:
    transform 280ms var(--ease-spring-snappy, cubic-bezier(0.34, 1.48, 0.64, 1)),
    box-shadow 220ms ease;
}

@media (hover: hover) {
  .kk-toast-item:hover {
    transform: translateY(-1px) scale(1.01);
  }
}

@media (prefers-reduced-motion: no-preference) {
  .kk-toast-badge {
    animation: kk-heart-pop 380ms var(--ease-spring-bouncy, cubic-bezier(0.34, 1.6, 0.64, 1));
  }
}

.kk-toast-stack-enter-active {
  transition:
    transform 380ms var(--ease-spring-snappy, cubic-bezier(0.34, 1.48, 0.64, 1)),
    opacity 200ms ease;
}

.kk-toast-stack-leave-active {
  transition:
    transform 180ms cubic-bezier(0.4, 0, 1, 1),
    opacity 150ms ease;
}

.kk-toast-stack-enter-from {
  opacity: 0;
  transform: translateY(-10px) scale(0.84);
}

.kk-toast-stack-leave-to {
  opacity: 0;
  transform: translateY(-8px) scale(0.9);
}

.kk-toast-stack-move {
  transition: transform 300ms var(--ease-spring-snappy, cubic-bezier(0.34, 1.48, 0.64, 1));
}

@media (max-width: 639.98px) {
  .kk-toast-item {
    box-shadow: var(--toast-pill-shadow);
  }
}

@media (min-width: 640px) {
  .kk-toast-item {
    transform-origin: top right;
  }

  .kk-toast-stack-enter-from {
    opacity: 0;
    transform: translateY(-14px) translateX(24px) scale(0.92);
  }

  .kk-toast-stack-leave-to {
    opacity: 0;
    transform: translateX(36px) scale(0.94);
  }
}

@media (prefers-reduced-motion: reduce) {
  .kk-toast-item,
  .kk-toast-badge,
  .kk-toast-stack-enter-active,
  .kk-toast-stack-leave-active,
  .kk-toast-stack-move {
    animation: none;
    transition: opacity 120ms ease;
  }

  .kk-toast-stack-enter-from,
  .kk-toast-stack-leave-to {
    transform: none;
  }
}
</style>
