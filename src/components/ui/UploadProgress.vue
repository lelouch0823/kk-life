<template>
  <Teleport to="body">
    <transition name="slide-up">
      <div
        v-if="hasItems"
        class="ease-spring fixed right-6 bottom-[calc(1.5rem+env(safe-area-inset-bottom))] z-[var(--z-drawer,60)] flex max-h-[500px] w-[min(24rem,calc(100vw-3rem))] flex-col overflow-hidden rounded-2xl border border-(--border-color) bg-(--bg-card)/95 shadow-glass backdrop-blur-md transition-[transform,opacity] duration-300"
        :class="{ 'w-auto rounded-full': isMinimized }"
      >
        <!-- Header -->
        <div
          class="flex items-center justify-between border-b border-(--border-color) bg-(--bg-muted)/50 px-4 py-3 select-none"
        >
          <div class="flex items-center gap-3">
            <!-- Progress Ring or Icon -->
            <div class="relative flex size-8 items-center justify-center">
              <AppIcon
                v-if="isUploading"
                name="spinner"
                class="size-5 animate-spin text-(--color-info-text)"
              />
              <AppIcon v-else name="check" class="size-5 text-(--color-success-text)" />
            </div>

            <div v-if="!isMinimized" class="flex flex-col">
              <span class="text-sm font-semibold text-(--text-main)">
                {{
                  isUploading ? t('upload.uploading', { count: activeCount }) : t('upload.complete')
                }}
              </span>
              <span class="text-xs text-(--text-secondary)">
                <RollingNumber :value="completedCount" /> / <RollingNumber :value="queue.length" />
                {{ t('upload.finished') }}
                <template v-if="isUploading && totalSpeed > 0">
                  · {{ formatSpeed(totalSpeed) }}
                  <template v-if="estimatedTimeRemaining">
                    · {{ t('upload.remaining') }}
                    {{ formatDuration(estimatedTimeRemaining, t) }}
                  </template>
                </template>
              </span>
            </div>
          </div>

          <!-- Controls -->
          <div class="flex items-center gap-1">
            <button
              v-if="!isMinimized"
              type="button"
              class="rounded-lg p-1.5 text-(--text-muted) transition-colors hover:bg-(--bg-hover) hover:text-(--text-main) focus-visible:ring-2 focus-visible:ring-primary/30 focus:outline-none"
              :title="t('upload.minimize')"
              :aria-label="t('upload.minimize')"
              @click.stop="toggleMinimize"
            >
              <AppIcon name="chevron-down" class="size-5" />
            </button>
            <button
              v-else
              type="button"
              class="rounded-full p-2 text-(--text-secondary) transition-colors hover:bg-(--bg-hover) hover:text-(--text-main) focus-visible:ring-2 focus-visible:ring-primary/30 focus:outline-none"
              :title="t('upload.restore')"
              :aria-label="t('upload.restore')"
              @click.stop="toggleMinimize"
            >
              <span class="text-xs font-bold" aria-hidden="true">
                <RollingNumber :value="`${overallProgress}%`" compact />
              </span>
            </button>

            <!-- 重试所有失败 -->
            <button
              v-if="!isMinimized && failedCount > 0"
              type="button"
              class="rounded-lg p-1.5 text-(--text-muted) transition-colors hover:bg-(--color-warning-bg) hover:text-(--color-warning-text) focus-visible:ring-2 focus-visible:ring-primary/30 focus:outline-none"
              :title="t('common.retryAllFailed')"
              :aria-label="t('common.retryAllFailed')"
              @click.stop="retryAllFailed"
            >
              <AppIcon name="arrow-path" class="size-5" />
            </button>

            <button
              v-if="!isMinimized && !isUploading"
              type="button"
              class="rounded-lg p-1.5 text-(--text-muted) transition-colors hover:bg-(--color-info-bg) hover:text-(--color-info-text) focus-visible:ring-2 focus-visible:ring-primary/30 focus:outline-none"
              :title="t('upload.clearCompleted')"
              :aria-label="t('upload.clearCompleted')"
              @click.stop="clearCompleted"
            >
              <AppIcon name="check" class="size-5" />
            </button>
            <button
              v-if="!isMinimized"
              type="button"
              class="rounded-lg p-1.5 text-(--text-muted) transition-colors hover:bg-(--color-danger-bg) hover:text-(--color-danger-text) focus-visible:ring-2 focus-visible:ring-primary/30 focus:outline-none"
              :title="t('common.clearAll')"
              :aria-label="t('common.clearAll')"
              @click.stop="clearAll"
            >
              <AppIcon name="x-mark" class="size-5" />
            </button>
          </div>
        </div>

        <!-- File List（使用 CSS Grid grid-template-rows 过渡替代 max-height） -->
        <div class="upload-expand-grid" :class="{ 'is-open': !isMinimized }">
          <div class="min-h-0 overflow-hidden">
            <div v-if="!isMinimized" class="max-h-[300px] overflow-y-auto bg-(--bg-page)/50">
              <transition-group name="list" tag="ul" class="space-y-2 p-2">
                <li
                  v-for="item in queue"
                  :key="item.id"
                  class="group relative flex items-center gap-3 overflow-hidden rounded-xl border border-(--border-color) bg-(--bg-card) p-3 shadow-card transition-colors hover:bg-(--bg-hover)"
                >
                  <!-- Icon -->
                  <div
                    class="flex size-10 shrink-0 items-center justify-center rounded-lg bg-(--bg-muted) text-xs font-bold text-(--text-secondary) uppercase"
                  >
                    {{ getFileExt(item.name) }}
                  </div>

                  <!-- Info -->
                  <div class="min-w-0 flex-1">
                    <div class="mb-1 flex items-center justify-between">
                      <h4
                        class="truncate pr-2 text-sm font-medium text-(--text-main)"
                        :title="item.name"
                      >
                        {{ item.name }}
                      </h4>
                      <span
                        class="shrink-0 font-mono text-xs font-medium"
                        :class="getStatusColor(item.status)"
                      >
                        {{ getStatusText(item) }}
                      </span>
                    </div>
                    <div class="h-1.5 w-full overflow-hidden rounded-full bg-(--bg-muted)">
                      <div
                        class="h-full rounded-full transition-[width] duration-300 ease-out"
                        :class="getProgressBarClass(item.status)"
                        :style="{ width: `${item.progress}%` }"
                      ></div>
                    </div>
                  </div>

                  <!-- Action Button -->
                  <button
                    v-if="item.status === 'error'"
                    type="button"
                    class="rounded-full border border-(--border-color) bg-(--bg-card) p-1.5 text-(--color-warning-text) shadow-sm transition-colors hover:bg-(--color-warning-bg) focus-visible:ring-2 focus-visible:ring-primary/30 focus:outline-none"
                    :title="t('upload.retry')"
                    :aria-label="t('upload.retry')"
                    @click="retryFile(item.id)"
                  >
                    <AppIcon name="arrow-path" class="size-4" />
                  </button>
                  <button
                    v-else-if="item.status !== 'success'"
                    type="button"
                    class="absolute top-1/2 right-2 -translate-y-1/2 rounded-full border border-(--border-color) bg-(--bg-card) p-1.5 text-(--text-muted) opacity-0 shadow-sm transition-opacity group-hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-primary/30 focus:outline-none max-lg:opacity-100 hover:bg-(--color-danger-bg) hover:text-(--color-danger-text)"
                    :title="t('upload.remove')"
                    :aria-label="t('upload.remove')"
                    @click="removeFile(item.id)"
                  >
                    <AppIcon name="x-mark" class="size-4" aria-hidden="true" />
                  </button>
                </li>
              </transition-group>
            </div>
          </div>
        </div>
      </div>
    </transition>
  </Teleport>
</template>

<script setup>
import { computed } from 'vue';
import { useUploadQueue } from '@/composables/useUploadQueue';
import { useI18n } from '@/composables/useI18n';
import { formatDuration } from '@/utils/formatters';
import AppIcon from '@/components/ui/AppIcon.vue';
import RollingNumber from '@/components/ui/RollingNumber.vue';

const { t } = useI18n();

const {
  queue,
  isUploading,
  hasItems,
  activeCount,
  completedCount,
  overallProgress,
  isMinimized,
  totalSpeed,
  estimatedTimeRemaining,
  removeFile,
  retryFile,
  retryAllFailed,
  clearCompleted,
  clearAll,
} = useUploadQueue();

const failedCount = computed(() => queue.value.filter((item) => item.status === 'error').length);

const toggleMinimize = () => {
  isMinimized.value = !isMinimized.value;
};

const getFileExt = (name) => {
  const safe = String(name || '');
  const dotIdx = safe.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === safe.length - 1) return 'FILE';
  return safe.slice(dotIdx + 1, dotIdx + 5).toUpperCase();
};

const getStatusColor = (status) => {
  switch (status) {
    case 'uploading':
      return 'text-(--color-info-text)';
    case 'success':
      return 'text-(--color-success-text)';
    case 'error':
      return 'text-(--color-danger-text)';
    default:
      return 'text-(--text-muted)';
  }
};

const getProgressBarClass = (status) => {
  switch (status) {
    case 'uploading':
      return 'bg-info';
    case 'success':
      return 'bg-success';
    case 'error':
      return 'bg-danger';
    default:
      return 'bg-(--border-color)';
  }
};

const getStatusText = (item) => {
  if (item.status === 'uploading') {
    if (item.speed > 0) {
      return `${item.progress}% · ${formatSpeed(item.speed)}`;
    }
    return `${item.progress}%`;
  }
  if (item.status === 'success') return t('upload.done');
  if (item.status === 'error') return item.error || t('common.failed');
  return t('upload.waiting');
};

const formatSpeed = (bytesPerSecond) => {
  if (bytesPerSecond < 1024) return `${bytesPerSecond} B/s`;
  if (bytesPerSecond < 1024 * 1024) return `${(bytesPerSecond / 1024).toFixed(1)} KB/s`;
  return `${(bytesPerSecond / 1024 / 1024).toFixed(1)} MB/s`;
};
</script>

<style scoped>
.ease-spring {
  transition-timing-function: cubic-bezier(0.34, 1.56, 0.64, 1);
}

.upload-expand-grid {
  display: grid;
  grid-template-rows: 0fr;
  transition: grid-template-rows 240ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1));
}

.upload-expand-grid.is-open {
  grid-template-rows: 1fr;
}

.slide-up-enter-active,
.slide-up-leave-active {
  transition:
    transform 0.32s cubic-bezier(0.34, 1.56, 0.64, 1),
    opacity 0.24s ease;
}
.slide-up-enter-from,
.slide-up-leave-to {
  opacity: 0;
  transform: translateY(20px) scale(0.95);
}

.list-move,
.list-enter-active,
.list-leave-active {
  transition:
    transform 0.32s cubic-bezier(0.34, 1.56, 0.64, 1),
    opacity 0.24s ease;
}
.list-enter-from,
.list-leave-to {
  opacity: 0;
  transform: translateX(20px);
}
.list-leave-active {
  position: absolute;
  right: 12px;
  left: 12px;
}

@media (prefers-reduced-motion: reduce) {
  .upload-expand-grid,
  .slide-up-enter-active,
  .slide-up-leave-active,
  .list-move,
  .list-enter-active,
  .list-leave-active {
    transition: none !important;
  }
}
</style>
