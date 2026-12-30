<template>
  <div
    class="min-h-[calc(100dvh-6rem)] space-y-4"
    :data-sales-order-mode="salesOrderEntry"
    :data-sales-keepalive-restored="keepAliveRestored ? 'true' : undefined"
    @touchstart="handleTouchStart"
    @touchmove="handleTouchMove"
    @touchend="handleTouchEnd"
    @touchcancel="handleTouchCancel"
  >
    <!-- Sticky Editorial Pre-Orders Header -->
    <SalesStickyHeader :stuck="isScrolled" :loading="isRefetching">
      <div class="min-w-0">
        <h1
          tabindex="-1"
          data-sales-list-heading="true"
          class="sales-editorial-serif text-2xl leading-tight font-medium text-(--text-main) focus:outline-none"
        >
          {{ t('sales.orders.title', '我的预订单') }}
        </h1>
        <p v-if="advisorCaption" class="mt-0.5 truncate text-xs text-(--text-secondary)">
          {{ advisorCaption }}
        </p>
      </div>

      <template #right>
        <AppButton
          variant="ghost"
          size="md"
          icon-only
          shape="pill"
          data-sales-bag-target="true"
          :aria-label="t('sales.bag.title', '预订袋')"
          class="sales-spring-press relative size-11 min-h-11 min-w-11 text-(--text-main)"
          :class="{ 'kk-bag-catching': bagCatching }"
          @click="openPreorderBag"
        >
          <template #icon-left>
            <AppIcon name="shopping-bag" class="size-5" />
          </template>
          <template #default>
            <InteractiveBadge
              :count="displayBagTotalQty"
              :pulse="bagCatchPulse || bagPulse"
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
          :aria-label="t('notification.title')"
          class="sales-spring-press relative size-11 min-h-11 min-w-11 text-(--text-main)"
          @click="toggleNotifications($event)"
        >
          <template #icon-left>
            <AppIcon name="bell" class="size-5" />
          </template>
          <template #default>
            <span
              v-if="notificationUnreadCount > 0"
              class="absolute top-2.5 right-2.5 size-2 rounded-full border border-(--bg-page) bg-(--sales-gold)"
            />
          </template>
        </AppButton>

        <AppButton
          variant="primary"
          size="sm"
          class="sales-spring-press min-h-11 px-3.5 whitespace-nowrap"
          @click="navigateSalesWithMotion(router, '/sales/create', 'forward')"
        >
          <template #icon-left>
            <AppIcon name="plus" class="size-4" />
          </template>
          {{ t('sales.orders.createBtn', '建新单') }}
        </AppButton>
      </template>
    </SalesStickyHeader>

    <!-- Compact 3-Column Editorial Summary Strip + Stats Shortcut -->
    <section
      class="sales-stagger-item overflow-hidden rounded-xl border border-(--border-color) bg-(--bg-card) shadow-card"
      style="--sales-stagger-idx: 0"
    >
      <div class="grid grid-cols-3 divide-x divide-(--border-color) py-3 text-center">
        <div class="px-2">
          <p class="text-[11px] text-(--text-secondary)">
            {{ t('sales.orders.metricMonth', '本月累计') }}
          </p>
          <div class="mt-0.5 flex h-7 items-center justify-center">
            <span
              v-if="statsLoading"
              class="sales-skeleton-shimmer inline-block h-5 w-10 rounded"
            />
            <p
              v-else
              class="sales-editorial-serif text-xl font-medium text-(--text-main) tabular-nums"
            >
              <RollingNumber :value="summaryMetrics.month" />
            </p>
          </div>
        </div>
        <div class="px-2">
          <p class="text-[11px] text-(--text-secondary)">
            {{ t('sales.orders.metricPending', '待审核') }}
          </p>
          <div class="mt-0.5 flex h-7 items-center justify-center">
            <span
              v-if="statsLoading && summaryMetrics.pending === 0 && loading"
              class="sales-skeleton-shimmer inline-block h-5 w-10 rounded"
            />
            <p
              v-else
              class="sales-editorial-serif text-xl font-medium text-(--sales-gold-deep) tabular-nums"
            >
              <RollingNumber :value="summaryMetrics.pending" />
            </p>
          </div>
        </div>
        <div class="px-2">
          <p class="text-[11px] text-(--text-secondary)">
            {{ t('sales.orders.metricTotal', '累计订单') }}
          </p>
          <div class="mt-0.5 flex h-7 items-center justify-center">
            <span
              v-if="statsLoading"
              class="sales-skeleton-shimmer inline-block h-5 w-10 rounded"
            />
            <p
              v-else
              class="sales-editorial-serif text-xl font-medium text-(--text-main) tabular-nums"
            >
              <RollingNumber :value="summaryMetrics.total" />
            </p>
          </div>
        </div>
      </div>

      <div
        class="flex items-center justify-end border-t border-(--border-subtle) bg-(--bg-muted)/35 px-3 py-1"
      >
        <AppButton
          variant="ghost"
          size="sm"
          class="sales-spring-press min-h-11 px-2.5 text-xs font-medium text-(--text-secondary) hover:text-(--text-main)"
          data-testid="orders-view-stats-btn"
          @click="navigateSalesWithMotion(router, '/sales/stats', 'forward')"
        >
          <template #icon-left>
            <AppIcon name="chart-bar" class="size-4 text-(--sales-gold-deep)" />
          </template>
          {{ t('sales.orders.viewStats', '业绩统计') }}
          <template #icon-right>
            <AppIcon name="chevron-right" class="size-3.5" />
          </template>
        </AppButton>
      </div>
    </section>

    <!-- Search Bar + Status Filter Capsules -->
    <div class="space-y-3">
      <SearchInput
        v-model="searchQuery"
        :placeholder="t('sales.orders.searchPlaceholder', '搜索单号、商品名称或 SKU')"
        input-class="!h-11 !rounded-lg !border-(--border-color) !bg-(--bg-muted)"
        :debounce="300"
        @search="handleSearch"
      />

      <!-- Status Filter Capsules -->
      <div
        v-scroll-fade-x
        class="sales-editorial-scrollbar-none sales-tab-scroll sales-scroll-fade-x -mx-3 flex items-center gap-2 overflow-x-auto px-3 py-1 min-[360px]:-mx-4 min-[360px]:px-4 sm:mx-0 sm:px-0"
        role="group"
        :aria-label="t('sales.orders.statusFilter', '订单状态筛选')"
      >
        <SalesFilterChip
          v-for="tab in statusTabs"
          :key="tab.value"
          :label="tab.label"
          :active="activeStatus === tab.value"
          size="md"
          @click="handleStatusSelect(tab.value)"
        />
      </div>

      <!-- 已激活筛选条 -->
      <Transition name="sales-fade">
        <div
          v-if="hasActiveFilter"
          class="flex items-center justify-between gap-2 rounded-lg border border-(--border-subtle) bg-(--bg-card) px-3 py-1.5 text-xs"
          data-testid="orders-active-filter-bar"
        >
          <span class="truncate text-(--text-secondary)">
            {{ activeFilterCaption }}
          </span>
          <AppButton
            variant="ghost"
            size="sm"
            class="sales-spring-press min-h-11 px-2.5 text-xs font-medium text-(--sales-gold-deep)"
            @click="handleClearFilters"
          >
            {{ t('sales.filter.clearAll', '清除筛选') }}
          </AppButton>
        </div>
      </Transition>
    </div>

    <!-- Pull Indicator（拖拽期间关闭高度过渡防止手势粘滞，松手后平滑回弹） -->
    <div
      v-if="pullDistance > 0 && !isPulling"
      class="flex items-center justify-center gap-2 overflow-hidden text-xs text-(--text-secondary)"
      :class="isDragging ? '' : 'transition-[height,opacity] duration-200'"
      :style="{ height: `${pullDistance}px`, opacity: Math.min(pullDistance / 50, 1) }"
    >
      <AppIcon
        name="arrow-down"
        class="text-primary size-4 transition-transform duration-200"
        :style="{ transform: pullDistance >= pullThreshold ? 'rotate(180deg)' : 'rotate(0deg)' }"
      />
      <span>
        {{
          pullDistance >= pullThreshold
            ? t('sales.orders.releaseToRefresh', '松开立即刷新')
            : t('sales.orders.pullToRefresh', '下拉刷新预订单')
        }}
      </span>
    </div>

    <div
      class="transition-opacity duration-200"
      :class="isRefetching ? 'opacity-60' : 'opacity-100'"
      :aria-busy="isRefetching"
    >
      <OrderList
        :orders="displayedOrders"
        :loading="loading && displayedOrders.length === 0"
        :error="listError"
        :is-pulling="isPulling"
        :loading-more="infiniteScroll.isLoading.value"
        :filtered="hasActiveFilter"
        @refresh="handleRefresh"
        @view="handleViewOrder"
        @clear-filter="handleClearFilters"
      />
    </div>

    <!-- Infinite Scroll Trigger -->
    <div class="pb-4">
      <div
        v-if="infiniteScroll.canLoadMore.value"
        :ref="(el) => (infiniteScroll.triggerRef.value = el)"
        class="h-10 w-full"
      ></div>
      <div
        v-else-if="orders.length > 0 && !infiniteScroll.canLoadMore.value"
        class="sales-editorial-mono py-4 text-center text-xs text-(--text-muted)"
      >
        {{ t('common.total') }} {{ pagination?.total || orders.length }} {{ t('common.items') }}
        <div v-if="listTruncated" class="mt-1 font-sans text-xs">
          {{ t('order.listTruncatedHint') }}
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import {
  inject,
  computed,
  ref,
  watch,
  onMounted,
  onActivated,
  onDeactivated,
  onBeforeUnmount,
} from 'vue';
import { useRouter, useRoute } from 'vue-router';
import { normalizeSalesOrderStatusQuery } from '@/utils/sales-order-status-query';
import { navigateSalesWithMotion } from '@/composables/sales/useSalesTransition';
import { useSalesScrollChrome } from '@/composables/sales/useSalesScrollChrome';
import { vScrollFadeX } from '@/composables/sales/useHorizontalScrollFade';
import { useSalesPreorderBag } from '@/composables/sales/useSalesPreorderBag';
import { useSalesFlyToBag } from '@/composables/sales/useSalesFlyToBag';
import { useI18n } from '@/composables/useI18n';
import { usePullToRefresh } from '@/composables/usePullToRefresh';
import { useInfiniteScroll } from '@/composables/useInfiniteScroll';
import { useSalesOrderApi } from '@/composables/sales/useSalesOrderApi';
import OrderList from '@/components/order/OrderList.vue';
import SearchInput from '@/components/ui/SearchInput.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import InteractiveBadge from '@/components/ui/InteractiveBadge.vue';
import RollingNumber from '@/components/ui/RollingNumber.vue';
import SalesFilterChip from '@/design-system/composed/sales/SalesFilterChip.vue';
import SalesStickyHeader from '@/design-system/composed/sales/SalesStickyHeader.vue';

defineOptions({ name: 'SalesListView' });

const router = useRouter();
const route = useRoute();
const { t } = useI18n();
const salesApi = useSalesOrderApi();
const { isScrolled } = useSalesScrollChrome({ stuckThreshold: 12 });
const {
  totalPreorderQty: bagTotalQty,
  lastAddedPulse: bagPulse,
  openDrawer: openPreorderBag,
} = useSalesPreorderBag();
const { bagCatching, bagCatchPulse, resolveDisplayBagQty } = useSalesFlyToBag();
const displayBagTotalQty = computed(() => resolveDisplayBagQty(bagTotalQty.value));

const salesContext = inject('salesContext', {});
const {
  orders = ref([]),
  loading = ref(false),
  salesperson = ref(null),
  activeSalesStore = ref(null),
  loadOrders = async () => {},
  pagination = { page: 1, totalPages: 1, total: 0 },
  listTruncated = ref(false),
  searchQuery = ref(''),
  orderStatusFilter = ref(''),
  pendingOrderCount: contextPendingOrderCount = null,
  showNotifications = ref(false),
  notificationUnreadCount = ref(0),
  toggleNotifications = () => {},
  salesOrderMode = ref('legacy'),
  salesOrderStateMachine = null,
} = salesContext;

const salesOrderEntry = computed(() => salesOrderMode.value || 'legacy');
const listError = computed(() => salesOrderStateMachine?.error?.value || '');
const displayedOrders = computed(() => orders.value);
const isRefetching = computed(() => Boolean(loading.value && displayedOrders.value.length > 0));
const activeStatus = computed(() => orderStatusFilter.value || '');
const hasActiveFilter = computed(() =>
  Boolean(activeStatus.value || String(searchQuery.value || '').trim())
);

const statsSnapshot = ref({ monthOrders: 0, totalOrders: 0, pendingOrders: null });
const statsLoading = ref(true);
const baselinePendingCount = ref(null);
let statsRequestId = 0;
let statsAbortController = null;

watch(
  [orders, loading, activeStatus, searchQuery],
  () => {
    if (!loading.value && !activeStatus.value && !String(searchQuery.value || '').trim()) {
      baselinePendingCount.value = orders.value.filter(
        (item) => String(item?.status || '').toLowerCase() === 'pending'
      ).length;
    }
  },
  { immediate: true }
);

const advisorCaption = computed(() => {
  if (!salesperson.value?.name) return '';
  const storeName = String(activeSalesStore?.value?.name || salesperson.value.store || '').trim();
  return storeName ? `${storeName} · ${salesperson.value.name}` : salesperson.value.name;
});

const summaryMetrics = computed(() => {
  const currentPending = orders.value.filter(
    (item) => String(item?.status || '').toLowerCase() === 'pending'
  ).length;
  const authoritativePending =
    typeof statsSnapshot.value.pendingOrders === 'number' && statsSnapshot.value.pendingOrders >= 0
      ? statsSnapshot.value.pendingOrders
      : contextPendingOrderCount &&
          typeof contextPendingOrderCount.value === 'number' &&
          contextPendingOrderCount.value > 0
        ? contextPendingOrderCount.value
        : null;
  const resolvedPending =
    authoritativePending !== null
      ? authoritativePending
      : hasActiveFilter.value && baselinePendingCount.value !== null
        ? baselinePendingCount.value
        : currentPending;

  return {
    month: statsSnapshot.value.monthOrders || 0,
    pending: resolvedPending,
    total: statsSnapshot.value.totalOrders || pagination?.total || orders.value.length,
  };
});

const statusTabs = computed(() => [
  { value: '', label: t('sales.orders.statusAll', '全部') },
  { value: 'pending', label: t('order.statuses.pending', '待审核') },
  { value: 'confirmed', label: t('order.statuses.confirmed', '已确认') },
  { value: 'production', label: t('order.statuses.production', '备货中') },
  { value: 'shipping', label: t('order.statuses.shipping', '在途') },
  { value: 'in_progress', label: t('sales.orders.statusInProgress', '跟进中') },
  { value: 'arrived', label: t('order.statuses.arrived', '已到货') },
  { value: 'fulfilled', label: t('order.statuses.fulfilled', '已完成') },
  { value: 'rejected', label: t('order.statuses.rejected', '已驳回') },
  { value: 'void', label: t('order.statuses.void', '已作废') },
]);

const activeFilterCaption = computed(() => {
  const parts = [];
  if (activeStatus.value) {
    const matched = statusTabs.value.find((tab) => tab.value === activeStatus.value);
    if (matched) parts.push(matched.label);
  }
  const q = String(searchQuery.value || '').trim();
  if (q) parts.push(`“${q}”`);
  const total = pagination?.total ?? orders.value.length;
  return `${parts.join(' · ')}（${total}）`;
});

const abortStatsRequest = () => {
  if (statsAbortController) {
    statsAbortController.abort();
    statsAbortController = null;
  }
};

const fetchStatsSummary = async () => {
  abortStatsRequest();
  const reqId = ++statsRequestId;
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  statsAbortController = controller;
  try {
    const res = await salesApi.stats(controller ? { signal: controller.signal } : undefined);
    if (reqId !== statsRequestId || res?.aborted) return;
    if (res?.ok && res.data && typeof res.data === 'object') {
      const rawPending = Number(res.data.pendingOrders ?? res.data.pending);
      statsSnapshot.value = {
        monthOrders: Number(res.data.monthOrders || 0),
        totalOrders: Number(res.data.totalOrders || 0),
        pendingOrders:
          Number.isFinite(rawPending) && rawPending >= 0 ? Math.trunc(rawPending) : null,
      };
    }
  } catch {
    /* 统计概览为辅助信息，失败时平滑回退到列表聚合值 */
  } finally {
    if (statsAbortController === controller) {
      statsAbortController = null;
    }
    if (reqId === statsRequestId) {
      statsLoading.value = false;
    }
  }
};

const syncInfiniteScrollBounds = () => {
  infiniteScroll.reset();
  infiniteScroll.setCanLoadMore(Boolean(pagination && pagination.page < pagination.totalPages));
};

// Pull to Refresh
const {
  isPulling,
  isDragging,
  pullDistance,
  threshold: pullThreshold,
  handleTouchStart,
  handleTouchMove,
  handleTouchEnd,
  handleTouchCancel,
} = usePullToRefresh(
  async () => {
    await handleRefresh();
  },
  { threshold: 60 }
);

const handleRefresh = async () => {
  if (activeStatus.value) {
    await loadOrders(1, false, searchQuery.value.trim(), activeStatus.value);
  } else {
    await loadOrders(1, false, searchQuery.value.trim());
  }
  // 修复下拉刷新后未重置无限滚动状态导致后续无法继续加载的问题
  syncInfiniteScrollBounds();
  await fetchStatsSummary();
};

const handleViewOrder = (order) => {
  if (order.hasNewFeedback) {
    order.hasNewFeedback = false;
  }
  navigateSalesWithMotion(router, `/sales/orders/${order.id}`, 'forward');
};

// Infinite Scroll
const infiniteScroll = useInfiniteScroll(
  async () => {
    if (!pagination || pagination.page >= pagination.totalPages) {
      infiniteScroll.setCanLoadMore(false);
      return;
    }
    const res = activeStatus.value
      ? await loadOrders(pagination.page + 1, true, searchQuery.value.trim(), activeStatus.value)
      : await loadOrders(pagination.page + 1, true, searchQuery.value.trim());
    if (res && res.ok === false && !res.aborted) {
      throw new Error(res.error || 'load_more_failed');
    }
    infiniteScroll.setCanLoadMore(pagination.page < pagination.totalPages);
  },
  { rootMargin: '200px' }
);

const handleSearch = async () => {
  if (activeStatus.value) {
    await loadOrders(1, false, searchQuery.value.trim(), activeStatus.value);
  } else {
    await loadOrders(1, false, searchQuery.value.trim());
  }
  syncInfiniteScrollBounds();
};

const syncStatusToRouteQuery = (statusVal) => {
  if (typeof router?.replace !== 'function') return;
  const currentRaw = Array.isArray(route?.query?.status)
    ? String(route.query.status[0] || '')
    : String(route?.query?.status || '');
  const nextRaw = String(statusVal || '');
  if (currentRaw === nextRaw) return;
  try {
    const nextQuery = { ...(route?.query || {}) };
    if (nextRaw) nextQuery.status = nextRaw;
    else delete nextQuery.status;
    Promise.resolve(
      router.replace({ path: route?.path || '/sales/orders', query: nextQuery })
    ).catch(() => {});
  } catch {
    // 忽略测试中 mock router 或导航守卫拒绝
  }
};

const handleStatusSelect = async (statusVal) => {
  orderStatusFilter.value = statusVal;
  syncStatusToRouteQuery(statusVal);
  if (statusVal) {
    await loadOrders(1, false, searchQuery.value.trim(), statusVal);
  } else {
    await loadOrders(1, false, searchQuery.value.trim());
  }
  syncInfiniteScrollBounds();
};

const handleClearFilters = async () => {
  searchQuery.value = '';
  orderStatusFilter.value = '';
  syncStatusToRouteQuery('');
  await loadOrders(1, false, '');
  syncInfiniteScrollBounds();
};

// URL ?status= 预选（支持 pending/arrived 单状态与 in_progress/completed 分组别名，Keep-Alive 安全）
let isListActive = true;
let pendingRouteStatusReload = false;

const applyStatusQueryFromRoute = async ({ force = false } = {}) => {
  const rawQuery = Array.isArray(route?.query?.status)
    ? route.query.status[0]
    : route?.query?.status;
  if (!rawQuery) return false;
  const mapped = normalizeSalesOrderStatusQuery(rawQuery);

  if (!isListActive) {
    if (orderStatusFilter.value !== mapped || force) {
      orderStatusFilter.value = mapped;
      pendingRouteStatusReload = true;
    }
    return false;
  }

  const changed = orderStatusFilter.value !== mapped;
  if (!changed && !force) return false;
  orderStatusFilter.value = mapped;
  await loadOrders(1, false, searchQuery.value.trim(), mapped);
  syncInfiniteScrollBounds();
  return true;
};

watch(
  () => route?.query?.status,
  (next, prev) => {
    if (next === prev) return;
    const mapped = normalizeSalesOrderStatusQuery(next);
    // 自身 handleStatusSelect 同步 URL 时 filter 已等于目标值，不重复触发请求
    if (next && mapped === orderStatusFilter.value && isListActive) return;
    void applyStatusQueryFromRoute({ force: true });
  }
);

// Keep-Alive 首次挂载伴随 onActivated 时跳过重复 fetchStatsSummary，仅在切走再切回后刷新
let wasDeactivated = false;
const keepAliveRestored = ref(false);
let keepAliveRestoreRaf1 = null;
let keepAliveRestoreRaf2 = null;

const cancelKeepAliveRestoreRaf = () => {
  if (typeof cancelAnimationFrame !== 'function') return;
  if (keepAliveRestoreRaf1 !== null) {
    cancelAnimationFrame(keepAliveRestoreRaf1);
    keepAliveRestoreRaf1 = null;
  }
  if (keepAliveRestoreRaf2 !== null) {
    cancelAnimationFrame(keepAliveRestoreRaf2);
    keepAliveRestoreRaf2 = null;
  }
};

onMounted(() => {
  isListActive = true;
  infiniteScroll.setCanLoadMore(Boolean(pagination && pagination.page < pagination.totalPages));
  void applyStatusQueryFromRoute({ force: false });
  void fetchStatsSummary();
});

onDeactivated(() => {
  isListActive = false;
  wasDeactivated = true;
  abortStatsRequest();
  cancelKeepAliveRestoreRaf();
  keepAliveRestored.value = true;
});

onActivated(() => {
  const reactivated = wasDeactivated;
  isListActive = true;
  if (wasDeactivated) {
    wasDeactivated = false;
    void fetchStatsSummary();
  }
  if (pendingRouteStatusReload) {
    pendingRouteStatusReload = false;
    void applyStatusQueryFromRoute({ force: true });
  } else if (reactivated) {
    void applyStatusQueryFromRoute({ force: false });
  }
  if (keepAliveRestored.value) {
    if (typeof requestAnimationFrame === 'function') {
      cancelKeepAliveRestoreRaf();
      keepAliveRestoreRaf1 = requestAnimationFrame(() => {
        keepAliveRestoreRaf1 = null;
        keepAliveRestoreRaf2 = requestAnimationFrame(() => {
          keepAliveRestoreRaf2 = null;
          keepAliveRestored.value = false;
        });
      });
    } else {
      keepAliveRestored.value = false;
    }
  }
});

onBeforeUnmount(() => {
  abortStatsRequest();
  cancelKeepAliveRestoreRaf();
});
</script>
