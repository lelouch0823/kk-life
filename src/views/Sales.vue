<template>
  <div
    class="sales-editorial-theme min-h-dvh bg-(--bg-page) font-sans text-(--text-main) antialiased"
    :data-sales-order-mode="salesOrderEntry"
  >
    <Transition name="sales-fade" mode="out-in">
      <!-- 首屏鉴权加载 -->
      <div
        v-if="loading"
        key="sales-loading"
        data-testid="sales-loading-stage"
        class="flex min-h-dvh items-center justify-center bg-(--bg-page) px-4"
      >
        <AppLoadingStage variant="editorial" />
      </div>

      <!-- 瞬态网络或 5xx 故障恢复屏（绝不误踢登出） -->
      <div
        v-else-if="authError && !isAuthenticated"
        key="sales-auth-error"
        data-testid="sales-auth-error-stage"
        class="flex min-h-dvh items-center justify-center bg-(--bg-page) px-4"
      >
        <div class="w-full max-w-md">
          <AsyncStatePanel
            state="error"
            :title="t('sales.errors.authUnavailableTitle', '暂时无法连接销售工作台')"
            :description="authError"
            @retry="checkAuth"
          />
        </div>
      </div>

      <!-- 未认证等待跳转占位 -->
      <div
        v-else-if="!isAuthenticated"
        key="sales-redirecting"
        data-testid="sales-loading-stage"
        class="flex min-h-dvh items-center justify-center bg-(--bg-page) px-4"
      >
        <AppLoadingStage variant="editorial" />
      </div>

      <!-- 主应用 (已认证) -->
      <div v-else key="sales-app" class="relative">
        <!-- 次级页面统一 Editorial 顶栏 -->
        <header
          v-if="showShellHeader"
          class="sticky top-0 z-40 border-b border-(--border-color) bg-(--sales-frosted-nav) pt-[env(safe-area-inset-top)] backdrop-blur-md transition-shadow duration-200"
          :class="shellScrolled ? 'shadow-sm' : ''"
        >
          <div
            class="mx-auto flex h-14 items-center justify-between pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] min-[360px]:pl-[max(1rem,env(safe-area-inset-left))] min-[360px]:pr-[max(1rem,env(safe-area-inset-right))] sm:pl-[max(1.5rem,env(safe-area-inset-left))] sm:pr-[max(1.5rem,env(safe-area-inset-right))]"
            :class="shellHeaderWidthClass"
          >
            <div class="flex min-w-0 items-center gap-2.5">
              <AppButton
                v-if="!isSpacesRoot"
                variant="ghost"
                size="md"
                icon-only
                shape="pill"
                :aria-label="t('common.back')"
                class="sales-spring-press size-11 text-(--text-main)"
                @click="handleShellBack"
              >
                <template #icon-left>
                  <AppIcon name="chevron-left" class="size-5" />
                </template>
              </AppButton>
              <div class="min-w-0">
                <h1 class="sales-editorial-serif truncate text-lg font-medium text-(--text-main)">
                  {{ pageTitle }}
                </h1>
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
                shape="pill"
                class="sales-spring-press min-h-11 px-2.5 text-xs font-medium text-(--text-secondary) hover:text-(--text-main)"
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
                size="md"
                icon-only
                shape="pill"
                data-sales-bag-target="true"
                class="sales-spring-press relative size-11 text-(--text-main)"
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
                size="md"
                icon-only
                shape="pill"
                data-sales-notification-trigger="true"
                aria-haspopup="dialog"
                :aria-expanded="showNotifications ? 'true' : 'false'"
                class="sales-spring-press relative size-11 text-(--text-main)"
                :aria-label="t('notification.title')"
                @click="toggleNotifications($event)"
              >
                <template #icon-left>
                  <AppIcon name="bell" class="size-5" />
                </template>
                <template #default>
                  <span
                    v-if="notificationUnreadCount > 0"
                    class="absolute top-2 right-2 size-2 rounded-full border border-(--bg-page) bg-(--sales-gold)"
                  />
                </template>
              </AppButton>

              <AppButton
                variant="ghost"
                size="sm"
                icon-only
                shape="pill"
                data-testid="sales-ai-trigger-shell"
                :aria-label="t('sales.ai.trigger')"
                :title="t('sales.ai.trigger')"
                class="sales-spring-press relative h-9 w-10 text-(--text-main)"
                @click="openSalesAI"
              >
                <template #icon-left>
                  <AppIcon name="sparkles" class="size-5" />
                </template>
              </AppButton>

              <AppButton
                v-if="isSpacesRoot"
                variant="primary"
                size="sm"
                class="sales-spring-press min-h-11 px-3.5 whitespace-nowrap"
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

        <!-- 全局共享通知下拉浮层（纳入 Wave 1A useModalStack popover 分层与栈顶 Esc 管理） -->
        <Transition name="sales-popover">
          <div
            v-if="showNotifications"
            ref="notificationRef"
            role="dialog"
            :aria-label="t('notification.title')"
            tabindex="-1"
            :style="{ zIndex: notificationPopoverZIndex }"
            class="fixed inset-x-4 top-[calc(4rem+env(safe-area-inset-top))] mx-auto max-w-md origin-top-right space-y-2 shadow-2xl focus:outline-none"
          >
            <!-- 显式用户手势触发桌面通知授权（绝不在 onMounted 自动弹窗打扰） -->
            <div
              v-if="canRequestPushPermission"
              data-testid="sales-push-permission-banner"
              class="flex items-center justify-between gap-2 rounded-xl border border-(--border-color) bg-(--bg-card) px-3.5 py-2 text-xs shadow-sm"
            >
              <span class="min-w-0 truncate text-(--text-secondary)">
                {{ t('sales.notifications.enablePushHint', '开启桌面提醒，不错过订单审核反馈') }}
              </span>
              <AppButton
                variant="surface"
                size="sm"
                shape="pill"
                class="sales-spring-press min-h-9 px-3 text-xs font-medium"
                data-testid="sales-enable-push-btn"
                @click="handleEnablePushNotifications"
              >
                {{ t('sales.notifications.enablePushBtn', '开启提醒') }}
              </AppButton>
            </div>

            <SalesNotificationList
              :close="closeNotifications"
              :on-navigate="handleNotificationNavigate"
            />
          </div>
        </Transition>

        <!-- 主内容区 -->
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
              <keep-alive
                :include="[
                  'SalesCatalogView',
                  'SalesSearchView',
                  'SalesFavoritesView',
                  'SalesListView',
                ]"
              >
                <component :is="Component" />
              </keep-alive>
            </router-view>
          </MobileSalesShell>
        </AppErrorBoundary>

        <!-- 底部导航栏 -->
        <SalesBottomNav v-if="showBottomNav" :items="bottomNavItems" />

        <!-- 全局预订袋抽屉 -->
        <SalesPreorderBagDrawer />

        <SalesAIChatDrawer v-if="aiDrawerLoaded" v-model:open="aiDrawerOpen" />

        <!-- 全局抛物线飞入预订袋动画叠加层 -->
        <SalesFlyToBagOverlay />

        <!-- 账号与设备安全中心 -->
        <AccountSecurityModal v-model="showAccountSecurity" />
      </div>
    </Transition>
  </div>
</template>

<script setup>
import {
  ref,
  reactive,
  nextTick,
  onMounted,
  onUnmounted,
  computed,
  provide,
  watch,
  defineAsyncComponent,
} from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from '@/composables/useI18n';
import { useAuth } from '@/composables/useAuth';
import { useTheme } from '@/composables/useTheme';
import { useModalStack } from '@/composables/useModalStack';
import { usePushNotification } from '@/composables/usePushNotification';
import { useSalesOrderApi } from '@/composables/sales/useSalesOrderApi';
import {
  useSalesOrderPulse,
  resetSalesOrderPulseState,
} from '@/composables/sales/useSalesOrderPulse';

const SalesAIChatDrawer = defineAsyncComponent(
  () => import('@/components/sales/SalesAIChatDrawer.vue')
);
import { useSalesOrderStateMachine } from '@/composables/sales/useSalesOrderStateMachine';
import { useNotifications } from '@/composables/useNotifications';
import { useAppRefreshBus } from '@/composables/useAppRefreshBus';
import { useSearchState } from '@/composables/useSearchState';
import { navigateSalesWithMotion } from '@/composables/sales/useSalesTransition';
import { useSalesScrollChrome } from '@/composables/sales/useSalesScrollChrome';
import { useSalesPreorderBag } from '@/composables/sales/useSalesPreorderBag';
import { useSalesFlyToBag } from '@/composables/sales/useSalesFlyToBag';
import { useSalesFavorites } from '@/composables/sales/useSalesFavorites';
import { useSalesCatalogCache } from '@/composables/sales/useSalesCatalogCache';
import AccountSecurityModal from '@/components/AccountSecurityModal.vue';
import SalesNotificationList from '@/components/order/SalesNotificationList.vue';
import SalesPreorderBagDrawer from '@/components/sales/SalesPreorderBagDrawer.vue';
import SalesFlyToBagOverlay from '@/components/sales/SalesFlyToBagOverlay.vue';
import AppErrorBoundary from '@/components/common/AppErrorBoundary.vue';
import AsyncStatePanel from '@/components/common/AsyncStatePanel.vue';
import AppLoadingStage from '@/components/ui/AppLoadingStage.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import InteractiveBadge from '@/components/ui/InteractiveBadge.vue';
import MobileSalesShell from '@/design-system/patterns/MobileSalesShell.vue';
import SalesBottomNav from '@/design-system/composed/sales/SalesBottomNav.vue';
import { resolveSalesOrderEntry, isSalesOrderV2Enabled } from '@/config/feature-flags';
import { SALES_ORDER_PAGE_SIZE } from '@/utils/constants';
import { onClickOutside } from '@vueuse/core';

const SALES_LIGHT_THEME_COLOR = '#faf8f5';
const SALES_DARK_THEME_COLOR = '#121110';

const route = useRoute();
const router = useRouter();
const { t } = useI18n();
const { isDark } = useTheme();
const salesApi = useSalesOrderApi();
const { registerLayer, generateModalId } = useModalStack();

const {
  canAccessAdmin: unifiedCanAccessAdmin,
  currentUser: unifiedUser,
  mustChangePassword: unifiedMustChangePassword,
  checkAuth: checkUnifiedAuth,
  clearSessionState: clearUnifiedSessionState,
  onSessionInvalidated: onUnifiedSessionInvalidated,
  logout: unifiedLogout,
  logoutAll: unifiedLogoutAll,
} = useAuth();

const showAccountSecurity = ref(false);
const {
  canRequestPermission: canRequestPushPermission,
  requestPermission: requestPushPermission,
  showOrderFeedbackNotification,
} = usePushNotification();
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
const { bagCatching, bagCatchPulse, resolveDisplayBagQty, flushFlights } = useSalesFlyToBag();
const displayBagTotalQty = computed(() => resolveDisplayBagQty(bagTotalQty.value));
const { totalCount: favoriteTotalCount, setSalespersonScope: setFavoritesScope } =
  useSalesFavorites();
const { setSalespersonScope: setCatalogCacheScope } = useSalesCatalogCache();

// 销售端自有订单列表状态（完全与管理端 useOrders 解耦）
const orders = ref([]);
const ordersLoading = ref(false);
const ordersPagination = reactive({
  page: 1,
  limit: SALES_ORDER_PAGE_SIZE,
  total: 0,
  totalPages: 1,
});
const ordersListTruncated = ref(false);
const baselinePendingCount = ref(null);

let stopSalesOrdersRefreshSubscription = null;
let stopSessionExpiredSubscription = null;
let initialThemeColorContent = null;
let createdThemeColorMeta = null;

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

const showShellHeader = computed(
  () =>
    !isCatalogPage.value &&
    !isSearchPage.value &&
    !isFavoritesPage.value &&
    !isProductDetailPage.value &&
    !isCreatePage.value &&
    !isOrdersListPage.value
);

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

// 独立搜索/筛选页、沉浸详情、建单页与空间详情隐藏底部导航，让位页面专属操作区
const showBottomNav = computed(
  () =>
    !isSearchPage.value &&
    !isProductDetailPage.value &&
    !isCreatePage.value &&
    !isSpaceDetailPage.value
);
const shellBottomSpace = computed(() => {
  if (isProductDetailPage.value || isCreatePage.value) return 'action';
  if (isSpaceDetailPage.value) return 'none';
  return showBottomNav.value ? 'nav' : 'none';
});

// 同步 <html> 显式主题与底栏状态属性 + meta[name="theme-color"]，彻底替代全局 :has() 选择器
const syncDocumentEditorialAttributes = () => {
  if (typeof document === 'undefined' || !document.documentElement) return;
  document.documentElement.setAttribute('data-sales-theme', 'editorial');
  if (shellBottomSpace.value === 'nav' || shellBottomSpace.value === 'action') {
    document.documentElement.setAttribute('data-sales-bottom-chrome', shellBottomSpace.value);
  } else {
    document.documentElement.removeAttribute('data-sales-bottom-chrome');
  }
};

const syncMetaThemeColor = () => {
  if (typeof document === 'undefined' || !document.head) return;
  const targetColor = isDark?.value ? SALES_DARK_THEME_COLOR : SALES_LIGHT_THEME_COLOR;
  let meta = document.querySelector('meta[name="theme-color"]');
  if (!meta) {
    meta = document.createElement('meta');
    meta.setAttribute('name', 'theme-color');
    document.head.appendChild(meta);
    createdThemeColorMeta = meta;
  } else if (initialThemeColorContent === null) {
    initialThemeColorContent = meta.getAttribute('content') || '';
  }
  meta.setAttribute('content', targetColor);
};

watch(shellBottomSpace, syncDocumentEditorialAttributes, { immediate: true });
watch(() => isDark?.value, syncMetaThemeColor, { immediate: true });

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

// 待审核红点：严格以 /api/sales/stats 为单一真源，严禁由第 1 页局部切片覆写
const pendingOrderCount = computed(() => {
  if (baselinePendingCount.value !== null) {
    return baselinePendingCount.value;
  }
  return 0;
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

const aiDrawerOpen = ref(false);
const aiDrawerLoaded = ref(false);
const openSalesAI = () => {
  aiDrawerLoaded.value = true;
  aiDrawerOpen.value = true;
};

let pendingBadgeRequestId = 0;
let ordersRequestSeq = 0;

const { pulseData: orderPulseData, refresh: refreshOrderPulse } = useSalesOrderPulse();

const refreshPendingBadgeFromStats = async () => {
  const reqId = ++pendingBadgeRequestId;
  try {
    const res = await refreshOrderPulse({ force: true });
    if (reqId !== pendingBadgeRequestId) return;
    if (res?.ok && orderPulseData.value) {
      baselinePendingCount.value = Number(orderPulseData.value.pendingOrders || 0);
    }
  } catch {
    // 辅助徽标静默降级
  }
};

const salesOrderStateMachine = useSalesOrderStateMachine({
  loadOrders: async (payload = {}, ctx = {}) => {
    const {
      page = 1,
      append = false,
      search = searchQuery.value,
      status = orderStatusFilter.value,
    } = payload || {};

    const reqSeq = ++ordersRequestSeq;
    ordersLoading.value = true;
    try {
      const res = await salesApi.list(
        {
          page,
          limit: ordersPagination.limit || SALES_ORDER_PAGE_SIZE,
          search: String(search || '').trim(),
          status: String(status || '').trim(),
        },
        ctx?.signal ? { signal: ctx.signal } : undefined
      );

      if (res.aborted || ctx?.signal?.aborted || reqSeq !== ordersRequestSeq) {
        return { ok: false, data: null, error: null, aborted: true };
      }

      if (!res.ok) {
        return {
          ok: false,
          data: null,
          error: res.error || t('common.loadFailed'),
          status: res.status,
        };
      }

      const incoming = Array.isArray(res.data)
        ? res.data
        : Array.isArray(res.data?.orders)
          ? res.data.orders
          : [];

      if (append) {
        const seen = new Set(orders.value.map((o) => o?.id));
        const deduped = incoming.filter((o) => o?.id && !seen.has(o.id));
        orders.value = [...orders.value, ...deduped];
      } else {
        orders.value = incoming;
      }

      if (res.pagination) {
        ordersPagination.page = Number(res.pagination.page || page);
        ordersPagination.limit = Number(res.pagination.limit || SALES_ORDER_PAGE_SIZE);
        ordersPagination.total = Number(res.pagination.total || orders.value.length);
        ordersPagination.totalPages = Math.max(1, Number(res.pagination.totalPages || 1));
        ordersListTruncated.value = Boolean(res.pagination.truncated);
      } else {
        ordersPagination.page = Number(page || 1);
        ordersPagination.total = orders.value.length;
        ordersPagination.totalPages = 1;
        ordersListTruncated.value = false;
      }

      return { ok: true, data: { orders: orders.value }, status: res.status };
    } finally {
      if (reqSeq === ordersRequestSeq) {
        ordersLoading.value = false;
      }
    }
  },
  createOrder: async (payload, ctx = {}) => {
    const orderPayload =
      payload && typeof payload === 'object'
        ? Object.fromEntries(Object.entries(payload).filter(([key]) => key !== 'idempotencyKey'))
        : {};
    const res = await salesApi.create(orderPayload, ctx?.idempotencyKey);
    if (res.ok) {
      void refreshPendingBadgeFromStats();
      return { ok: true, data: res.data ?? null, status: res.status };
    }
    return {
      ok: false,
      data: null,
      error: res.error || t('common.networkError'),
      status: res.status,
    };
  },
  loadDetail: async ({ id } = {}, ctx = {}) => {
    if (!id) return { ok: false, data: null, error: t('common.loadFailed') };
    const res = await salesApi.detail(String(id), ctx?.signal ? { signal: ctx.signal } : undefined);
    if (res.aborted) {
      return { ok: false, data: null, error: null, aborted: true };
    }
    if (res.ok && res.data) {
      return { ok: true, data: res.data, status: res.status };
    }
    return {
      ok: false,
      data: null,
      error: res.error || t('common.loadFailed'),
      status: res.status,
    };
  },
  comment: async ({ id, comment } = {}) => {
    if (!id || !comment) return { ok: false, data: null, error: t('common.loadFailed') };
    const res = await salesApi.comment(String(id), String(comment));
    if (res.ok) {
      return { ok: true, data: res.data ?? null, status: res.status };
    }
    return {
      ok: false,
      data: null,
      error: res.error || t('common.networkError'),
      status: res.status,
    };
  },
});

// Auth State
const loading = ref(true);
const isAuthenticated = ref(false);
const authError = ref('');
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
    salesStores.value.find((s) => s.id === activeSalesStoreId.value) || salesStores.value[0] || null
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

// 跨账号直接切换（含切换后登出）时立即重置订单脉冲缓存；flush: 'sync' 保证先于任何预热请求执行。
// 首次 null -> id 不触发，避免误杀 checkAuth 紧随其后的首屏预热请求。
watch(
  () => salesperson.value?.id || null,
  (nextId, prevId) => {
    if (prevId && prevId !== nextId) {
      resetSalesOrderPulseState();
    }
  },
  { flush: 'sync' }
);

// Notifications Logic（全面接入 Wave 1A useModalStack popover 分层）
const showNotifications = ref(false);
const notificationRef = ref(null);
const notificationLayerId = generateModalId();
let notificationLayerHandle = null;
let lastNotificationTrigger = null;

const notificationPopoverZIndex = computed(() => notificationLayerHandle?.zIndex?.value ?? 200);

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

const unregisterNotificationLayer = () => {
  notificationLayerHandle?.unregister?.();
  notificationLayerHandle = null;
};

const closeNotifications = ({ restoreFocus = true } = {}) => {
  if (!showNotifications.value) return;
  showNotifications.value = false;
  unregisterNotificationLayer();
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
  notificationLayerHandle = registerLayer({
    id: notificationLayerId,
    band: 'popover',
    lockScroll: false,
    onEscape: () => closeNotifications({ restoreFocus: true }),
  });
  nextTick(() => {
    notificationRef.value?.focus?.({ preventScroll: true });
  });
};

const handleEnablePushNotifications = async () => {
  await requestPushPermission();
};

const handleNotificationNavigate = async (orderId) => {
  closeNotifications({ restoreFocus: false });
  navigateSalesWithMotion(router, `/sales/orders/${orderId}`, 'forward');
};

// 子路由切换（如浏览器返回手势或快捷导航）时自动收起悬空的通知浮层
watch(
  () => route.fullPath,
  (nextPath, prevPath) => {
    if (prevPath !== undefined && nextPath !== prevPath && showNotifications.value) {
      closeNotifications({ restoreFocus: false });
    }
  }
);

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
  ordersRequestSeq += 1;
  pendingBadgeRequestId += 1;
  ordersLoading.value = false;
  salesOrderStateMachine.abortActiveQuery?.();
  stopNotificationPolling();
  unregisterNotificationLayer();
  flushFlights();
  setBagScope(null);
  setFavoritesScope(null);
  setCatalogCacheScope(null);
  resetSalesOrderPulseState();
  salesOrderStateMachine.resetCreateIdempotencyKey?.();
  showNotifications.value = false;
  isAuthenticated.value = false;
  salesperson.value = null;
  orders.value = [];
  baselinePendingCount.value = null;
};

const redirectToUnifiedLogin = async ({ expired = false, preserveRedirect = true } = {}) => {
  resetToLoggedOutState();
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

// 登出统一走 /api/v1/auth/logout（与 /api/v1/auth/logout-all）单口，杜绝与旧 /api/sales/auth/logout 双发吊销
const handleLogout = async () => {
  await unifiedLogout();
  resetToLoggedOutState();
  await router.replace('/login');
};

const handleLogoutAll = async () => {
  await unifiedLogoutAll();
  resetToLoggedOutState();
  await router.replace('/login');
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
  loadOrders: (
    page = 1,
    append = false,
    search = searchQuery.value,
    status = orderStatusFilter.value
  ) => salesOrderStateMachine.loadOrders({ page, append, search, status }),
  createOrder: (payload, options) => salesOrderStateMachine.createOrder(payload, options),
  updateOrder: async (id, payload) => {
    if (!id) return { ok: false, data: null, error: t('common.operationFailed') };
    const res = await salesApi.update(String(id), payload);
    if (res.ok) {
      void refreshPendingBadgeFromStats();
      return { ok: true, data: res.data ?? null, status: res.status };
    }
    return {
      ok: false,
      data: null,
      error: res.error || t('common.operationFailed'),
      status: res.status,
    };
  },
  resetCreateIdempotencyKey: () => salesOrderStateMachine.resetCreateIdempotencyKey?.(),
  loadDetail: (id) => salesOrderStateMachine.loadDetail({ id }),
  addComment: (id, comment) => salesOrderStateMachine.comment({ id, comment }),
  pagination: ordersPagination,
  listTruncated: ordersListTruncated,
  prefillData,
  setPrefillData: (data) => {
    prefillData.value = data;
  },
  searchQuery,
  orderStatusFilter,
  pendingOrderCount,
  showNotifications,
  notificationUnreadCount,
  toggleNotifications,
  bagItemCount,
  bagTotalQty,
  bagPulse,
  openPreorderBag,
  favoriteTotalCount,
  logout: handleLogout,
  logoutAll: handleLogoutAll,
  canAccessAdmin: computed(() =>
    Boolean(salesperson.value?.canAccessAdmin || unifiedCanAccessAdmin.value)
  ),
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

// Auth & Init（非阻塞首屏 + 严格区分 401/403 未授权 vs 5xx/网络波动）
const checkAuth = async () => {
  const requestId = ++authRequestId;
  loading.value = true;
  authError.value = '';

  const res = await salesApi.auth();
  if (requestId !== authRequestId) return;

  if (res?.ok && res.data) {
    const profile = res.data;
    isAuthenticated.value = true;
    salesperson.value = profile;
    setBagScope(profile.id);
    setFavoritesScope(profile.id);
    setCatalogCacheScope(profile.id);
    activateSalesNotificationMode(profile.id);
    // 鉴权就绪立即释放首屏，消除子视图等待订单接口的串行瀑布
    loading.value = false;

    if (!unifiedUser.value) {
      void checkUnifiedAuth().catch(() => {});
    }
    // 后台并行预热预订单与待审核红点
    void salesOrderStateMachine.loadOrders();
    void refreshPendingBadgeFromStats();
    return;
  }

  // 仅当服务端明确返回 401/403 或必须改密时才清理会话并跳转登录；5xx/网络抖动展示可重试错误屏
  const status = Number(res?.status || 0);
  const isUnauthorized = status === 401 || status === 403;

  if (unifiedMustChangePassword?.value) {
    resetToLoggedOutState();
    await router.replace('/change-password');
    if (requestId === authRequestId && router.currentRoute.value.path.startsWith('/sales')) {
      loading.value = false;
    }
    return;
  }

  if (isUnauthorized) {
    await redirectToUnifiedLogin({ expired: false });
    return;
  }

  // 5xx 或断网：保留本地会话态与当前路由，提供一键重试
  authError.value = res?.error || t('common.networkErrorRetry', '网络连接异常，请稍后重试');
  loading.value = false;
};

onMounted(async () => {
  syncDocumentEditorialAttributes();
  syncMetaThemeColor();

  // 会话失效路由重定向由 src/router/index.ts 经 useAuth().onSessionInvalidated 统一单源接管；
  // 销售端外壳仅负责同步清理本地轮询、在途飞入动效与分桶状态，杜绝双重 router.replace('/login') 竞态
  stopSessionExpiredSubscription =
    typeof onUnifiedSessionInvalidated === 'function'
      ? onUnifiedSessionInvalidated(() => {
          if (isAuthenticated.value) {
            resetToLoggedOutState();
          }
        })
      : null;

  stopSalesOrdersRefreshSubscription = subscribeModule('salesOrders', async () => {
    if (isAuthenticated.value) {
      const prevFeedbackIds = new Set(
        orders.value.filter((o) => o.hasNewFeedback).map((o) => o.id)
      );
      await salesOrderStateMachine.loadOrders();
      void refreshPendingBadgeFromStats();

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
});

onUnmounted(() => {
  authRequestId += 1;
  unregisterNotificationLayer();
  stopNotificationPolling();
  flushFlights();
  setBagScope(null);
  setFavoritesScope(null);
  setCatalogCacheScope(null);
  stopSalesOrdersRefreshSubscription?.();
  stopSalesOrdersRefreshSubscription = null;
  stopSessionExpiredSubscription?.();
  stopSessionExpiredSubscription = null;

  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.removeAttribute('data-sales-theme');
    document.documentElement.removeAttribute('data-sales-bottom-chrome');
    document.documentElement.removeAttribute('data-sales-keyboard-open');
  }
  if (createdThemeColorMeta && createdThemeColorMeta.parentNode) {
    createdThemeColorMeta.parentNode.removeChild(createdThemeColorMeta);
    createdThemeColorMeta = null;
  } else if (initialThemeColorContent !== null && typeof document !== 'undefined') {
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      meta.setAttribute('content', initialThemeColorContent);
    }
  }
});
</script>
