<template>
  <!-- 移动端背景遮罩 -->
  <div
    v-if="isOpen"
    class="fixed inset-0 bg-(--color-overlay-dim) transition-opacity lg:hidden"
    :style="{ zIndex: drawerZIndex - 1 }"
    @click="closeSidebar"
  ></div>

  <aside
    :style="!isDesktop && isOpen ? { zIndex: drawerZIndex } : undefined"
    :class="[
      'z-50 flex shrink-0 flex-col border-r border-(--border-color) bg-(--bg-card) transition-all duration-300 ease-out-expo',
      // 桌面端：根据折叠状态切换宽度
      isCollapsed ? 'lg:w-[72px]' : 'lg:w-(--sidebar-width)',
      'lg:relative lg:translate-x-0',
      // 移动端：抽屉式，默认隐藏
      'fixed inset-y-0 left-0 w-72',
      isOpen ? 'translate-x-0' : '-translate-x-full lg:translate-x-0',
    ]"
    :inert="!isOpen && !isDesktop ? true : undefined"
  >
    <!-- Logo -->
    <div
      class="flex h-(--header-height) items-center justify-between border-b border-(--border-color) px-4"
    >
      <div class="flex items-center overflow-hidden">
        <BrandLogo variant="tile" size="sm" :decorative="!isCollapsed" class="shadow-sm" />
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
      <div class="flex items-center gap-1">
        <!-- 桌面端折叠按钮 -->
        <AppButton
          variant="ghost"
          size="sm"
          :aria-label="isCollapsed ? t('sidebar.expand') : t('sidebar.collapse')"
          class="text-secondary hidden !h-8 !w-8 !gap-0 !px-0 hover:text-primary lg:flex"
          :title="isCollapsed ? t('sidebar.expand') : t('sidebar.collapse')"
          @click="toggleCollapse"
        >
          <template #icon-left>
            <AppIcon
              name="chevron-double-left"
              class="size-5 transition-transform duration-300"
              :class="isCollapsed ? 'rotate-180' : ''"
            />
          </template>
        </AppButton>

        <!-- 移动端关闭按钮 -->
        <AppButton
          variant="ghost"
          size="sm"
          :aria-label="t('common.close')"
          class="text-(--text-muted) !h-8 !w-8 !gap-0 !px-0 lg:hidden"
          @click="closeSidebar"
        >
          <template #icon-left>
            <AppIcon name="x-mark" class="size-5" />
          </template>
        </AppButton>
      </div>
    </div>

    <!-- 菜单 -->
    <nav class="flex-1 overflow-y-auto px-3 py-4">
      <div class="mb-6">
        <transition name="fade">
          <div
            v-if="!isCollapsed"
            class="text-(--text-muted) mb-2 px-3 text-xs font-medium tracking-wider uppercase"
          >
            {{ t('sidebar.menu') }}
          </div>
        </transition>

        <!-- 权限加载失败可重试状态（区分网络故障与无权限） -->
        <div
          v-if="permissionStatus === 'error' && !permissionsLoaded"
          class="rounded-xl border border-(--color-danger-text)/20 bg-(--color-danger-bg)/40 p-3 text-center"
        >
          <p v-if="!isCollapsed" class="mb-2 text-xs text-(--text-secondary)">
            {{ t('common.loadFailed') }}
          </p>
          <AppButton
            variant="secondary"
            size="sm"
            :loading="permissionsLoading"
            :text="isCollapsed ? '' : t('common.retry')"
            :aria-label="t('common.retry')"
            @click="retryLoadPermissions"
          >
            <template #icon-left>
              <AppIcon name="arrow-path" class="size-4" />
            </template>
          </AppButton>
        </div>

        <!-- 权限加载中占位骨架，避免侧边栏白屏闪烁 -->
        <div v-else-if="permissionsLoading && !permissionsLoaded" class="space-y-2 px-1">
          <div
            v-for="idx in 6"
            :key="idx"
            class="h-9 animate-pulse rounded-lg bg-(--bg-muted)"
          ></div>
        </div>

        <template v-else>
          <AppButton
            v-for="item in visibleMenuItems"
            :key="item.key"
            variant="ghost"
            size="sm"
            block
            :title="isCollapsed ? item.label : ''"
            :class="menuItemClass(item.key)"
            @click="handleMenuClick(item.key)"
          >
            <template #icon-left>
              <AppIcon :name="item.icon" class="size-5 shrink-0" />
            </template>
            <transition name="fade-slide">
              <span v-if="!isCollapsed" class="whitespace-nowrap">{{ item.label }}</span>
            </transition>
          </AppButton>
        </template>
      </div>

      <!-- 最近访问（仅展开时显示，移动端点击导航后自动收起抽屉） -->
      <transition name="fade">
        <RecentViews v-if="!isCollapsed" @navigate="closeSidebar" />
      </transition>

      <div>
        <transition name="fade">
          <div
            v-if="!isCollapsed"
            class="text-(--text-muted) mb-2 px-3 text-xs font-medium tracking-wider uppercase"
          >
            {{ t('sidebar.manage') }}
          </div>
        </transition>
        <AppButton
          v-if="canAccessSales"
          variant="ghost"
          size="sm"
          block
          :title="isCollapsed ? t('sidebar.switchToSales', '切换至销售工作台') : ''"
          :class="[
            'text-secondary mb-1 !h-auto !justify-start !px-3 !py-2.5 text-sm font-medium hover:bg-(--bg-hover) hover:text-primary',
            isCollapsed ? '!justify-center' : '',
          ]"
          @click="handleSwitchToSales"
        >
          <template #icon-left>
            <AppIcon name="building-storefront" class="size-5 shrink-0" />
          </template>
          <transition name="fade-slide">
            <span v-if="!isCollapsed" class="whitespace-nowrap">
              {{ t('sidebar.switchToSales', '切换至销售工作台') }}
            </span>
          </transition>
        </AppButton>

        <AppButton
          variant="ghost"
          size="sm"
          block
          :title="isCollapsed ? t('sidebar.accountSecurity', '账号与设备安全') : ''"
          :class="[
            'text-secondary mb-1 !h-auto !justify-start !px-3 !py-2.5 text-sm font-medium hover:bg-(--bg-hover) hover:text-(--text-main)',
            isCollapsed ? '!justify-center' : '',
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

        <AppButton
          variant="ghost"
          size="sm"
          block
          :title="isCollapsed ? t('sidebar.logout') : ''"
          :class="[
            'text-secondary !h-auto !justify-start !px-3 !py-2.5 text-sm font-medium hover:text-danger hover:bg-(--color-danger-bg)',
            isCollapsed ? '!justify-center' : '',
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
      </div>
    </nav>

    <!-- 用户信息（点击打开账号与设备安全中心） -->
    <div class="border-t border-(--border-color) p-3">
      <AppButton
        type="button"
        variant="ghost"
        block
        class="!h-auto !w-full !rounded-xl !p-1.5 text-left hover:!bg-(--bg-hover)"
        :class="isCollapsed ? '!justify-center' : '!justify-start'"
        :title="t('sidebar.accountSecurity', '账号与设备安全')"
        @click="showSecurityModal = true"
      >
        <div class="flex w-full items-center gap-3" :class="isCollapsed ? 'justify-center' : ''">
          <div
            class="flex size-9 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary text-sm font-bold"
          >
            {{ currentUser?.name ? currentUser.name.charAt(0).toUpperCase() : 'U' }}
          </div>
          <transition name="fade-slide">
            <div v-if="!isCollapsed" class="min-w-0 flex-1 text-left">
              <div class="truncate text-sm font-medium text-(--text-main)">
                {{ currentUser?.name || t('sidebar.role') }}
              </div>
              <div class="text-(--text-muted) text-xs">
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
import { useToast } from '@/composables/useToast';
import {
  getAdminFeaturePath,
  getSidebarAdminFeatures,
  inferAdminFeatureKeyFromPath,
} from '@/config/admin-features';
import { getItem, setItem } from '@/utils/storage';
import AppButton from '@/components/ui/AppButton.vue';
import BrandLogo from '@/components/ui/BrandLogo.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
import AccountSecurityModal from '@/components/AccountSecurityModal.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import RecentViews from '@/components/layout/RecentViews.vue';

const router = useRouter();
const route = useRoute();
const { t } = useI18n();
const { logout, currentUser, canAccessSales } = useAuth();
const showSecurityModal = ref(false);

const handleSwitchToSales = () => {
  isOpen.value = false;
  router.push('/sales');
};

const {
  hasPermission,
  loadPermissions,
  permissionsLoaded,
  permissionsLoading,
  permissionStatus,
  clearPermissions,
} = useAccessControl();
const { generateModalId, registerLayer, unregister, getZIndex } = useModalStack();
const { addToast } = useToast();

const currentView = computed(() => inferAdminFeatureKeyFromPath(route.path));

// 移动端侧边栏状态
const isOpen = ref(false);
const drawerLayerId = generateModalId();
const drawerZIndex = computed(() => getZIndex(drawerLayerId, 'drawer'));

// 桌面端折叠状态（持久化到 localStorage）
const isCollapsed = ref(false);
const STORAGE_KEY = 'sidebar-collapsed';

onMounted(() => {
  const saved = getItem(STORAGE_KEY);
  if (saved !== null) {
    isCollapsed.value = saved === 'true';
  }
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
  const base =
    'mb-1 !h-auto !justify-start !px-3 !py-2.5 text-sm font-medium transition-all duration-200 border-l-2 -ml-0.5 pl-[14px]';
  const active = isActive
    ? 'text-primary bg-primary/8 font-semibold shadow-sm border-primary'
    : 'text-secondary hover:text-main hover:bg-(--bg-hover) border-transparent';
  const collapsed = isCollapsed.value ? '!justify-center !border-l-0 !ml-0 !pl-3' : '';
  return [base, active, collapsed];
};

const toggleCollapse = () => {
  isCollapsed.value = !isCollapsed.value;
  setItem(STORAGE_KEY, isCollapsed.value.toString());
};

const openSidebar = () => {
  isOpen.value = true;
};

const closeSidebar = () => {
  isOpen.value = false;
};

// 桌面端侧边栏常驻，移动端抽屉接入统一浮层栈（统一 Esc 栈顶关闭与滚动锁，彻底兼容子弹窗）
const isDesktop = useMediaQuery('(min-width: 1024px)');
watch([isOpen, isDesktop], ([open, desktop]) => {
  if (open && !desktop) {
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
  unregister(drawerLayerId);
});

const handleMenuClick = (key) => {
  router.push(getAdminFeaturePath(key));
  closeSidebar();
};

defineExpose({ openSidebar });

const menuItems = computed(() => [
  ...getSidebarAdminFeatures().map((feature) => ({
    key: feature.key,
    label: t(feature.labelKey),
    icon: feature.icon,
    permission: feature.permission,
  })),
]);

const visibleMenuItems = computed(() => {
  return menuItems.value.filter((item) => {
    if (!item.permission) return true;
    if (!permissionsLoaded.value) return false;
    return hasPermission(item.permission);
  });
});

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
</style>
