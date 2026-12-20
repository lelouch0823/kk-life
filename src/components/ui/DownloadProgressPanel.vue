<template>
  <Teleport to="body">
    <Transition name="slide-up">
      <section
        v-if="hasTasks"
        data-testid="download-progress-panel"
        :aria-label="t('common.download', '下载')"
        class="fixed z-[var(--z-drawer,65)] flex flex-col gap-2.5 transition-[bottom,transform,opacity] duration-300"
        :class="panelPositionClass"
        :style="panelOffsetStyle"
      >
        <!-- 仅在阶段/终态变化时通过独立 live region 播报，避免高频进度数字刷屏读屏器 -->
        <p class="sr-only" role="status" aria-live="polite">
          {{ statusAnnouncement }}
        </p>

        <article
          v-for="task in tasks"
          :key="task.id"
          data-testid="download-progress-card"
          class="relative overflow-hidden rounded-2xl border border-(--border-hover,var(--border-color)) bg-(--bg-card)/95 p-3.5 shadow-xl backdrop-blur-md"
        >
          <div class="flex items-center gap-3">
            <!-- 原生 <progress> 纯 CSS 环形进度（0 内联 SVG） -->
            <div class="relative grid size-11 shrink-0 place-items-center">
              <progress
                class="kk-progress-ring"
                :class="{
                  'is-indeterminate': task.indeterminate && task.status === 'active',
                  'is-done': task.status === 'done',
                  'is-error': task.status === 'error',
                }"
                :value="task.indeterminate && task.status === 'active' ? undefined : task.progress"
                max="100"
                :aria-label="task.title"
                :aria-valuetext="`${task.progress}%`"
                :style="{ '--kk-ring-progress': task.progress }"
              />
              <div
                class="pointer-events-none absolute inset-0 flex items-center justify-center"
                aria-hidden="true"
              >
                <AppIcon
                  v-if="task.status === 'done'"
                  name="check"
                  class="kk-check-pop size-4 text-(--color-success-text)"
                />
                <AppIcon
                  v-else-if="task.status === 'error'"
                  name="exclamation-circle"
                  class="size-4 text-(--color-danger-text)"
                />
                <AppIcon
                  v-else
                  name="arrow-down-tray"
                  class="kk-dl-arrow-bob size-4 text-(--text-main)"
                />
              </div>
            </div>

            <!-- 文本、阶段徽章与光泽进度轨 -->
            <div class="min-w-0 flex-1">
              <div class="flex items-baseline justify-between gap-2">
                <p class="truncate text-sm font-medium text-(--text-main)">
                  {{ task.title }}
                </p>
                <div class="flex shrink-0 items-center gap-1.5">
                  <span
                    class="font-mono text-xs font-semibold tabular-nums"
                    :class="
                      task.status === 'done'
                        ? 'text-(--color-success-text)'
                        : task.status === 'error'
                          ? 'text-(--color-danger-text)'
                          : 'text-(--color-accent-deep,var(--color-primary-text))'
                    "
                  >
                    <template v-if="task.indeterminate && task.status === 'active'">···</template>
                    <RollingNumber v-else :value="`${task.progress}%`" compact />
                  </span>
                  <AppButton
                    variant="ghost"
                    icon-only
                    shape="circle"
                    size="sm"
                    :aria-label="t('downloadTask.dismiss', '关闭下载提示')"
                    class="size-7 text-(--text-muted) after:absolute after:-inset-2 after:content-['']"
                    @click="dismissDownloadTask(task.id)"
                  >
                    <template #icon-left>
                      <AppIcon name="x-mark" class="size-3.5" />
                    </template>
                  </AppButton>
                </div>
              </div>

              <div
                class="mt-0.5 flex items-center justify-between gap-2 text-xs text-(--text-muted)"
              >
                <span class="truncate font-mono text-[11px]">{{ task.subtitle }}</span>
                <span
                  class="shrink-0 rounded-md px-1.5 py-0.5 text-[11px] font-medium"
                  :class="getStageBadgeClass(task)"
                >
                  {{ getStageLabel(task) }}
                </span>
              </div>

              <!-- 光泽流光进度轨 -->
              <div class="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-(--bg-muted)">
                <div
                  class="kk-progress-fill h-full w-full rounded-full"
                  :class="{
                    'is-done': task.status === 'done',
                    'is-error': task.status === 'error',
                  }"
                  :style="{
                    transform: `scaleX(${(task.indeterminate && task.status === 'active' ? 68 : Math.min(100, Math.max(task.progress, 4))) / 100})`,
                  }"
                />
              </div>
            </div>
          </div>

          <!-- 三阶段微步骤指示 -->
          <div
            class="mt-2.5 grid grid-cols-3 gap-1.5 border-t border-(--border-subtle,var(--border-color)) pt-2 text-[11px]"
          >
            <div
              v-for="(stepLabel, idx) in getStepLabels(task)"
              :key="stepLabel"
              class="flex items-center gap-1.5 truncate transition-colors"
              :class="getStepClass(task, idx + 1)"
            >
              <span class="size-1.5 shrink-0 rounded-full bg-current" />
              <span class="truncate">{{ stepLabel }}</span>
            </div>
          </div>
        </article>
      </section>
    </Transition>
  </Teleport>
</template>

<script setup>
import { computed } from 'vue';
import { useRoute } from 'vue-router';
import { useI18n } from '@/composables/useI18n';
import { useDownloadProgress } from '@/composables/useDownloadProgress';
import { useUploadQueue } from '@/composables/useUploadQueue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import RollingNumber from '@/components/ui/RollingNumber.vue';

const route = useRoute();
const { t } = useI18n();
const { tasks, hasTasks, dismissDownloadTask } = useDownloadProgress();
const { hasItems: hasUploadItems } = useUploadQueue();

const isSalesRoute = computed(() => route.path.startsWith('/sales'));

const panelPositionClass = computed(() => {
  if (isSalesRoute.value) {
    return 'right-4 left-4 mx-auto w-[min(23rem,calc(100vw-2rem))] sm:right-6 sm:left-auto sm:mx-0';
  }
  return 'right-4 left-4 w-[min(23rem,calc(100vw-2rem))] sm:right-6 sm:left-auto';
});

const panelOffsetStyle = computed(() => {
  if (isSalesRoute.value) {
    return { bottom: 'calc(5.25rem + env(safe-area-inset-bottom))' };
  }
  // 管理端若同时存在上传浮窗则自动上移避让
  return {
    bottom: hasUploadItems.value
      ? 'calc(5.5rem + env(safe-area-inset-bottom))'
      : 'calc(1.5rem + env(safe-area-inset-bottom))',
  };
});

const getStageLabel = (task) => {
  if (task.status === 'done') return t('downloadTask.done', '已完成');
  if (task.status === 'error') return t('downloadTask.error', '失败');
  if (task.stage === 'preparing') return t('downloadTask.preparing', '准备中');
  if (task.stage === 'packaging') return t('downloadTask.packaging', '打包中');
  return task.kind === 'excel'
    ? t('downloadTask.generating', '生成中')
    : t('downloadTask.fetching', '拉取中');
};

// 仅拼接任务标题与阶段名（不包含高频 progress 百分比），避免屏幕阅读器持续被打断
const statusAnnouncement = computed(() => {
  const latest = tasks.value[tasks.value.length - 1];
  if (!latest) return '';
  return `${latest.title}：${getStageLabel(latest)}`;
});

const getStageBadgeClass = (task) => {
  if (task.status === 'done') return 'bg-(--color-success-bg) text-(--color-success-text)';
  if (task.status === 'error') return 'bg-(--color-danger-bg) text-(--color-danger-text)';
  return 'bg-(--color-accent-soft,var(--bg-muted)) text-(--color-accent-deep,var(--text-main))';
};

const getStepLabels = (task) => {
  if (task.kind === 'excel') {
    return [
      t('downloadTask.stepQuery', '汇总数据'),
      t('downloadTask.stepBuild', '生成文件'),
      t('downloadTask.stepSave', '触发保存'),
    ];
  }
  return [
    t('downloadTask.stepFetch', '拉取素材'),
    t('downloadTask.stepPackage', '封装打包'),
    t('downloadTask.stepSave', '触发保存'),
  ];
};

const resolveStepIndex = (task) => {
  if (task.status === 'done') return 4;
  if (task.stage === 'packaging') return 2;
  return 1;
};

const getStepClass = (task, stepNumber) => {
  if (task.status === 'error') {
    return stepNumber === resolveStepIndex(task)
      ? 'font-medium text-(--color-danger-text)'
      : 'text-(--text-muted)';
  }
  const current = resolveStepIndex(task);
  if (stepNumber < current) return 'font-medium text-(--color-success-text)';
  if (stepNumber === current) {
    return 'font-medium text-(--color-accent-deep,var(--color-primary-text))';
  }
  return 'text-(--text-muted)';
};
</script>
