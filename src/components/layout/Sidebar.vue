<template>
  <!-- 移动端背景遮罩 -->
  <div
    v-if="isOpen && !isDesktop"
    aria-hidden="true"
    class="fixed inset-0 bg-(--color-overlay-dim) transition-opacity lg:hidden motion-reduce:transition-none"
    :style="{ zIndex: drawerZIndex - 1 }"
    @click="closeSidebar"
  ></div>

  <aside
    ref="sidebarEl"
    :role="!isDesktop && isOpen ? 'dialog' : undefined"
    :aria-modal="!isDesktop && isOpen ? 'true' : undefined"
    :aria-label="!isDesktop && isOpen ? t('sidebar.menu', '导航菜单') : undefined"
    :tabindex="!isDesktop && isOpen ? -1 : undefined"
    :style="!isDesktop && isOpen ? { zIndex: drawerZIndex } : undefined"
    :class="[
      'flex shrink-0 flex-col border-r border-(--border-color) bg-(--bg-card) transition-transform duration-250 ease-out-expo focus:outline-none lg:min-h-0 lg:overflow-hidden lg:transition-none lg:[contain:layout_style] motion-reduce:transition-none',
      // 桌面端：由 AdminLayout CSS Grid 轨道承接零重排折叠，同时保留宽度类兼容独立挂载
      isCollapsed ? 'lg:w-[72px]' : 'lg:w-(--sidebar-width)',
      'lg:relative lg:z-auto lg:translate-x-0',
      // 移动端：抽屉式，默认隐藏，由 useModalStack 动态注入 drawerZIndex
      'fixed inset-y-0 left-0 w-72 pt-[env(safe-area-inset-top,0px)] pb-[env(safe-area-inset-bottom,0px)] lg:pt-0 lg:pb-0',
      isOpen ? 'translate-x-0' : '-translate-x-full lg:translate-x-0',
    ]"
    :data-collapsed="isCollapsed ? 'true' : 'false'"
    :inert="!isOpen && !isDesktop ? true : undefined"
  >
    <!-- Logo -->
    <div
      class="flex h-(--header-height) items-center justify-between border-b border-(--border-color)"
      :class="isCollapsed ? 'px-2' : 'px-4'"
    >
      <div class="flex min-w-0 items-center overflow-hidden">
        <BrandLogo variant="tile" size="sm" :decorative="!isCollapsed" class="shrink-0 shadow-sm" />
        <transition name="fade-slide">
          <span
            v-if="!isCollapsed"
            class="ml-2.5 inline-flex items-baseline gap-1.5 text-base font-semibold tracking-wide whitespace-nowrap text-(--text-main)"
          >
            <BrandLogo
              variant="wordmark"
              size="auto"
              class="h-[0.76em] translate-y-[0.03em]"
            /><span class="sr-only">B1OCK </span><span class="font-normal italic text-(--text-secondary)">Index</span>
          </span>
        </transition>
      </div>
      <div class="flex shrink-0 items-center gap-1">
        <!-- 桌面端折叠按钮（支持 [ 快捷键一键折叠，带右侧 Tooltip 与快捷键提示） -->
        <div class="hidden lg:inline-flex">
          <Tooltip
            :content="collapseActionLabel"
            shortcut="["
            position="right"
            :delay="150"
          >
            <AppButton
              variant="ghost"
              :size="isCollapsed ? 'xs' : 'sm'"
              icon-only
              tooltip-disabled
              data-testid="sidebar-collapse-toggle"
              :aria-label="collapseActionLabel"
              :aria-expanded="(!isCollapsed).toString()"
              aria-keyshortcuts="["
              class="text-(--text-secondary) hover:text-(--color-primary-text)"
              @click="toggleCollapse"
            >
              <template #icon-left>
                <AppIcon
                  name="chevron-double-left"
                  class="size-4.5 transition-transform duration-200 motion-reduce:transition-none"
                  :class="isCollapsed ? 'rotate-180' : ''"
                />
              </template>
            </AppButton>
          </Tooltip>
        </div>

        <!-- 移动端关闭按钮 -->
        <AppButton
          variant="ghost"
          size="sm"
          icon-only
          :aria-label="t('common.close')"
          class="text-(--text-muted) lg:hidden"
          @click="closeSidebar"
        >
          <template #icon-left>
            <AppIcon name="x-mark" class="size-5" />
          </template>
        </AppButton>
      </div>
    </div>

    <!-- 菜单 -->
    <nav :aria-label="t('sidebar.menu', '主导航')" class="min-h-0 flex-1 overflow-y-auto px-3 py-4">
      <div class="mb-6">
        <!-- 权限加载失败可重试状态（区分网络故障与无权限） -->
        <div
          v-if="permissionStatus === 'error' && !permissionsLoaded"
          class="rounded-xl border border-(--color-danger-text)/20 bg-(--color-danger-bg)/40 p-3 text-center"
        >
          <p v-if="!isCollapsed" class="mb-2 text-xs text-(--text-secondary)">
            {{ t('common.loadFailed') }}
          </p>
          <Tooltip
            :content="isCollapsed ? t('common.retry') : ''"
            position="right"
            :delay="150"
            class="w-full"
          >
            <AppButton
              variant="secondary"
              size="sm"
              :icon-only="isCollapsed"
              tooltip-disabled
              :loading="permissionsLoading"
              :text="isCollapsed ? '' : t('common.retry')"
              :aria-label="t('common.retry')"
              @click="retryLoadPermissions"
            >
              <template #icon-left>
                <AppIcon name="arrow-path" class="size-4" />
              </template>
            </AppButton>
          </Tooltip>
        </div>

        <!-- 权限加载中占位骨架，避免侧边栏白屏闪烁 -->
        <div v-else-if="permissionsLoading && !permissionsLoaded" class="space-y-2 px-1">
          <div
            v-for="idx in 6"
            :key="idx"
            class="skeleton-shimmer h-9 rounded-lg"
          ></div>
        </div>

        <!-- 按业务域分组的标准 <router-link> 导航（支持中键/Cmd+Click 新标签、aria-current="page" 与折叠态 Tooltip） -->
        <div v-else :class="isCollapsed ? 'space-y-3' : 'space-y-5'">
          <div
            v-for="group in visibleMenuGroups"
            :key="group.key"
            :class="
              isCollapsed
                ? 'border-t border-(--border-color)/70 pt-3 first:border-t-0 first:pt-0'
                : ''
            "
          >
            <div
              v-if="!isCollapsed"
              class="mb-2 px-3 text-xs font-medium tracking-wider text-(--text-muted) uppercase"
            >
              {{ t(group.labelKey) }}
            </div>
            <ul class="space-y-1" :aria-label="t(group.labelKey)">
              <li v-for="item in group.items" :key="item.key">
                <Tooltip :content="isCollapsed ? item.label : ''" position="right" class="w-full">
                  <router-link
                    :to="getAdminFeaturePath(item.key)"
                    :aria-current="currentView === item.key ? 'page' : undefined"
                    :aria-label="isCollapsed ? item.label : undefined"
                    class="flex w-full items-center gap-2.5 rounded-lg border-l-2 py-2.5 text-sm font-medium transition-[color,background-color,border-color] duration-150 focus-visible:ring-2 focus-visible:ring-(--color-focus-ring,var(--color-primary))/40 focus:outline-none motion-reduce:transition-none"
                    :class="menuItemClass(item.key)"
                    @click="closeSidebar"
                  >
                    <AppIcon :name="item.icon" class="size-5 shrink-0" aria-hidden="true" />
                    <transition name="fade-slide">
                      <span v-if="!isCollapsed" class="truncate whitespace-nowrap">{{
                        item.label
                      }}</span>
                    </transition>
                  </router-link>
                </Tooltip>
              </li>
            </ul>
          </div>
        </div>
      </div>

      <!-- 最近访问（仅展开时显示，移动端点击导航后自动收起抽屉） -->
      <transition name="fade">
        <RecentViews v-if="!isCollapsed" @navigate="closeSidebar" />
      </transition>

      <div>
        <transition name="fade">
          <div
            v-if="!isCollapsed"
            class="mb-2 px-3 text-xs font-medium tracking-wider text-(--text-muted) uppercase"
          >
            {{ t('sidebar.manage') }}
          </div>
        </transition>

        <Tooltip
          v-if="canAccessSales"
          :content="isCollapsed ? t('sidebar.switchToSales', '切换至销售工作台') : ''"
          position="right"
          class="mb-1 w-full"
        >
          <router-link
            to="/sales"
            :aria-label="isCollapsed ? t('sidebar.switchToSales', '切换至销售工作台') : undefined"
            :class="[
              'flex w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-sm font-medium text-(--text-secondary) transition-colors hover:bg-(--bg-hover) hover:text-(--color-primary-text) focus-visible:ring-2 focus-visible:ring-(--color-focus-ring,var(--color-primary))/40 focus:outline-none',
              isCollapsed ? 'justify-center' : 'justify-start',
            ]"
            @click="closeSidebar"
          >
            <AppIcon name="building-storefront" class="size-5 shrink-0" aria-hidden="true" />
            <transition name="fade-slide">
              <span v-if="!isCollapsed" class="truncate whitespace-nowrap">
                {{ t('sidebar.switchToSales', '切换至销售工作台') }}
              </span>
            </transition>
          </router-link>
        </Tooltip>

        <Tooltip
          :content="isCollapsed ? t('sidebar.accountSecurity', '账号与设备安全') : ''"
          position="right"
          :delay="150"
          class="mb-1 w-full"
        >
          <AppButton
            variant="ghost"
            size="sm"
            block
            tooltip-disabled
            :aria-label="isCollapsed ? t('sidebar.accountSecurity', '账号与设备安全') : undefined"
            :class="[
              'h-auto px-3 py-2.5 text-sm font-medium text-(--text-secondary) hover:bg-(--bg-hover) hover:text-(--text-main)',
              isCollapsed ? 'justify-center' : 'justify-start',
            ]"
            @click="showSecurityModal = true"
          >
            <template #icon-left>
              <AppIcon name="shield-check" class="size-5 shrink-0" />
            </template>
            <transition name="fade-slide">
              <span v-if="!isCollapsed" class="whitespace-nowrap">
                {{ t('sidebar.accountSecurity', '账号与设备安全') }}
              </span>
            </transition>
          </AppButton>
        </Tooltip>

        <Tooltip
          :content="isCollapsed ? t('sidebar.logout') : ''"
          position="right"
          :delay="150"
          class="w-full"
        >
          <AppButton
            variant="ghost"
            size="sm"
            block
            tooltip-disabled
            :aria-label="isCollapsed ? t('sidebar.logout') : undefined"
            :class="[
              'h-auto px-3 py-2.5 text-sm font-medium text-(--text-secondary) hover:bg-(--color-danger-bg) hover:text-(--color-danger-text)',
              isCollapsed ? 'justify-center' : 'justify-start',
            ]"
            @click="handleLogout"
          >
            <template #icon-left>
              <AppIcon name="arrow-right-on-rectangle" class="size-5 shrink-0" />
            </template>
            <transition name="fade-slide">
              <span v-if="!isCollapsed" class="whitespace-nowrap">{{ t('sidebar.logout') }}</span>
            </transition>
          </AppButton>
        </Tooltip>
      </div>
    </nav>

    <!-- 用户信息（点击打开账号与设备安全中心） -->
    <div class="border-t border-(--border-color) p-3">
      <Tooltip
        :content="isCollapsed ? currentUser?.name || t('sidebar.accountSecurity', '账号与设备安全') : ''"
        position="right"
        :delay="150"
        class="w-full"
      >
        <AppButton
          type="button"
          variant="ghost"
          block
          tooltip-disabled
          class="h-auto w-full rounded-xl p-1.5 text-left hover:bg-(--bg-hover)"
          :class="isCollapsed ? 'justify-center' : 'justify-start'"
          :aria-label="t('sidebar.accountSecurity', '账号与设备安全')"
          @click="showSecurityModal = true"
        >
          <div class="flex w-full items-center gap-3" :class="isCollapsed ? 'justify-center' : ''">
            <div
              class="flex size-9 shrink-0 items-center justify-center rounded-full bg-(--color-primary-bg) text-sm font-bold text-(--color-primary-text)"
            >
              {{ currentUser?.name ? currentUser.name.charAt(0).toUpperCase() : 'U' }}
            </div>
            <transition name="fade-slide">
              <div v-if="!isCollapsed" class="min-w-0 flex-1 text-left">
                <div class="truncate text-sm font-medium text-(--text-main)">
                  {{ currentUser?.name || t('sidebar.role') }}
                </div>
                <div class="text-xs text-(--text-muted)">
                  {{
                    currentUser?.isOwner
                      ? t('member.roleLabels.owner', '系统主理人')
                      : currentUser?.role
                        ? t(`member.roleLabels.${currentUser.role}`, currentUser.role)
                        : t('sidebar.role')
                  }}
                </div>
              </div>
            </transition>
          </div>
        </AppButton>
      </Tooltip>
    </div>
  </aside>

  <!-- 账号与设备安全中心 -->
  <AccountSecurityModal v-model="showSecurityModal" />

  <!-- 退出确认弹窗 -->
  <ConfirmDialog
    v-model="showLogoutConfirm"
    type="danger"
    :title="t('common.logoutConfirmTitle')"
    :message="t('common.logoutConfirmMessage')"
    :confirm-text="t('sidebar.logout')"
    :loading="logoutLoading"
    @confirm="confirmLogout"
  />
</template>

<script setup>
import { computed, ref, onMounted, onUnmounted, watch } from 'vue';
import { useRouter, useRoute } from 'vue-router';
import { useMediaQuery } from '@vueuse/core';
import { useI18n } from '@/composables/useI18n';
import { useAuth } from '@/composables/useAuth';
import { useAccessControl } from '@/composables/useAccessControl';
import { useModalStack } from '@/composables/useModalStack';
import { useFocusTrap } from '@/composables/useFocusTrap';
import { useKeyboardShortcuts } from '@/composables/useKeyboardShortcuts';
import { useToast } from '@/composables/useToast';
import {
  getAdminFeaturePath,
  getSidebarAdminFeatureGroups,
  inferAdminFeatureKeyFromPath,
} from '@/config/admin-features';
import { getItem, setItem } from '@/utils/storage';
import AppButton from '@/components/ui/AppButton.vue';
import BrandLogo from '@/components/ui/BrandLogo.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
import AccountSecurityModal from '@/components/AccountSecurityModal.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import Tooltip from '@/components/ui/Tooltip.vue';
import RecentViews from '@/components/layout/RecentViews.vue';

const emit = defineEmits(['collapse-change']);

const router = useRouter();
const route = useRoute();
const { t } = useI18n();
const { logout, currentUser, canAccessSales } = useAuth();
const showSecurityModal = ref(false);
const sidebarEl = ref(null);
const {
  register: registerShortcut,
  unregister: unregisterShortcut,
  attachListener: attachShortcutListener,
} = useKeyboardShortcuts();

const {
  hasPermission,
  loadPermissions,
  permissionsLoaded,
  permissionsLoading,
  permissionStatus,
  clearPermissions,
} = useAccessControl();
const { generateModalId, registerLayer, unregister, getZIndex, isTopLayer, hasOpenModals } =
  useModalStack();
const { addToast } = useToast();

const currentView = computed(() => inferAdminFeatureKeyFromPath(route.path));

// 移动端侧边栏状态
const isOpen = ref(false);
const drawerLayerId = generateModalId();
const drawerZIndex = computed(() => getZIndex(drawerLayerId, 'drawer'));

// 桌面端折叠状态（setup 期同步读取 localStorage，与 AdminLayout 首帧轨道对齐避免刷新跳变）
const STORAGE_KEY = 'sidebar-collapsed';
const SHORTCUT_ID = 'sidebar-toggle-collapse';
const isCollapsed = ref(getItem(STORAGE_KEY) === 'true');

const collapseActionLabel = computed(() =>
  isCollapsed.value ? t('sidebar.expand') : t('sidebar.collapse')
);

const isEditableElement = (node) => {
  if (!node || typeof node !== 'object') return false;
  const tag = String(node.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
  if (node.isContentEditable) return true;
  if (typeof node.getAttribute === 'function') {
    const ce = node.getAttribute('contenteditable');
    if (ce === '' || ce === 'true' || ce === 'plaintext-only') return true;
    const role = node.getAttribute('role');
    if (role === 'searchbox' || role === 'textbox' || role === 'combobox') return true;
  }
  if (typeof node.closest === 'function') {
    if (node.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]')) {
      return true;
    }
  }
  return false;
};

const isAdminRouteActive = computed(() => String(route.path || '').startsWith('/admin'));

// 活跃弹窗（Modal / OverlayScaffold / ConfirmDialog / CommandPalette 等）打开时阻断背景侧栏快捷键穿透
const hasActiveModalDialog = () => {
  if (hasOpenModals?.value) return true;
  if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
    return Boolean(document.querySelector('[role="dialog"][aria-modal="true"]'));
  }
  return false;
};

onMounted(() => {
  const saved = getItem(STORAGE_KEY);
  if (saved !== null) {
    isCollapsed.value = saved === 'true';
  }
  emit('collapse-change', isCollapsed.value);

  registerShortcut(
    SHORTCUT_ID,
    '[',
    (event) => {
      if (!isAdminRouteActive.value || !isDesktop.value) return;
      if (hasActiveModalDialog()) return;
      if (isEditableElement(event?.target) || isEditableElement(document?.activeElement)) return;
      event?.preventDefault?.();
      toggleCollapse();
    },
    {
      description: t('sidebar.collapse'),
      i18nKey: 'sidebar.collapse',
      category: 'navigation',
      allowInInput: false,
      overrideDefault: false,
    }
  );
  attachShortcutListener();
});

// 仅在切换不同用户时强制刷新权限；同用户已由路由守卫/登录预水合时复用，消除冗余重复请求
let lastLoadedUserId = null;
watch(
  () => currentUser.value?.id,
  async (id) => {
    if (!id) {
      lastLoadedUserId = null;
      clearPermissions();
      return;
    }
    const isUserChanged = lastLoadedUserId !== null && String(lastLoadedUserId) !== String(id);
    lastLoadedUserId = id;
    await loadPermissions({ force: isUserChanged });
  },
  { immediate: true }
);

const retryLoadPermissions = async () => {
  await loadPermissions({ force: true });
};

const menuItemClass = (key) => {
  const isActive = currentView.value === key;
  const active = isActive
    ? 'border-(--color-primary) bg-(--color-primary-bg) font-semibold text-(--color-primary-text) shadow-xs'
    : 'border-transparent text-(--text-secondary) hover:bg-(--bg-hover) hover:text-(--text-main)';
  const layout = isCollapsed.value ? 'justify-center border-l-0 px-2.5' : 'justify-start px-3';
  return [active, layout];
};

const toggleCollapse = () => {
  isCollapsed.value = !isCollapsed.value;
  setItem(STORAGE_KEY, isCollapsed.value.toString());
  emit('collapse-change', isCollapsed.value);
};

const openSidebar = () => {
  isOpen.value = true;
};

const closeSidebar = () => {
  isOpen.value = false;
};

// 桌面端侧边栏常驻，移动端抽屉接入统一浮层栈与焦点陷阱（兼容子弹窗与 Esc 栈顶分发）
const isDesktop = useMediaQuery('(min-width: 1024px)');
const isMobileDrawerOpen = computed(() => isOpen.value && !isDesktop.value);

useFocusTrap({
  active: isMobileDrawerOpen,
  getContainer: () => sidebarEl.value,
  autoFocus: 'first',
  isTopGuard: () => isTopLayer(drawerLayerId),
});

watch(isMobileDrawerOpen, (activeDrawer) => {
  if (activeDrawer) {
    registerLayer({
      id: drawerLayerId,
      band: 'drawer',
      lockScroll: true,
      onEscape: closeSidebar,
    });
  } else {
    unregister(drawerLayerId);
  }
});

onUnmounted(() => {
  unregisterShortcut(SHORTCUT_ID);
  unregister(drawerLayerId);
});

defineExpose({ openSidebar, toggleCollapse, isCollapsed });

const menuGroups = computed(() =>
  getSidebarAdminFeatureGroups().map((group) => ({
    key: group.key,
    labelKey: group.labelKey,
    items: group.features.map((feature) => ({
      key: feature.key,
      label: t(feature.labelKey),
      icon: feature.icon,
      permission: feature.permission,
    })),
  }))
);

const visibleMenuGroups = computed(() =>
  menuGroups.value
    .map((group) => ({
      ...group,
      items: group.items.filter((item) => {
        if (!item.permission) return true;
        if (!permissionsLoaded.value) return false;
        return hasPermission(item.permission);
      }),
    }))
    .filter((group) => group.items.length > 0)
);

const showLogoutConfirm = ref(false);
const logoutLoading = ref(false);

const handleLogout = () => {
  showLogoutConfirm.value = true;
};

const confirmLogout = async () => {
  logoutLoading.value = true;
  try {
    const result = await logout();
    if (result && result.ok === false) {
      addToast({
        message: t('auth.logoutLocalOnly', '已清除本地登录态，但网络连接异常未确认服务端退出'),
        type: 'warning',
      });
    } else {
      addToast({ message: t('auth.logout'), type: 'success' });
    }
    // 使用 replace 避免登出后按浏览器后退重新落入受保护路径
    await router.replace('/login');
  } catch (e) {
    console.error(e);
    addToast({ message: t('common.networkError'), type: 'error' });
  } finally {
    logoutLoading.value = false;
    showLogoutConfirm.value = false;
  }
};
</script>

<style scoped>
.fade-slide-enter-active,
.fade-slide-leave-active {
  transition:
    opacity var(--transition-smooth),
    transform var(--transition-smooth);
}

.fade-slide-enter-from,
.fade-slide-leave-to {
  opacity: 0;
  transform: translateX(-6px);
}

.fade-enter-active,
.fade-leave-active {
  transition: opacity 150ms var(--ease-in-out);
}

.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}

@media (prefers-reduced-motion: reduce) {
  .fade-slide-enter-active,
  .fade-slide-leave-active,
  .fade-enter-active,
  .fade-leave-active {
    transition: none;
  }

  .fade-slide-enter-from,
  .fade-slide-leave-to {
    transform: none;
  }
}
</style>
