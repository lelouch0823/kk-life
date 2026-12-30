<template>
  <!-- 根路由组件 -->
  <router-view v-slot="{ Component }">
    <Transition name="fade-page" mode="out-in">
      <component :is="Component" />
    </Transition>
  </router-view>

  <!-- 全局 Toast -->
  <ToastContainer />

  <!-- 全局上传进度面板（仅当队列首次出现上传任务时按需懒加载挂载，避免首屏打包与初始化开销） -->
  <UploadProgress v-if="hasActivatedUploadProgress" />

  <!-- 全局下载与导出进度浮卡（销售端与管理端共用） -->
  <DownloadProgressPanel />

  <!-- 路由切页延时律动微胶囊（超过 260ms 时柔和显现） -->
  <RouteLoadingPill />

  <!-- 发版 Chunk 更新恢复提示 -->
  <ReloadPrompt />

  <!-- PWA 安装提示 -->
  <PwaInstallPrompt />

  <!-- 管理端按需懒加载组件：AI 助手按 canUseAI 基础域权限与首次点击唤起双重门控，管理端首屏直省 ~121 kB -->
  <AIChatWidget v-if="canMountAIChat && hasActivatedAI" />

  <!-- 全局命令面板 (⌘K / Ctrl+K) -->
  <CommandPalette v-if="isAdminAuthenticated" />

  <!-- 全局键盘快捷键帮助弹窗 (?) -->
  <KeyboardShortcutsHelp
    v-if="isAdminAuthenticated && showShortcutsHelp"
    v-model="showShortcutsHelp"
  />
</template>

<script setup>
import { computed, defineAsyncComponent, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import ToastContainer from '@/components/ui/ToastContainer.vue';
import DownloadProgressPanel from '@/components/ui/DownloadProgressPanel.vue';
import RouteLoadingPill from '@/components/ui/RouteLoadingPill.vue';
import ReloadPrompt from '@/components/ReloadPrompt.vue';
import PwaInstallPrompt from '@/components/PwaInstallPrompt.vue';
import { useAuth } from '@/composables/useAuth';
import { useAccessControl } from '@/composables/useAccessControl';
import { useAI } from '@/composables/useAI';
import { useUploadQueue } from '@/composables/useUploadQueue';
import { useKeyboardShortcuts } from '@/composables/useKeyboardShortcuts';
import { useCommandPalette } from '@/composables/useCommandPalette';
import { useI18n } from '@/composables/useI18n';
import { setHttpTranslator } from '@/utils/http-core';

// 按需懒加载重型全局浮层（避免将 marked / dompurify / browser-image-compression / UploadProgress 打入首屏主包）
const UploadProgress = defineAsyncComponent(() => import('@/components/ui/UploadProgress.vue'));
const AIChatWidget = defineAsyncComponent(() => import('@/components/common/AIChatWidget.vue'));
const CommandPalette = defineAsyncComponent(() => import('@/components/ui/CommandPalette.vue'));
const KeyboardShortcutsHelp = defineAsyncComponent(
  () => import('@/components/ui/KeyboardShortcutsHelp.vue')
);

const route = useRoute();
const { isAuthenticated } = useAuth();
const { canUseAI, permissionsLoaded } = useAccessControl();
const { isOpen: isAIOpen } = useAI();
const { hasItems: hasUploadItems } = useUploadQueue();
const { t } = useI18n();
setHttpTranslator(t);
const { register, unregister, attachListener, detachListener } = useKeyboardShortcuts();
const { toggle: toggleCommandPalette } = useCommandPalette();

// 仅在已认证管理端挂载命令面板与快捷键帮助
const isAdminAuthenticated = computed(
  () => isAuthenticated.value && route.path.startsWith('/admin')
);

// AI 助手按后端 AI_BASE_PERMISSIONS 权限门控（canUseAI 同源），且仅在首次唤起（isOpen === true）后按需下载并挂载
const canMountAIChat = computed(
  () => isAdminAuthenticated.value && permissionsLoaded.value && Boolean(canUseAI?.value)
);
const hasActivatedAI = ref(false);
watch(
  [canMountAIChat, isAIOpen],
  ([canMount, open]) => {
    if (canMount && open) {
      hasActivatedAI.value = true;
    } else if (!isAuthenticated.value) {
      hasActivatedAI.value = false;
    }
  },
  { immediate: true }
);

// 上传进度面板仅在队列首次存在任务时懒加载，挂载后保活以维持收起/展开平滑动画
const hasActivatedUploadProgress = ref(Boolean(hasUploadItems.value));
watch(
  hasUploadItems,
  (active) => {
    if (active) {
      hasActivatedUploadProgress.value = true;
    }
  },
  { immediate: true }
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

// Mod+K - 打开命令面板（跨平台 ⌘K / Ctrl+K，输入框聚焦时同样可唤出，并阻断浏览器默认地址栏搜索）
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
    overrideDefault: true,
    allowInInput: true,
    i18nKey: 'keyboardShortcuts.shortcuts.commandPalette',
  }
);

// Escape - 关闭弹窗（文档性质，实际由 useModalStack / Modal.vue 统一栈顶分发处理）
register(
  'escape-close',
  'Escape',
  () => {
    // 绝不设置 overrideDefault，避免在捕获阶段拦截 Modal / LayerStack 的冒泡处理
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
  unregister('help-toggle');
  unregister('command-palette');
  unregister('escape-close');
});
</script>
