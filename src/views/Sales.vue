<template>
  <div
    class="sales-editorial-theme min-h-dvh bg-(--bg-page) font-sans text-(--text-main) antialiased"
    :data-sales-order-mode="salesOrderEntry"
  >
    <Transition name="sales-fade" mode="out-in">
      <!-- 销售端首屏启封加载（未认证态统一由路由守卫与过期回调导向 /login） -->
      <div
        v-if="loading || !isAuthenticated"
        key="sales-loading"
        data-testid="sales-loading-stage"
        class="flex min-h-dvh items-center justify-center bg-(--bg-page) px-4"
      >
        <AppLoadingStage variant="editorial" />
      </div>

      <!-- 主应用 (已认证) -->
      <div v-else key="sales-app" class="relative">
        <!-- 次级页面统一 Editorial 顶栏（选品首页/搜索页/商品详情页/预订单页内置专属吸顶页眉） -->
        <header
          v-if="showShellHeader"
          class="sticky top-0 z-40 border-b border-(--border-color) pt-[env(safe-area-inset-top)] backdrop-blur-md transition-shadow duration-200"
          :class="shellScrolled ? 'shadow-sm' : ''"
          style="background-color: var(--sales-frosted-nav)"
        >
          <div
            class="mx-auto flex h-14 items-center justify-between px-3 min-[360px]:px-4 sm:px-6"
            :class="shellHeaderWidthClass"
          >
            <div class="flex min-w-0 items-center gap-2.5">
              <AppButton
                v-if="!isSpacesRoot"
                variant="ghost"
                size="sm"
                :aria-label="t('common.back')"
                class="sales-spring-press !size-11 shrink-0 !rounded-full !p-0 text-(--text-main)"
                @click="handleShellBack"
              >
                <template #icon-left>
                  <AppIcon name="chevron-left" class="size-5" />
                </template>
              </AppButton>
              <div class="min-w-0">
                <h1 class="sales-editorial-serif truncate text-lg font-medium text-(--text-main)">{{ pageTitle }}</h1>
                <p v-if="salesperson?.name" class="truncate text-xs text-(--text-muted)">
                  {{
                    activeSalesStore?.name || salesperson.store
                      ? `${activeSalesStore?.name || salesperson.store} · ${salesperson.name}`
                      : salesperson.name
                  }}
                </p>
              </div>
            </div>

            <div class="flex items-center gap-1">
              <AppButton
                v-if="salesperson?.canAccessAdmin || unifiedCanAccessAdmin"
                variant="ghost"
                size="sm"
                class="sales-spring-press !min-h-11 shrink-0 !rounded-full px-2.5 text-xs font-medium text-(--text-secondary) hover:text-(--text-main)"
                :aria-label="t('sidebar.backToAdmin', '返回管理后台')"
                @click="router.push('/admin/dashboard')"
              >
                <template #icon-left>
                  <AppIcon name="squares-2x2" class="size-4" />
                </template>
                <span class="hidden sm:inline">{{ t('sidebar.backToAdmin', '管理后台') }}</span>
              </AppButton>

              <AppButton
                variant="ghost"
                size="sm"
                data-sales-bag-target="true"
                class="sales-spring-press relative !size-11 shrink-0 !rounded-full !p-0 text-(--text-main)"
                :class="{ 'kk-bag-catching': bagCatching }"
                :aria-label="t('sales.bag.title', '预订袋')"
                @click="openPreorderBag"
              >
                <template #icon-left>
                  <AppIcon name="shopping-bag" class="size-5" />
                </template>
                <template #default>
                  <InteractiveBadge
                    :count="displayBagTotalQty"
                    :pulse="bagCatchPulse"
                    class="pointer-events-none absolute top-1 right-0.5"
                  />
                </template>
              </AppButton>

              <AppButton
                variant="ghost"
                size="sm"
                data-sales-notification-trigger="true"
                aria-haspopup="dialog"
                :aria-expanded="showNotifications ? 'true' : 'false'"
                class="sales-spring-press relative !size-11 shrink-0 !rounded-full !p-0 text-(--text-main)"
                :aria-label="t('notification.title')"
                @click="toggleNotifications($event)"
              >
                <template #icon-left>
                  <AppIcon name="bell" class="size-5" />
                </template>
                <template #default>
                  <span
                    v-if="notificationUnreadCount > 0"
                    class="absolute top-2 right-2 size-2 rounded-full border border-(--bg-page)"
                    style="background-color: var(--sales-gold)"
                  />
                </template>
              </AppButton>

              <AppButton
                v-if="isSpacesRoot"
                variant="primary"
                size="sm"
                class="sales-spring-press !min-h-11 !rounded-lg px-3.5 whitespace-nowrap"
                @click="navigateSalesWithMotion(router, '/sales/create', 'forward')"
              >
                <template #icon-left>
                  <AppIcon name="plus" class="size-4" />
                </template>
                {{ t('sales.catalog.newPreOrder', '建新单') }}
              </AppButton>
            </div>
          </div>
        </header>

        <!-- 全局共享通知下拉浮层 -->
        <Transition name="sales-popover">
          <div
            v-if="showNotifications"
            ref="notificationRef"
            role="dialog"
            :aria-label="t('notification.title')"
            tabindex="-1"
            class="fixed inset-x-4 top-[calc(4rem+env(safe-area-inset-top))] z-50 mx-auto max-w-md origin-top-right shadow-2xl focus:outline-none"
          >
            <SalesNotificationList
              :close="closeNotifications"
              :on-navigate="handleNotificationNavigate"
            />
          </div>
        </Transition>

        <!-- 主内容区（保留共享 MobileSalesShell 契约，对列表页启用 keep-alive 以支持返回共享元素转场与滚动保活） -->
        <AppErrorBoundary :reset-key="route.fullPath" @recover="handleBoundaryRecover">
          <MobileSalesShell
            :title="pageTitle"
            :description="salesDescription"
            :hide-header="true"
            :flush="isFlushPage"
            :top-flush="isEditorialMobilePage"
            :bottom-space="shellBottomSpace"
            :max-width="shellMaxWidth"
          >
            <router-view v-slot="{ Component }">
              <keep-alive :include="['SalesCatalogView', 'SalesSearchView', 'SalesFavoritesView', 'SalesListView']">
                <component :is="Component" />
              </keep-alive>
            </router-view>
          </MobileSalesShell>
        </AppErrorBoundary>

        <!-- 底部 5 项简体中文磨砂暖白导航栏（主入口页面展示，沉浸详情、建单页与空间详情隐藏让位） -->
        <SalesBottomNav v-if="showBottomNav" :items="bottomNavItems" />

        <!-- 全局预订袋抽屉（全站任意页一键查看与统一建单） -->
        <SalesPreorderBagDrawer />

        <!-- 全局抛物线飞入预订袋动画叠加层 -->
        <SalesFlyToBagOverlay />

        <!-- 账号与设备安全中心 -->
        <AccountSecurityModal v-model="showAccountSecurity" />
      </div>
    </Transition>
  </div>
</template>

<script setup>
import { ref, nextTick, onMounted, onBeforeUnmount, onUnmounted, computed, provide, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from '@/composables/useI18n';
import { useAuth } from '@/composables/useAuth';
import { usePushNotification } from '@/composables/usePushNotification';
import { useOrders } from '@/composables/useOrders';
import { useSalesOrderStateMachine } from '@/composables/sales/useSalesOrderStateMachine';
import { useNotifications } from '@/composables/useNotifications';
import { useAppRefreshBus } from '@/composables/useAppRefreshBus';
import { useSearchState } from '@/composables/useSearchState';
import { onSalesSessionExpired } from '@/composables/useRequestAdapters';
import { createIdempotencyKeyTracker } from '@/utils/idempotency';
import { navigateSalesWithMotion } from '@/composables/sales/useSalesTransition';
import { useSalesScrollChrome } from '@/composables/sales/useSalesScrollChrome';
import { useSalesPreorderBag } from '@/composables/sales/useSalesPreorderBag';
import { useSalesFlyToBag } from '@/composables/sales/useSalesFlyToBag';
import { useSalesFavorites } from '@/composables/sales/useSalesFavorites';
import AccountSecurityModal from '@/components/AccountSecurityModal.vue';
import SalesNotificationList from '@/components/order/SalesNotificationList.vue';
import SalesPreorderBagDrawer from '@/components/sales/SalesPreorderBagDrawer.vue';
import SalesFlyToBagOverlay from '@/components/sales/SalesFlyToBagOverlay.vue';
import AppErrorBoundary from '@/components/common/AppErrorBoundary.vue';
import AppLoadingStage from '@/components/ui/AppLoadingStage.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import InteractiveBadge from '@/components/ui/InteractiveBadge.vue';
import MobileSalesShell from '@/design-system/patterns/MobileSalesShell.vue';
import SalesBottomNav from '@/design-system/composed/sales/SalesBottomNav.vue';
import { resolveSalesOrderEntry, isSalesOrderV2Enabled } from '@/config/feature-flags';
import { onClickOutside } from '@vueuse/core';

const route = useRoute();
const router = useRouter();

const {
  salesLoading: ordersLoading,
  salesOrders: orders,
  checkSalesAuth,
  logoutSales,
  logoutAllSales,
  loadSalesOrders,
  createSalesOrder,
  getSalesOrder,
  addSalesComment,
  salesPagination: ordersPagination,
  listTruncated: ordersListTruncated,
} = useOrders();

const { t } = useI18n();
const {
  canAccessAdmin: unifiedCanAccessAdmin,
  currentUser: unifiedUser,
  mustChangePassword: unifiedMustChangePassword,
  checkAuth: checkUnifiedAuth,
  clearSessionState: clearUnifiedSessionState,
  logout: unifiedLogout,
  logoutAll: unifiedLogoutAll,
} = useAuth();
const showAccountSecurity = ref(false);
const { requestPermission, showOrderFeedbackNotification } = usePushNotification();
const {
  unreadCount: notificationUnreadCount,
  setSalesMode,
  startPolling: startNotificationPolling,
  stopPolling: stopNotificationPolling,
} = useNotifications();
const { subscribeModule } = useAppRefreshBus();
const {
  itemCount: bagItemCount,
  totalPreorderQty: bagTotalQty,
  lastAddedPulse: bagPulse,
  setSalespersonScope: setBagScope,
  openDrawer: openPreorderBag,
} = useSalesPreorderBag();
const {
  bagCatching,
  bagCatchPulse,
  resolveDisplayBagQty,
  flushFlights,
} = useSalesFlyToBag();
const displayBagTotalQty = computed(() => resolveDisplayBagQty(bagTotalQty.value));
const {
  totalCount: favoriteTotalCount,
  setSalespersonScope: setFavoritesScope,
} = useSalesFavorites();

let stopSalesOrdersRefreshSubscription = null;
let stopSessionExpiredSubscription = null;

// 路由态判定
const normalizedPath = computed(() => route.path.replace(/\/+$/, '') || '/sales');
const isCatalogPage = computed(() => normalizedPath.value === '/sales');
const isSearchPage = computed(() => normalizedPath.value === '/sales/search');
const isFavoritesPage = computed(() => normalizedPath.value === '/sales/favorites');
const isProductDetailPage = computed(() => normalizedPath.value.startsWith('/sales/products/'));
const isCreatePage = computed(() => normalizedPath.value === '/sales/create');
const isOrdersListPage = computed(() => normalizedPath.value === '/sales/orders');
const isOrderDetailPage = computed(
  () =>
    normalizedPath.value.startsWith('/sales/orders/') ||
    normalizedPath.value.startsWith('/sales/detail/')
);
const isStatsPage = computed(() => normalizedPath.value === '/sales/stats');
const isSpacesRoot = computed(() => normalizedPath.value === '/sales/spaces');
const isSpaceDetailPage = computed(() => normalizedPath.value.startsWith('/sales/spaces/'));
const isSpacesPage = computed(() => isSpacesRoot.value || isSpaceDetailPage.value);

// 主选品、搜索、收藏、详情、建单、预订单列表均有专属 Editorial 页眉
const showShellHeader = computed(
  () =>
    !isCatalogPage.value &&
    !isSearchPage.value &&
    !isFavoritesPage.value &&
    !isProductDetailPage.value &&
    !isCreatePage.value &&
    !isOrdersListPage.value
);

// 仅空间详情页全出血移除外层左右/顶部边距（避免 SpaceProductDetail 双倍留白）；商品详情页通过 topFlush 移除顶距并保留安全左右距
const isFlushPage = computed(() => isSpaceDetailPage.value);
const isEditorialMobilePage = computed(
  () =>
    isCatalogPage.value ||
    isSearchPage.value ||
    isFavoritesPage.value ||
    isProductDetailPage.value ||
    isCreatePage.value ||
    isOrdersListPage.value
);
const shellMaxWidth = computed(() => (isSpaceDetailPage.value ? 'xl' : 'lg'));
const shellHeaderWidthClass = computed(() =>
  isSpaceDetailPage.value ? 'max-w-screen-xl' : 'max-w-3xl lg:max-w-5xl xl:max-w-6xl'
);
const { isScrolled: shellScrolled } = useSalesScrollChrome({
  stuckThreshold: 8,
  enabled: showShellHeader,
});

// 沉浸详情、建单页与空间详情隐藏底部导航，让位页面专属吸底操作栏
const showBottomNav = computed(
  () => !isProductDetailPage.value && !isCreatePage.value && !isSpaceDetailPage.value
);
const shellBottomSpace = computed(() => {
  if (isProductDetailPage.value || isCreatePage.value) return 'action';
  if (isSpaceDetailPage.value) return 'none';
  return showBottomNav.value ? 'nav' : 'none';
});

const pageTitle = computed(() => {
  if (isCatalogPage.value) return t('sales.nav.catalog', '选品');
  if (isSearchPage.value) return t('sales.nav.search', '筛选');
  if (isFavoritesPage.value) return t('sales.favorites.title', '我的收藏');
  if (isProductDetailPage.value) return t('sales.detail.pageTitle', '商品详情');
  if (isOrdersListPage.value) return t('sales.orders.title', '我的预订单');
  if (isCreatePage.value) return t('sales.preorder.title', '创建销售预订单');
  if (isOrderDetailPage.value) return t('order.detail.title');
  if (isStatsPage.value) return t('salesStats.title');
  if (isSpacesPage.value) return t('salesSpaces.title');
  return 'B1OCK Index';
});

const salesDescription = computed(() => salesperson.value?.name || '');

const salesOrderV2Enabled = computed(() => isSalesOrderV2Enabled());
const salesOrderEntry = computed(() =>
  salesOrderV2Enabled.value ? resolveSalesOrderEntry() : 'legacy'
);

// 订单检索与状态过滤共享态
const { searchQuery } = useSearchState();
const orderStatusFilter = ref('');

const pendingOrderCount = computed(() => {
  const pendingFromLoaded = orders.value.filter((item) => item?.status === 'pending').length;
  return pendingFromLoaded;
});

const bottomNavItems = computed(() => [
  {
    key: 'catalog',
    to: '/sales',
    icon: 'building-storefront',
    label: t('sales.nav.catalog', '选品'),
    active: isCatalogPage.value,
  },
  {
    key: 'search',
    to: '/sales/search',
    icon: 'adjustments-horizontal',
    label: t('sales.nav.filter', '筛选'),
    active: isSearchPage.value,
  },
  {
    key: 'favorites',
    to: '/sales/favorites',
    icon: 'heart',
    label: t('sales.nav.favorites', '收藏'),
    active: isFavoritesPage.value,
    badge: favoriteTotalCount.value,
  },
  {
    key: 'orders',
    to: '/sales/orders',
    icon: 'shopping-bag',
    label: t('sales.nav.preorders', '预订单'),
    active: isOrdersListPage.value || isOrderDetailPage.value || isStatsPage.value,
    badge: pendingOrderCount.value,
  },
  {
    key: 'spaces',
    to: '/sales/spaces',
    icon: 'squares-2x2',
    label: t('sales.nav.spaces', '空间'),
    active: isSpacesPage.value,
  },
]);

const createOrderIdem = createIdempotencyKeyTracker();

const salesOrderStateMachine = useSalesOrderStateMachine({
  loadOrders: async (payload = {}) => {
    const {
      page = 1,
      append = false,
      search = searchQuery.value,
      status = orderStatusFilter.value,
    } = payload;
    await loadSalesOrders(page, append, search, status);
    return { ok: true, data: { orders: orders.value } };
  },
  createOrder: async (payload) => {
    const explicitKey =
      payload && typeof payload === 'object' && typeof payload.idempotencyKey === 'string'
        ? payload.idempotencyKey
        : undefined;
    const orderPayload =
      payload && typeof payload === 'object'
        ? Object.fromEntries(Object.entries(payload).filter(([key]) => key !== 'idempotencyKey'))
        : payload;
    const idemKey = createOrderIdem.resolve(orderPayload, explicitKey);
    const result = await createSalesOrder(orderPayload, undefined, idemKey);
    if (result === true) {
      createOrderIdem.reset();
      return { ok: true, data: null };
    }
    if (result?.ok) {
      createOrderIdem.reset();
      return { ok: true, data: result.data ?? null };
    }
    return { ok: false, error: result?.error || t('common.networkError') };
  },
  loadDetail: async ({ id } = {}) => {
    if (!id) return { ok: false, error: t('common.loadFailed') };
    const data = await getSalesOrder(id);
    return data ? { ok: true, data } : { ok: false, error: t('common.loadFailed') };
  },
  comment: async ({ id, comment } = {}) => {
    if (!id || !comment) return { ok: false, error: t('common.loadFailed') };
    const ok = await addSalesComment(id, comment);
    return ok ? { ok: true, data: null } : { ok: false, error: t('common.networkError') };
  },
});

// Auth State（纯 HttpOnly 双令牌有状态会话，登录入口统一收敛至 /login）
const loading = ref(true);
const isAuthenticated = ref(false);
const salesperson = ref(null);
const prefillData = ref(null);
const activeSalesStoreId = ref(null);
let authRequestId = 0;

const salesStores = computed(() => {
  const fromProfile = Array.isArray(salesperson.value?.salesStores)
    ? salesperson.value.salesStores
    : [];
  if (fromProfile.length > 0) return fromProfile;
  const fromUnified = Array.isArray(unifiedUser.value?.salesStores)
    ? unifiedUser.value.salesStores
    : [];
  if (fromUnified.length > 0) return fromUnified;
  if (salesperson.value?.storeId && salesperson.value?.store) {
    return [{ id: salesperson.value.storeId, name: salesperson.value.store, code: '' }];
  }
  return [];
});

const activeSalesStore = computed(() => {
  if (!activeSalesStoreId.value) return salesStores.value[0] || null;
  return (
    salesStores.value.find((s) => s.id === activeSalesStoreId.value) ||
    salesStores.value[0] ||
    null
  );
});

const setActiveSalesStoreId = (storeId) => {
  const normalized = String(storeId || '').trim() || null;
  if (!normalized) {
    activeSalesStoreId.value = salesStores.value[0]?.id || null;
    return;
  }
  if (salesStores.value.some((s) => s.id === normalized)) {
    activeSalesStoreId.value = normalized;
  }
};

watch(
  [salesperson, salesStores],
  () => {
    const stores = salesStores.value;
    if (stores.length === 0) {
      activeSalesStoreId.value = salesperson.value?.storeId || null;
      return;
    }
    if (activeSalesStoreId.value && stores.some((s) => s.id === activeSalesStoreId.value)) {
      return;
    }
    const preferred =
      salesperson.value?.storeId && stores.some((s) => s.id === salesperson.value.storeId)
        ? salesperson.value.storeId
        : stores[0].id;
    activeSalesStoreId.value = preferred;
  },
  { immediate: true }
);

// Notifications Logic
const showNotifications = ref(false);
const notificationRef = ref(null);
let lastNotificationTrigger = null;

const restoreNotificationFocus = () => {
  const trigger = lastNotificationTrigger;
  lastNotificationTrigger = null;
  if (trigger && typeof trigger.focus === 'function' && trigger.isConnected) {
    try {
      trigger.focus({ preventScroll: true });
    } catch {
      trigger.focus();
    }
  }
};

const closeNotifications = ({ restoreFocus = true } = {}) => {
  if (!showNotifications.value) return;
  showNotifications.value = false;
  if (restoreFocus) {
    nextTick(restoreNotificationFocus);
  } else {
    lastNotificationTrigger = null;
  }
};

const isNotificationTriggerTarget = (target) => {
  if (!target || typeof target.closest !== 'function') return false;
  if (target.closest('[data-sales-notification-trigger]')) return true;
  const btn = target.closest('button');
  return Boolean(btn && btn.getAttribute('aria-label') === t('notification.title'));
};

onClickOutside(
  notificationRef,
  (event) => {
    if (isNotificationTriggerTarget(event?.target)) return;
    closeNotifications({ restoreFocus: false });
  },
  { ignore: ['[data-sales-notification-trigger]'] }
);

const handleNotificationsKeydown = (e) => {
  if (e.key !== 'Escape' || !showNotifications.value) return;
  e.preventDefault();
  closeNotifications({ restoreFocus: true });
};
onMounted(() => document.addEventListener('keydown', handleNotificationsKeydown));
onBeforeUnmount(() => document.removeEventListener('keydown', handleNotificationsKeydown));

const toggleNotifications = (event) => {
  if (showNotifications.value) {
    closeNotifications({ restoreFocus: true });
    return;
  }
  const trigger =
    event?.currentTarget instanceof HTMLElement
      ? event.currentTarget
      : document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
  lastNotificationTrigger = trigger;
  showNotifications.value = true;
  nextTick(() => {
    notificationRef.value?.focus?.({ preventScroll: true });
  });
};

const handleNotificationNavigate = async (orderId) => {
  closeNotifications({ restoreFocus: false });
  navigateSalesWithMotion(router, `/sales/orders/${orderId}`, 'forward');
};

const handleShellBack = () => {
  if (isOrderDetailPage.value || isStatsPage.value) {
    navigateSalesWithMotion(router, '/sales/orders', 'backward');
    return;
  }
  if (isSpacesPage.value && !isSpacesRoot.value) {
    navigateSalesWithMotion(router, '/sales/spaces', 'backward');
    return;
  }
  navigateSalesWithMotion(router, '/sales', 'backward');
};

const resetToLoggedOutState = () => {
  stopNotificationPolling();
  flushFlights();
  setBagScope(null);
  setFavoritesScope(null);
  showNotifications.value = false;
  isAuthenticated.value = false;
  salesperson.value = null;
};

const redirectToUnifiedLogin = async ({ expired = false, preserveRedirect = true } = {}) => {
  resetToLoggedOutState();
  // 同步清理统一会话内存态，避免跳转 /login 时被 guest 守卫误判为已登录而反弹回 /sales 形成循环
  clearUnifiedSessionState?.();
  const query = {};
  if (preserveRedirect && route.fullPath?.startsWith('/sales')) {
    query.redirect = route.fullPath;
  }
  if (expired) {
    query.reason = 'expired';
  }
  await router.replace(Object.keys(query).length > 0 ? { path: '/login', query } : '/login');
};

const handleLogout = async () => {
  await Promise.allSettled([logoutSales(), unifiedLogout()]);
  await redirectToUnifiedLogin({ expired: false, preserveRedirect: false });
};

const handleLogoutAll = async () => {
  await Promise.allSettled([logoutAllSales(), unifiedLogoutAll()]);
  await redirectToUnifiedLogin({ expired: false, preserveRedirect: false });
};

// Provide shared sales context to all child views
provide('salesContext', {
  orders,
  loading: ordersLoading,
  salesperson,
  salesStores,
  activeSalesStoreId,
  activeSalesStore,
  setActiveSalesStoreId,
  loadOrders: (page = 1, append = false, search = searchQuery.value, status = orderStatusFilter.value) =>
    salesOrderStateMachine.loadOrders({ page, append, search, status }),
  pagination: ordersPagination,
  listTruncated: ordersListTruncated,
  prefillData,
  setPrefillData: (data) => {
    prefillData.value = data;
  },
  searchQuery,
  orderStatusFilter,
  pendingOrderCount,
  notificationUnreadCount,
  toggleNotifications,
  bagItemCount,
  bagTotalQty,
  bagPulse,
  openPreorderBag,
  favoriteTotalCount,
  logout: handleLogout,
  logoutAll: handleLogoutAll,
  canAccessAdmin: computed(() => Boolean(salesperson.value?.canAccessAdmin || unifiedCanAccessAdmin.value)),
  openAccountSecurity: () => {
    showAccountSecurity.value = true;
  },
  handleSessionRevoked: () => {
    void redirectToUnifiedLogin({ expired: true });
  },
  salesOrderMode: salesOrderEntry,
  salesOrderV2Enabled,
  salesOrderStateMachine,
});

const handleBoundaryRecover = async () => {
  if (!isAuthenticated.value) {
    await checkAuth();
    return;
  }
  await salesOrderStateMachine.retry('loadOrders');
};

const activateSalesNotificationMode = (salespersonId) => {
  setSalesMode(salespersonId || 'sales-session');
  startNotificationPolling();
};

// Auth & Init
const checkAuth = async () => {
  const requestId = ++authRequestId;
  const data = await checkSalesAuth();
  if (requestId !== authRequestId) return;
  if (data) {
    isAuthenticated.value = true;
    salesperson.value = data;
    setBagScope(data.id);
    setFavoritesScope(data.id);
    if (!unifiedUser.value) {
      void checkUnifiedAuth().catch(() => {});
    }
    await salesOrderStateMachine.loadOrders();
    if (requestId !== authRequestId) return;
    activateSalesNotificationMode(data.id);
  } else {
    resetToLoggedOutState();
    if (unifiedMustChangePassword?.value) {
      // 保持加载扉页直至懒加载 /change-password 路由切换完成
      await router.replace('/change-password');
      if (requestId === authRequestId && router.currentRoute.value.path.startsWith('/sales')) {
        loading.value = false;
      }
      return;
    }
    await redirectToUnifiedLogin({ expired: false });
    return;
  }
  if (requestId === authRequestId) {
    loading.value = false;
  }
};

onMounted(async () => {
  stopSessionExpiredSubscription = onSalesSessionExpired(() => {
    if (isAuthenticated.value) {
      void redirectToUnifiedLogin({ expired: true });
    }
  });

  stopSalesOrdersRefreshSubscription = subscribeModule('salesOrders', async () => {
    if (isAuthenticated.value) {
      const prevFeedbackIds = new Set(
        orders.value.filter((o) => o.hasNewFeedback).map((o) => o.id)
      );
      await salesOrderStateMachine.loadOrders();

      orders.value.forEach((order) => {
        if (order.hasNewFeedback && !prevFeedbackIds.has(order.id)) {
          showOrderFeedbackNotification(order, () => {
            router.push(`/sales/orders/${order.id}`);
          });
        }
      });
    }
  });

  await checkAuth();
  if (isAuthenticated.value) {
    requestPermission();
  }
});

onUnmounted(() => {
  stopNotificationPolling();
  stopSalesOrdersRefreshSubscription?.();
  stopSalesOrdersRefreshSubscription = null;
  stopSessionExpiredSubscription?.();
  stopSessionExpiredSubscription = null;
});
</script>
