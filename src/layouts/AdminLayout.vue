<template>
  <div
    class="flex h-[100dvh] min-h-[100dvh] overflow-hidden bg-(--bg-page) pt-[env(safe-area-inset-top,0px)] pr-[env(safe-area-inset-right,0px)] pb-[env(safe-area-inset-bottom,0px)] pl-[env(safe-area-inset-left,0px)] font-sans text-(--text-main) lg:grid lg:grid-cols-[var(--admin-sidebar-track)_minmax(0,1fr)] lg:grid-rows-[minmax(0,1fr)]"
    :style="{ '--admin-sidebar-track': isSidebarCollapsed ? '72px' : 'var(--sidebar-width)' }"
  >
    <!-- Skip-to-content 键盘无障碍跳转链接 -->
    <a
      href="#admin-main-content"
      class="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-[var(--z-toast,300)] focus:rounded-lg focus:bg-(--bg-card) focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-(--text-main) focus:shadow-lg focus:ring-2 focus:ring-(--color-focus-ring,var(--color-primary)) focus:outline-none"
    >
      {{ t('common.skipToContent', '跳至主内容') }}
    </a>

    <!-- 侧边栏 -->
    <Sidebar ref="sidebarRef" @collapse-change="isSidebarCollapsed = $event" />

    <!-- 主内容区 -->
    <main
      id="admin-main-content"
      tabindex="-1"
      class="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden focus:outline-none"
    >
      <Header @open-sidebar="sidebarRef?.openSidebar?.()" />

      <!-- 路由视图（带错误边界）。真实滚动容器在此层，window 不滚动。 -->
      <div ref="scrollContainerRef" class="relative min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
        <AppErrorBoundary
          ref="errorBoundaryRef"
          :reset-key="route.fullPath"
          @back="handleBoundaryBack"
        >
          <router-view v-slot="{ Component, route: currentRoute }">
            <transition name="admin-route-fade">
              <keep-alive :max="10">
                <component :is="Component" :key="currentRoute.path" />
              </keep-alive>
            </transition>
          </router-view>
        </AppErrorBoundary>
      </div>
    </main>
  </div>
</template>

<script setup>
import { ref, watch, nextTick } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from '@/composables/useI18n';
import { getItem } from '@/utils/storage';
import Sidebar from '@/components/layout/Sidebar.vue';
import Header from '@/components/layout/Header.vue';
import AppErrorBoundary from '@/components/common/AppErrorBoundary.vue';

const MAX_SCROLL_HISTORY = 20;
const SIDEBAR_STORAGE_KEY = 'sidebar-collapsed';

const route = useRoute();
const router = useRouter();
const { t } = useI18n();
const sidebarRef = ref(null);
// 首帧同步读取侧栏折叠态，避免刷新时出现 240px → 72px 轨宽跳变
const isSidebarCollapsed = ref(getItem(SIDEBAR_STORAGE_KEY) === 'true');
const scrollContainerRef = ref(null);
const errorBoundaryRef = ref(null);

// 按 route.path 记忆 Keep-Alive 视图的滚动位（受上限约束，防内存增长）
const scrollPositionByPath = new Map();

const saveScrollPosition = (path) => {
  if (!path || !scrollContainerRef.value) return;
  scrollPositionByPath.delete(path);
  scrollPositionByPath.set(path, scrollContainerRef.value.scrollTop);
  while (scrollPositionByPath.size > MAX_SCROLL_HISTORY) {
    const oldest = scrollPositionByPath.keys().next().value;
    if (oldest === undefined) break;
    scrollPositionByPath.delete(oldest);
  }
};

const restoreScrollPosition = (path) => {
  if (!scrollContainerRef.value) return;
  const saved = scrollPositionByPath.get(path);
  scrollContainerRef.value.scrollTop = typeof saved === 'number' ? saved : 0;
};

watch(
  () => route.path,
  async (nextPath, prevPath) => {
    if (prevPath && prevPath !== nextPath) {
      saveScrollPosition(prevPath);
    }
    await nextTick();
    restoreScrollPosition(nextPath);
  }
);

// 当崩溃发生在 /admin/dashboard 本身时，直接触发错误边界子树重建；其他页面跳回仪表盘
const handleBoundaryBack = () => {
  if (route.path === '/admin/dashboard') {
    errorBoundaryRef.value?.recover?.();
  } else {
    void router.push('/admin/dashboard');
  }
};
</script>

<style scoped>
/* 极速无阻塞路由过渡（100ms 仅淡入，取消 500ms out-in 串行等待） */
.admin-route-fade-enter-active {
  transition: opacity 100ms var(--ease-in-out);
}

.admin-route-fade-enter-from {
  opacity: 0;
}

.admin-route-fade-leave-active {
  display: none;
}

@media (prefers-reduced-motion: reduce) {
  .admin-route-fade-enter-active {
    transition: none;
  }
}
</style>
