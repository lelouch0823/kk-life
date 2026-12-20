<template>
  <Transition name="fade">
    <div
      v-if="visible"
      role="status"
      aria-live="polite"
      data-testid="route-loading-pill"
      class="pointer-events-none fixed top-4 left-1/2 z-[var(--z-banner,250)] flex -translate-x-1/2 items-center gap-2.5 rounded-full border border-(--border-hover,var(--border-color)) bg-(--bg-card)/92 px-3.5 py-1.5 text-xs font-medium text-(--text-main) shadow-md backdrop-blur-md"
      style="margin-top: env(safe-area-inset-top)"
    >
      <span class="kk-rhythm-bars" aria-hidden="true">
        <span />
        <span />
        <span />
      </span>
      <span>{{ label }}</span>
    </div>
  </Transition>
</template>

<script setup>
import { computed, onUnmounted, ref } from 'vue';
import { useI18n } from '@/composables/useI18n';
import router from '@/router';

const SHOW_DELAY_MS = 260;
// 最大驻留兜底时间，防止极端导航中断场景胶囊永驻
const MAX_STUCK_MS = 15000;

const { t } = useI18n();
const visible = ref(false);
const pendingTargetPath = ref('');
let delayTimer = null;
let stuckGuardTimer = null;

const clearPendingTimers = () => {
  if (delayTimer) {
    clearTimeout(delayTimer);
    delayTimer = null;
  }
  if (stuckGuardTimer) {
    clearTimeout(stuckGuardTimer);
    stuckGuardTimer = null;
  }
};

const finishNavigationFeedback = () => {
  clearPendingTimers();
  visible.value = false;
  pendingTargetPath.value = '';
};

const startNavigationFeedback = (targetPath) => {
  clearPendingTimers();
  pendingTargetPath.value = String(targetPath || '');
  delayTimer = setTimeout(() => {
    delayTimer = null;
    visible.value = true;
    stuckGuardTimer = setTimeout(() => {
      finishNavigationFeedback();
    }, MAX_STUCK_MS);
  }, SHOW_DELAY_MS);
};

const removeBeforeEach = router.beforeEach((to, from) => {
  if (to.path === from.path) return;
  const isSalesTransition =
    typeof document !== 'undefined' &&
    document.documentElement?.hasAttribute('data-sales-transition');
  if (isSalesTransition) {
    finishNavigationFeedback();
    return;
  }
  startNavigationFeedback(to.path);
});
// Vue Router 4 在导航成功、重定向或被守卫取消（failure）时均触发 afterEach，统一在此清状态
const removeAfterEach = router.afterEach(finishNavigationFeedback);
const removeOnError = router.onError(finishNavigationFeedback);

onUnmounted(() => {
  finishNavigationFeedback();
  removeBeforeEach();
  removeAfterEach();
  removeOnError();
});

// 读取目标路由 to.path 而非旧 route.path，确保跨门户切页文案与目的地一致
const label = computed(() =>
  pendingTargetPath.value.startsWith('/sales')
    ? t('loadingStage.routeSales', '正在切换图鉴页面')
    : t('loadingStage.routeAdmin', '正在载入页面')
);
</script>
