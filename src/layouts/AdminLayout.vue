<template>
  <div
    class="flex h-[100dvh] min-h-[100dvh] overflow-hidden bg-(--bg-page) font-sans text-(--text-main)"
  >
    <!-- 侧边栏 -->
    <Sidebar ref="sidebarRef" />

    <!-- 主内容区 -->
    <main class="relative flex flex-1 flex-col overflow-hidden">
      <Header @open-sidebar="sidebarRef?.openSidebar?.()" />

      <!-- 路由视图（带错误边界）。真实滚动容器在此层，window 不滚动：
           在旧页面离场动画完成后（@after-leave）才同步复位/恢复目标页滚动位，
           彻底消除离场页面突然跳回顶部再淡出的视觉闪动。 -->
      <div ref="scrollContainerRef" class="relative flex-1 overflow-y-auto p-4 sm:p-6">
        <AppErrorBoundary
          ref="errorBoundaryRef"
          :reset-key="route.fullPath"
          @back="handleBoundaryBack"
        >
          <router-view v-slot="{ Component, route: currentRoute }">
            <!-- key 必须用 path 而非 fullPath：页面以 query 驱动状态，避免任意 query 变体重建 Keep-Alive 实例 -->
            <transition name="slide-up" mode="out-in" @after-leave="handleAfterLeave">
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
import Sidebar from '@/components/layout/Sidebar.vue';
import Header from '@/components/layout/Header.vue';
import AppErrorBoundary from '@/components/common/AppErrorBoundary.vue';

const MAX_SCROLL_HISTORY = 20;

const route = useRoute();
const router = useRouter();
const sidebarRef = ref(null);
const scrollContainerRef = ref(null);
const errorBoundaryRef = ref(null);

// 按 route.path 记忆 Keep-Alive 视图的滚动位（受上限约束，防内存增长）
const scrollPositionByPath = new Map();
let pendingTargetPath = route.path;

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
  (nextPath, prevPath) => {
    if (prevPath && prevPath !== nextPath) {
      saveScrollPosition(prevPath);
    }
    pendingTargetPath = nextPath;
  }
);

// 仅在旧页面离场过渡彻底完成后恢复/归零滚动位，避免离场途中画面跳动
const handleAfterLeave = async () => {
  await nextTick();
  restoreScrollPosition(pendingTargetPath);
};

// 当崩溃发生在 /admin/dashboard 本身时，直接触发错误边界子树重建；其他页面跳回仪表盘
const handleBoundaryBack = () => {
  if (route.path === '/admin/dashboard') {
    errorBoundaryRef.value?.recover?.();
  } else {
    void router.push('/admin/dashboard');
  }
};
</script>
