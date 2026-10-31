<template>
  <div
    class="flex h-[100dvh] min-h-[100dvh] overflow-hidden bg-(--bg-page) font-sans text-(--text-main)"
  >
    <!-- 侧边栏 -->
    <Sidebar ref="sidebarRef" />

    <!-- 主内容区 -->
    <main class="relative flex flex-1 flex-col overflow-hidden">
      <Header @open-sidebar="sidebarRef?.openSidebar?.()" />

      <!-- 路由视图（带错误边界）。真实滚动容器在此层，window 不滚动，
           因此 router 的 scrollBehavior 永远作用不到；切换路由时手动归零，
           避免上个列表页的滚动位置泄漏到新页面 -->
      <div ref="scrollContainerRef" class="relative flex-1 overflow-y-auto p-4 sm:p-6">
        <AppErrorBoundary @back="$router.push('/admin/dashboard')">
          <router-view v-slot="{ Component, route }">
            <transition name="slide-up" mode="out-in">
              <keep-alive :max="10">
                <component :is="Component" :key="route.fullPath" />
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
import { useRoute } from 'vue-router';
import Sidebar from '@/components/layout/Sidebar.vue';
import Header from '@/components/layout/Header.vue';
import AppErrorBoundary from '@/components/common/AppErrorBoundary.vue';

const route = useRoute();
const sidebarRef = ref(null);
const scrollContainerRef = ref(null);

// 路由变化时将内容区滚动归零。keep-alive 会保留各页面自身的滚动状态语义，
// 但容器级 scrollTop 必须复位，否则从已滚动的列表页进入新页面时内容错位。
watch(
  () => route.path,
  async () => {
    await nextTick();
    if (scrollContainerRef.value) {
      scrollContainerRef.value.scrollTop = 0;
    }
  }
);
</script>
