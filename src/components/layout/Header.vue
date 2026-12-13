<template>
  <header
    class="relative flex h-(--header-height) shrink-0 items-center justify-between gap-2 border-b border-(--border-color) bg-(--bg-card) px-3 sm:px-4 lg:px-6"
  >
    <div class="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-3">
      <!-- 移动端汉堡菜单按钮 -->
      <AppButton
        variant="ghost"
        size="sm"
        :aria-label="t('sidebar.expand')"
        class="text-secondary -ml-1 !h-8 !w-8 !gap-0 !px-0 sm:!h-9 sm:!w-9 lg:hidden"
        @click="$emit('openSidebar')"
      >
        <template #icon-left>
          <AppIcon name="bars-3" class="size-5" />
        </template>
      </AppButton>
      <h1
        class="min-w-0 truncate text-[15px] font-semibold whitespace-nowrap text-primary sm:text-lg lg:text-xl"
        :title="viewTitle"
      >
        {{ viewTitle }}
      </h1>
    </div>
    <div class="flex shrink-0 items-center gap-1 sm:gap-2 lg:gap-3">
      <!-- 移动端全局搜索按钮（统一唤出命令面板，不再静默跳页打断表单） -->
      <AppButton
        variant="ghost"
        size="sm"
        :aria-label="t('header.searchPlaceholder')"
        class="text-secondary !h-8 !w-8 !gap-0 !px-0 sm:!h-9 sm:!w-9 lg:hidden"
        @click="triggerCommandPalette"
      >
        <template #icon-left>
          <AppIcon name="magnifying-glass" class="size-[18px] sm:size-5" />
        </template>
      </AppButton>

      <!-- 桌面端单一全局搜索与命令面板触发器（按平台动态显示 ⌘K / Ctrl K） -->
      <AppButton
        variant="white"
        size="sm"
        class="hidden min-w-52 items-center !justify-between !gap-3 border border-(--border-color) bg-(--bg-page) !px-3 text-(--text-muted) hover:text-(--text-main) lg:inline-flex xl:min-w-64"
        :title="t('commandPalette.shortcut')"
        :aria-label="t('header.searchPlaceholder')"
        @click="triggerCommandPalette"
      >
        <template #icon-left>
          <AppIcon name="magnifying-glass" class="size-4 shrink-0 text-(--text-muted)" />
        </template>
        <span class="flex-1 truncate text-left text-xs font-normal text-(--text-muted)">
          {{ t('header.searchPlaceholder') }}
        </span>
        <template #icon-right>
          <kbd
            class="rounded border border-(--border-color) bg-(--bg-card) px-1.5 py-0.5 font-mono text-[11px] leading-none text-(--text-secondary)"
          >
            {{ shortcutBadge }}
          </kbd>
        </template>
      </AppButton>

      <!-- 通知铃铛（保留未读角标可见） -->
      <div v-if="notificationsSupported" ref="notificationRef" class="relative">
        <AppButton
          v-if="!permissionDenied"
          variant="white"
          size="sm"
          :aria-label="t('header.notifications')"
          :aria-expanded="showNotifications"
          aria-haspopup="true"
          class="relative !h-8 !w-8 !gap-0 !px-0 sm:!h-9 sm:!w-9"
          :class="{ 'bg-(--bg-hover)': showNotifications }"
          @click="toggleNotifications"
        >
          <template #icon-left>
            <AppIcon name="bell" class="text-secondary size-[18px] sm:size-5" />
          </template>
          <!-- 未读红点（绝对定位角标，由 AppButton overlay-only 槽位透传渲染） -->
          <span
            v-if="unreadCount > 0"
            data-testid="notification-unread-dot"
            class="bg-danger absolute top-1.5 right-1.5 size-2 rounded-full border border-(--bg-card)"
          ></span>
        </AppButton>
        <AppButton
          v-else
          variant="white"
          size="sm"
          class="relative !h-8 !w-8 !gap-0 !px-0 border-warning/25 bg-(--color-warning-bg) text-(--color-warning-text) sm:!h-9 sm:!w-9"
          :title="permissionDeniedReason || t('notification.readPermissionDenied')"
          disabled
        >
          <template #icon-left>
            <AppIcon name="lock-closed" class="size-[18px] sm:size-5" />
          </template>
        </AppButton>

        <!-- 下拉弹窗（接入 useModalStack popover 层级与统一 Esc 分发） -->
        <Transition
          v-if="!permissionDenied"
          enter-active-class="transition duration-150 ease-out-expo"
          enter-from-class="transform scale-[0.97] opacity-0"
          enter-to-class="transform scale-100 opacity-100"
          leave-active-class="transition duration-100"
          leave-from-class="transform scale-100 opacity-100"
          leave-to-class="transform scale-[0.98] opacity-0"
        >
          <div
            v-if="showNotifications"
            class="fixed inset-x-3 top-[calc(var(--header-height)+0.5rem)] origin-top shadow-lg sm:absolute sm:inset-x-auto sm:top-full sm:right-0 sm:mt-2 sm:origin-top-right"
            :style="{ zIndex: notificationZIndex }"
          >
            <NotificationList :close="closeNotifications" />
          </div>
        </Transition>
      </div>

      <!-- 日月形变主题切换开关 -->
      <ThemeSwitch
        :is-dark="isDark"
        :aria-label="isDark ? t('header.lightMode') : t('header.darkMode')"
        :title="isDark ? t('header.lightMode') : t('header.darkMode')"
        @toggle="toggleTheme"
      />

      <!-- 语言切换按钮（中/英） -->
      <AppButton
        variant="white"
        size="sm"
        :aria-label="t('header.switchLanguage')"
        :title="t('header.switchLanguage')"
        class="!h-8 !w-8 !gap-0 !px-0 text-xs !font-semibold sm:!h-9 sm:!w-auto sm:!gap-1.5 sm:!px-2.5"
        @click="toggleLocale"
      >
        <template #icon-left>
          <AppIcon name="globe" class="text-secondary hidden size-4 shrink-0 sm:inline-block" />
        </template>
        <span class="text-secondary">{{ isEnglish ? '中' : 'EN' }}</span>
      </AppButton>

      <!-- AI 助手按钮 -->
      <AppButton
        v-if="canUseAI"
        :aria-label="t('ai.assistant')"
        :title="t('ai.assistant')"
        variant="white"
        size="sm"
        class="group relative !h-8 !w-8 !gap-0 !px-0 transition-all hover:border-primary/30 hover:bg-primary/5 sm:!h-9 sm:!w-9"
        :class="{ 'bg-primary/10 border-primary/50 text-primary': isOpen }"
        @click="toggleAI"
      >
        <template #icon-left>
          <AppIcon
            name="bolt"
            class="size-[18px] transition-transform group-hover:scale-110 sm:size-5"
            :class="{ 'text-primary': isOpen, 'text-secondary': !isOpen }"
          />
        </template>
      </AppButton>

      <!-- 刷新按钮 -->
      <AppButton
        variant="white"
        size="sm"
        :aria-label="t('header.refresh')"
        :title="t('header.refresh')"
        class="!h-8 !w-8 !gap-0 !px-0 disabled:opacity-50 sm:!h-9 sm:!w-9"
        @click="handleRefresh"
      >
        <template #icon-left>
          <AppIcon name="arrow-path" class="text-secondary size-4" />
        </template>
      </AppButton>
    </div>
  </header>
</template>

<script setup>
import { ref, onMounted, onUnmounted, computed, watch } from 'vue';
import { useRoute } from 'vue-router';
import { onClickOutside } from '@vueuse/core';
import { useI18n } from '@/composables/useI18n';
import { useNotifications } from '@/composables/useNotifications';
import NotificationList from '@/components/common/NotificationList.vue';
import { useAI } from '@/composables/useAI';
import { useAccessControl } from '@/composables/useAccessControl';
import { useTheme } from '@/composables/useTheme';
import { useCommandPalette } from '@/composables/useCommandPalette';
import { getModKeyLabel } from '@/composables/useKeyboardShortcuts';
import { useModalStack } from '@/composables/useModalStack';
import { useAppRefreshBus } from '@/composables/useAppRefreshBus';
import { useToast } from '@/composables/useToast';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import ThemeSwitch from '@/components/ui/ThemeSwitch.vue';

defineEmits(['openSidebar']);

const route = useRoute();
const { t, locale, setLocale } = useI18n();

// 使用 t(key, fallback) 规范二参回退，杜绝 t(key) || fallback 死分支
const viewTitle = computed(() => {
  const titleKey = route.meta?.titleKey;
  if (typeof titleKey === 'string' && titleKey) {
    return t(titleKey, t('common.adminPanel', '管理后台'));
  }
  return t('common.adminPanel', '管理后台');
});

const isEnglish = computed(() => locale.value === 'en-US');
const toggleLocale = () => {
  setLocale(isEnglish.value ? 'zh-CN' : 'en-US');
};

const shortcutBadge = computed(() => `${getModKeyLabel()} K`);

const commandPalette = useCommandPalette();
const triggerCommandPalette = () => {
  if (typeof commandPalette.open === 'function') {
    commandPalette.open();
  } else if (typeof commandPalette.openCommandPalette === 'function') {
    commandPalette.openCommandPalette();
  }
};

const {
  notifications,
  unreadCount,
  startPolling,
  stopPolling,
  setAdminMode,
  permissionDenied,
  permissionDeniedReason,
} = useNotifications();
const { addToast } = useToast();
let lastSeenUnreadCount = -1;
watch(unreadCount, (count) => {
  if (lastSeenUnreadCount >= 0 && count > lastSeenUnreadCount) {
    const latest = notifications?.value?.[0];
    addToast({
      message: latest?.title || t('notification.newFeedback'),
      type: 'info',
    });
  }
  lastSeenUnreadCount = count;
});

const { isOpen, toggle: toggleAI } = useAI();
const { hasPermission, loadPermissions } = useAccessControl();
const { isDark, toggleTheme } = useTheme();
const { publishRefresh } = useAppRefreshBus();
const { generateModalId, registerLayer, unregister, getZIndex } = useModalStack();

const showNotifications = ref(false);
const notificationRef = ref(null);
const notificationLayerId = generateModalId();
const notificationZIndex = computed(() => getZIndex(notificationLayerId, 'popover'));
const notificationsSupported = ref(true);
const canUseAI = computed(() => hasPermission('stats:read'));
let isUnmounted = false;

const closeNotifications = ({ restoreFocus = false } = {}) => {
  showNotifications.value = false;
  if (restoreFocus) {
    notificationRef.value?.querySelector('button')?.focus();
  }
};

// 点击外部关闭
onClickOutside(notificationRef, () => {
  if (showNotifications.value) {
    closeNotifications();
  }
});

// 接入统一浮层栈：栈顶 Escape 自动关闭通知下拉并归还焦点至铃铛
watch(showNotifications, (open) => {
  if (open) {
    registerLayer({
      id: notificationLayerId,
      band: 'popover',
      lockScroll: false,
      onEscape: () => closeNotifications({ restoreFocus: true }),
    });
  } else {
    unregister(notificationLayerId);
  }
});

const toggleNotifications = () => {
  showNotifications.value = !showNotifications.value;
};

const handleRefresh = () => {
  publishRefresh({ module: '' });
};

onMounted(async () => {
  await loadPermissions();
  if (isUnmounted) return;
  setAdminMode();
  startPolling();
});

onUnmounted(() => {
  isUnmounted = true;
  unregister(notificationLayerId);
  stopPolling();
});
</script>
