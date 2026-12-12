<template>
  <Transition name="fade">
    <div
      v-if="visible"
      role="status"
      aria-live="polite"
      data-testid="route-loading-pill"
      class="pointer-events-none fixed top-4 left-1/2 z-[90] flex -translate-x-1/2 items-center gap-2.5 rounded-full border border-(--border-hover,var(--border-color)) bg-(--bg-card)/92 px-3.5 py-1.5 text-xs font-medium text-(--text-main) shadow-md backdrop-blur-md"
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
import { useRoute } from 'vue-router';
import { useI18n } from '@/composables/useI18n';
import router from '@/router';

const SHOW_DELAY_MS = 260;

const route = useRoute();
const { t } = useI18n();
const visible = ref(false);
let delayTimer = null;

const clearPendingTimer = () => {
  if (delayTimer) {
    clearTimeout(delayTimer);
    delayTimer = null;
  }
};

const startNavigationFeedback = () => {
  clearPendingTimer();
  delayTimer = setTimeout(() => {
    visible.value = true;
  }, SHOW_DELAY_MS);
};

const finishNavigationFeedback = () => {
  clearPendingTimer();
  visible.value = false;
};

const removeBeforeEach = router.beforeEach((to, from) => {
  if (to.path === from.path) return;
  startNavigationFeedback();
});
const removeAfterEach = router.afterEach(finishNavigationFeedback);
const removeOnError = router.onError(finishNavigationFeedback);

onUnmounted(() => {
  clearPendingTimer();
  removeBeforeEach();
  removeAfterEach();
  removeOnError();
});

const label = computed(() =>
  route.path.startsWith('/sales')
    ? t('loadingStage.routeSales', '正在切换图鉴页面')
    : t('loadingStage.routeAdmin', '正在载入页面')
);
</script>
