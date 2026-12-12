<template>
  <!-- 根路由组件 -->
  <router-view v-slot="{ Component }">
    <Transition name="fade-page" mode="out-in">
      <component :is="Component" />
    </Transition>
  </router-view>

  <!-- 全局 Toast -->
  <ToastContainer />

  <!-- 全局上传进度面板 -->
  <UploadProgress />

  <!-- 全局下载与导出进度浮卡（销售端与管理端共用） -->
  <DownloadProgressPanel />

  <!-- 路由切页延时律动微胶囊（超过 260ms 时柔和显现） -->
  <RouteLoadingPill />

  <!-- PWA 更新提示 -->
  <ReloadPrompt />

  <!-- PWA 安装提示 -->
  <PwaInstallPrompt />

  <!-- 管理端按需懒加载组件：未登录、登录页、公开分享页与销售端不下载/不挂载重型依赖 -->
  <AIChatWidget v-if="isAdminAuthenticated" />

  <!-- 全局命令面板 (⌘K) -->
  <CommandPalette v-if="isAdminAuthenticated" />

  <!-- 全局键盘快捷键帮助弹窗 (?) -->
  <KeyboardShortcutsHelp
    v-if="isAdminAuthenticated && showShortcutsHelp"
    v-model="showShortcutsHelp"
  />
</template>

<script setup>
import { computed, defineAsyncComponent, onMounted, onUnmounted, ref } from 'vue';
import { useRoute } from 'vue-router';
import ToastContainer from '@/components/ui/ToastContainer.vue';
import UploadProgress from '@/components/ui/UploadProgress.vue';
import DownloadProgressPanel from '@/components/ui/DownloadProgressPanel.vue';
import RouteLoadingPill from '@/components/ui/RouteLoadingPill.vue';
import ReloadPrompt from '@/components/ReloadPrompt.vue';
import PwaInstallPrompt from '@/components/PwaInstallPrompt.vue';
import { useAuth } from '@/composables/useAuth';
import { useKeyboardShortcuts } from '@/composables/useKeyboardShortcuts';
import { useCommandPalette } from '@/composables/useCommandPalette';
import { useI18n } from '@/composables/useI18n';
import { setHttpTranslator } from '@/utils/http-core';

// 按需懒加载重型全局浮层（避免将 marked / dompurify / browser-image-compression 打入首屏主包）
const AIChatWidget = defineAsyncComponent(() => import('@/components/common/AIChatWidget.vue'));
const CommandPalette = defineAsyncComponent(() => import('@/components/ui/CommandPalette.vue'));
const KeyboardShortcutsHelp = defineAsyncComponent(
  () => import('@/components/ui/KeyboardShortcutsHelp.vue')
);

const route = useRoute();
const { isAuthenticated } = useAuth();
const { t } = useI18n();
setHttpTranslator(t);
const { register, unregister, attachListener, detachListener } = useKeyboardShortcuts();
const { toggle: toggleCommandPalette } = useCommandPalette();

// 仅在已认证管理端挂载 AI 助手、命令面板与快捷键帮助
const isAdminAuthenticated = computed(
  () => isAuthenticated.value && route.path.startsWith('/admin')
);

// 快捷键帮助弹窗状态
const showShortcutsHelp = ref(false);

// ---------- 注册默认快捷键 ----------

// ? 键 - 显示/隐藏快捷键帮助（仅管理端生效）
register(
  'help-toggle',
  '?',
  () => {
    if (!isAdminAuthenticated.value) return;
    showShortcutsHelp.value = !showShortcutsHelp.value;
  },
  {
    description: t('keyboardShortcuts.shortcuts.toggleHelp'),
    category: 'general',
    i18nKey: 'keyboardShortcuts.shortcuts.toggleHelp',
  }
);

// Mod+K - 打开命令面板（仅管理端生效）
register(
  'command-palette',
  'Mod+k',
  () => {
    if (!isAdminAuthenticated.value) return;
    toggleCommandPalette();
  },
  {
    description: t('keyboardShortcuts.shortcuts.commandPalette'),
    category: 'general',
    i18nKey: 'keyboardShortcuts.shortcuts.commandPalette',
  }
);

// Escape - 关闭弹窗（文档性质，实际由 Modal.vue 处理）
register(
  'escape-close',
  'Escape',
  () => {
    // Escape 的实际关闭逻辑由 Modal.vue 自行处理
    // 此处仅用于在帮助弹窗中展示该快捷键。
    // 注意：绝不能设置 overrideDefault——本快捷键注册在 document 捕获阶段，
    // preventDefault 会让 Modal 的 bubble 监听看到 defaultPrevented=true 而
    // 直接跳过，导致所有弹窗的 Esc 关闭失效（运行时实测确认过该回归）
  },
  {
    description: t('keyboardShortcuts.shortcuts.closeModal'),
    category: 'general',
    i18nKey: 'keyboardShortcuts.shortcuts.closeModal',
  }
);

// ---------- 生命周期 ----------

onMounted(() => {
  attachListener();
});

onUnmounted(() => {
  detachListener();
  // 注销 App 级别的快捷键
  unregister('help-toggle');
  unregister('command-palette');
  unregister('escape-close');
});

// 认证检查由路由守卫处理
</script>
