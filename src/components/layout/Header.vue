<template>
  <header
    class="relative flex min-h-(--header-height) shrink-0 items-center justify-between gap-2 border-b border-(--border-color) bg-(--bg-card) px-3 sm:px-4 lg:px-6"
  >
    <div class="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-3">
      <!-- 移动端汉堡菜单按钮（保证 >=44px 触控热区） -->
      <AppButton
        variant="ghost"
        size="sm"
        icon-only
        :aria-label="t('sidebar.expand')"
        class="-ml-1 min-h-11 min-w-11 text-(--text-secondary) sm:min-h-9 sm:min-w-9 lg:hidden"
        @click="$emit('openSidebar')"
      >
        <template #icon-left>
          <AppIcon name="bars-3" class="size-5" />
        </template>
      </AppButton>
      <!-- 全站仅由页面内容 PageHeader 持有唯一 <h1>，顶栏降级为面包屑/标题段落避免重复 <h1> -->
      <p
        class="min-w-0 truncate text-base font-semibold whitespace-nowrap text-(--text-main) sm:text-lg lg:text-xl"
        :title="viewTitle"
      >
        {{ viewTitle }}
      </p>
    </div>
    <div class="flex shrink-0 items-center gap-1 sm:gap-2 lg:gap-3">
      <!-- 移动端全局搜索按钮（统一唤出命令面板，保证 >=44px 触控热区） -->
      <AppButton
        variant="ghost"
        size="sm"
        icon-only
        :aria-label="t('header.searchPlaceholder')"
        class="min-h-11 min-w-11 text-(--text-secondary) sm:min-h-9 sm:min-w-9 lg:hidden"
        @click="triggerCommandPalette"
      >
        <template #icon-left>
          <AppIcon name="magnifying-glass" class="size-5" />
        </template>
      </AppButton>

      <!-- 桌面端单一全局搜索与命令面板触发器（按平台动态显示 ⌘K / Ctrl K） -->
      <AppButton
        variant="white"
        size="sm"
        class="hidden min-w-52 items-center justify-between gap-3 border border-(--border-color) bg-(--bg-page) px-3 text-(--text-muted) hover:text-(--text-main) lg:inline-flex xl:min-w-64"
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

      <!-- 通知铃铛（仅具备 notifications:read 时展示并轮询，杜绝无权角色撞 403） -->
      <div
        v-if="notificationsSupported && canReadNotifications"
        ref="notificationRef"
        class="relative"
      >
        <AppButton
          v-if="!permissionDenied"
          variant="white"
          size="sm"
          icon-only
          :aria-label="t('header.notifications')"
          :aria-expanded="showNotifications"
          aria-haspopup="true"
          class="relative min-h-11 min-w-11 sm:min-h-9 sm:min-w-9"
          :class="{ 'bg-(--bg-hover)': showNotifications }"
          @click="toggleNotifications"
        >
          <template #icon-left>
            <AppIcon name="bell" class="size-5 text-(--text-secondary)" />
          </template>
          <!-- 未读红点（绝对定位角标，由 AppButton overlay-only 槽位透传渲染） -->
          <span
            v-if="unreadCount > 0"
            data-testid="notification-unread-dot"
            class="bg-danger absolute top-2 right-2 size-2 rounded-full border border-(--bg-card) sm:top-1.5 sm:right-1.5"
          ></span>
        </AppButton>
        <AppButton
          v-else
          variant="white"
          size="sm"
          icon-only
          class="relative min-h-11 min-w-11 border-warning/25 bg-(--color-warning-bg) text-(--color-warning-text) sm:min-h-9 sm:min-w-9"
          :aria-label="permissionDeniedReason || t('notification.readPermissionDenied')"
          :title="permissionDeniedReason || t('notification.readPermissionDenied')"
          disabled
        >
          <template #icon-left>
            <AppIcon name="lock-closed" class="size-5" />
          </template>
        </AppButton>

        <!-- 下拉弹窗（适配 env(safe-area-inset-top)，接入 useModalStack popover 层级与统一 Esc 分发） -->
        <Transition
          v-if="!permissionDenied"
          enter-active-class="transition-[transform,opacity] duration-150 ease-out-expo motion-reduce:transition-none"
          enter-from-class="transform scale-[0.97] opacity-0 motion-reduce:scale-100"
          enter-to-class="transform scale-100 opacity-100"
          leave-active-class="transition-[transform,opacity] duration-100 motion-reduce:transition-none"
          leave-from-class="transform scale-100 opacity-100"
          leave-to-class="transform scale-[0.98] opacity-0 motion-reduce:scale-100"
        >
          <div
            v-if="showNotifications"
            class="fixed inset-x-3 top-[calc(var(--header-height)+env(safe-area-inset-top,0px)+0.5rem)] origin-top shadow-lg sm:absolute sm:inset-x-auto sm:top-full sm:right-0 sm:mt-2 sm:origin-top-right"
            :style="{ zIndex: notificationZIndex }"
          >
            <NotificationList :close="closeNotifications" />
          </div>
        </Transition>
      </div>

      <!-- 移动端收纳「更多」下拉菜单（主题/语言/AI/刷新），375px 屏右侧仅保留 搜索+通知+更多，释放标题空间 -->
      <DropdownMenu
        class="sm:hidden"
        placement="bottom-end"
        :items="mobileMoreItems"
        :aria-label="t('header.moreActions', '更多操作')"
      >
        <template #trigger="{ triggerAttrs }">
          <AppButton
            variant="white"
            size="sm"
            icon-only
            data-testid="header-mobile-more-trigger"
            class="min-h-11 min-w-11 text-(--text-secondary)"
            :aria-label="t('header.moreActions', '更多操作')"
            :title="t('header.moreActions', '更多操作')"
            v-bind="triggerAttrs"
          >
            <template #icon-left>
              <AppIcon name="ellipsis-vertical" class="size-5" />
            </template>
          </AppButton>
        </template>
      </DropdownMenu>

      <!-- 平板/桌面端常驻快捷操作组 -->
      <div class="hidden items-center gap-2 sm:flex lg:gap-3">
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
          class="min-h-9 gap-1.5 px-2.5 text-xs font-semibold"
          @click="toggleLocale"
        >
          <template #icon-left>
            <AppIcon name="globe" class="size-4 shrink-0 text-(--text-secondary)" />
          </template>
          <span class="text-(--text-secondary)">{{ isEnglish ? '中' : 'EN' }}</span>
        </AppButton>

        <!-- AI 助手按钮 -->
        <AppButton
          v-if="canUseAI"
          :aria-label="t('ai.assistant')"
          :title="t('ai.assistant')"
          variant="white"
          size="sm"
          icon-only
          class="group relative min-h-9 min-w-9 transition-colors hover:border-primary/30 hover:bg-primary/5"
          :class="{ 'bg-primary/10 border-primary/50 text-(--color-primary-text)': isOpen }"
          @click="toggleAI"
        >
          <template #icon-left>
            <AppIcon
              name="bolt"
              class="size-5 transition-transform group-hover:scale-110 motion-reduce:transition-none motion-reduce:transform-none"
              :class="isOpen ? 'text-(--color-primary-text)' : 'text-(--text-secondary)'"
            />
          </template>
        </AppButton>

        <!-- 刷新按钮 -->
        <AppButton
          variant="white"
          size="sm"
          icon-only
          :aria-label="t('header.refresh')"
          :title="t('header.refresh')"
          class="min-h-9 min-w-9 disabled:opacity-50"
          @click="handleRefresh"
        >
          <template #icon-left>
            <AppIcon name="arrow-path" class="size-4 text-(--text-secondary)" />
          </template>
        </AppButton>
      </div>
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
import DropdownMenu from '@/components/ui/DropdownMenu.vue';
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
  initialized,
  startPolling,
  stopPolling,
  setAdminMode,
  permissionDenied,
  permissionDeniedReason,
} = useNotifications();
const { addToast } = useToast();
const { isOpen, toggle: toggleAI } = useAI();
const { hasPermission, loadPermissions, canUseAI: canUseAIPermission } = useAccessControl();
const { isDark, toggleTheme } = useTheme();
const { publishRefresh } = useAppRefreshBus();
const { generateModalId, registerLayer, unregister, getZIndex } = useModalStack();

const showNotifications = ref(false);
const notificationRef = ref(null);
const notificationLayerId = generateModalId();
const notificationZIndex = computed(() => getZIndex(notificationLayerId, 'popover'));
const notificationsSupported = ref(true);
const permissionsReady = ref(false);
const canUseAI = computed(() =>
  canUseAIPermission ? Boolean(canUseAIPermission.value) : hasPermission('stats:read')
);
const canReadNotifications = computed(() => hasPermission('notifications:read'));
const notificationsInitialized = computed(() => (initialized ? Boolean(initialized.value) : true));
let isUnmounted = false;

// 仅在已完成管理端初始化（initialized === true）且同模式下未读数真实递增时弹提示，
// 彻底根治跨销售端切回管理端时 setAdminMode() 归零再首拉误弹“有新反馈”的问题。
let lastSeenUnreadCount = null;
const hasActiveAdminSession = ref(false);

watch(
  [notificationsInitialized, unreadCount, canReadNotifications, hasActiveAdminSession],
  ([isInit, count, canRead, sessionActive]) => {
    if (!canRead || !sessionActive || !isInit) {
      lastSeenUnreadCount = null;
      return;
    }
    if (lastSeenUnreadCount !== null && count > lastSeenUnreadCount) {
      const latest = notifications?.value?.[0];
      addToast({
        message: latest?.title || t('notification.newFeedback'),
        type: 'info',
      });
    }
    lastSeenUnreadCount = count;
  },
  { immediate: true }
);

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

const mobileMoreItems = computed(() => {
  const items = [
    {
      key: 'theme',
      label: isDark.value ? t('header.lightMode') : t('header.darkMode'),
      icon: isDark.value ? 'sun' : 'moon',
      onSelect: toggleTheme,
    },
    {
      key: 'locale',
      label: t('header.switchLanguage'),
      icon: 'globe',
      shortcut: isEnglish.value ? '中' : 'EN',
      onSelect: toggleLocale,
    },
  ];
  if (canUseAI.value) {
    items.push({
      key: 'ai',
      label: t('ai.assistant'),
      icon: 'bolt',
      onSelect: toggleAI,
    });
  }
  items.push({
    key: 'refresh',
    label: t('header.refresh'),
    icon: 'arrow-path',
    onSelect: handleRefresh,
  });
  return items;
});

const syncNotificationPolling = () => {
  if (isUnmounted || !permissionsReady.value) return;
  if (canReadNotifications.value) {
    if (!hasActiveAdminSession.value) {
      hasActiveAdminSession.value = true;
      lastSeenUnreadCount = null;
      setAdminMode();
      startPolling();
    }
  } else if (hasActiveAdminSession.value) {
    hasActiveAdminSession.value = false;
    lastSeenUnreadCount = null;
    closeNotifications();
    stopPolling();
  }
};

watch(canReadNotifications, () => {
  syncNotificationPolling();
});

onMounted(async () => {
  await loadPermissions();
  if (isUnmounted) return;
  permissionsReady.value = true;
  syncNotificationPolling();
});

onUnmounted(() => {
  isUnmounted = true;
  hasActiveAdminSession.value = false;
  lastSeenUnreadCount = null;
  unregister(notificationLayerId);
  stopPolling();
});
</script>
