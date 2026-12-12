<template>
  <div
    class="min-h-[calc(100dvh-6rem)] space-y-4"
    :data-sales-order-mode="salesOrderEntry"
    :data-sales-keepalive-restored="keepAliveRestored ? 'true' : undefined"
    @touchstart="handleTouchStart"
    @touchmove="handleTouchMove"
    @touchend="handleTouchEnd"
  >
    <!-- Sticky Editorial Pre-Orders Header (Screen 06: 顶栏始终固定，切状态 Tab 时显示细刷新条) -->
    <SalesStickyHeader :stuck="isScrolled" :loading="isRefetching">
      <div class="min-w-0">
        <h1 class="sales-editorial-serif text-2xl leading-tight font-medium text-(--text-main)">
          {{ t('sales.orders.title', '我的预订单') }}
        </h1>
        <p v-if="advisorCaption" class="mt-0.5 truncate text-xs text-(--text-secondary)">
          {{ advisorCaption }}
        </p>
      </div>

      <template #right>
        <AppButton
          variant="ghost"
          size="sm"
          :aria-label="t('sales.bag.title', '预订袋')"
          class="sales-spring-press relative min-h-11 min-w-11 !size-11 !rounded-full !p-0 text-(--text-main)"
          @click="openPreorderBag"
        >
          <template #icon-left>
            <AppIcon name="shopping-bag" class="size-5" />
          </template>
          <template #default>
            <span
              v-if="bagTotalQty > 0"
              :key="`orders-bag-${bagPulse}`"
              class="sales-editorial-mono sales-num-pop absolute top-1 right-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-semibold text-(--text-inverse)"
              style="background-color: var(--sales-gold-deep)"
            >
              {{ bagTotalQty > 99 ? '99+' : bagTotalQty }}
            </span>
          </template>
        </AppButton>

        <AppButton
          variant="ghost"
          size="sm"
          :aria-label="t('notification.title')"
          class="sales-spring-press relative min-h-11 min-w-11 !size-11 !rounded-full !p-0 text-(--text-main)"
          @click="toggleNotifications"
        >
          <template #icon-left>
            <AppIcon name="bell" class="size-5" />
          </template>
          <template #default>
            <span
              v-if="notificationUnreadCount > 0"
              class="absolute top-2.5 right-2.5 size-2 rounded-full border border-(--bg-page)"
              style="background-color: var(--sales-gold)"
            />
          </template>
        </AppButton>

        <AppButton
          variant="primary"
          size="sm"
          class="sales-spring-press !min-h-11 !rounded-lg px-3.5 whitespace-nowrap"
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
      class="sales-stagger-item overflow-hidden rounded-xl border border-(--border-color) bg-(--bg-card)"
      style="box-shadow: var(--shadow-card); --sales-stagger-idx: 0"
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
              :key="`metric-month-${summaryMetrics.month}`"
              class="sales-editorial-serif sales-num-pop text-xl font-medium text-(--text-main) tabular-nums"
            >
              {{ summaryMetrics.month }}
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
              :key="`metric-pending-${summaryMetrics.pending}`"
              class="sales-editorial-serif sales-num-pop text-xl font-medium tabular-nums"
              style="color: var(--sales-gold-deep)"
            >
              {{ summaryMetrics.pending }}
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
              :key="`metric-total-${summaryMetrics.total}`"
              class="sales-editorial-serif sales-num-pop text-xl font-medium text-(--text-main) tabular-nums"
            >
              {{ summaryMetrics.total }}
            </p>
          </div>
        </div>
      </div>

      <div class="flex items-center justify-end border-t border-(--border-subtle) bg-(--bg-muted)/35 px-3 py-1">
        <AppButton
          variant="ghost"
          size="sm"
          class="sales-spring-press !min-h-11 !rounded-lg px-2.5 text-xs font-medium text-(--text-secondary) hover:text-(--text-main)"
          data-testid="orders-view-stats-btn"
          @click="navigateSalesWithMotion(router, '/sales/stats', 'forward')"
        >
          <template #icon-left>
            <AppIcon name="chart-bar" class="size-4" style="color: var(--sales-gold-deep)" />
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

      <!-- Status Filter Capsules (role="group" 匹配 aria-pressed 语义，热区 >=44px) -->
      <div
        v-scroll-fade-x
        class="sales-editorial-scrollbar-none sales-tab-scroll sales-scroll-fade-x -mx-3 flex items-center gap-2 overflow-x-auto px-3 py-0.5 min-[360px]:-mx-4 min-[360px]:px-4 sm:mx-0 sm:px-0"
        role="group"
        :aria-label="t('sales.orders.statusFilter', '订单状态筛选')"
      >
        <SalesFilterChip
          v-for="tab in statusTabs"
          :key="tab.value"
          :label="tab.label"
          :active="activeStatus === tab.value"
          size="md"
          class="!min-h-11"
          @click="handleStatusSelect(tab.value)"
        />
      </div>

      <!-- 已激活筛选条：明确反馈当前过滤范围并支持一键重置 -->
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
            class="sales-spring-press !min-h-11 shrink-0 !rounded-lg px-2.5 text-xs font-medium"
            style="color: var(--sales-gold-deep)"
            @click="handleClearFilters"
          >
            {{ t('sales.filter.clearAll', '清除筛选') }}
          </AppButton>
        </div>
      </Transition>
    </div>

    <!-- Pull Indicator -->
    <div
      v-if="pullDistance > 0 && !isPulling"
      class="flex items-center justify-center gap-2 overflow-hidden text-xs text-(--text-secondary) transition-all duration-200"
      :style="{ height: `${pullDistance}px`, opacity: Math.min(pullDistance / 50, 1) }"
    >
      <AppIcon
        name="arrow-down"
        class="text-primary size-4 transition-transform duration-200"
        :style="{ transform: pullDistance >= 60 ? 'rotate(180deg)' : 'rotate(0deg)' }"
      />
      <span>
        {{
          pullDistance >= 60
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
import { useRouter } from 'vue-router';
import { navigateSalesWithMotion } from '@/composables/sales/useSalesTransition';
import { useSalesScrollChrome } from '@/composables/sales/useSalesScrollChrome';
import { vScrollFadeX } from '@/composables/sales/useHorizontalScrollFade';
import { useSalesPreorderBag } from '@/composables/sales/useSalesPreorderBag';
import { useI18n } from '@/composables/useI18n';
import { usePullToRefresh } from '@/composables/usePullToRefresh';
import { useInfiniteScroll } from '@/composables/useInfiniteScroll';
import { useSalesOrderApi } from '@/composables/sales/useSalesOrderApi';
import OrderList from '@/components/order/OrderList.vue';
import SearchInput from '@/components/ui/SearchInput.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import SalesFilterChip from '@/design-system/composed/sales/SalesFilterChip.vue';
import SalesStickyHeader from '@/design-system/composed/sales/SalesStickyHeader.vue';

const router = useRouter();
const { t } = useI18n();
const salesApi = useSalesOrderApi();
const { isScrolled } = useSalesScrollChrome({ stuckThreshold: 12 });
const {
  totalPreorderQty: bagTotalQty,
  lastAddedPulse: bagPulse,
  openDrawer: openPreorderBag,
} = useSalesPreorderBag();

// Inject shared state from Sales.vue (Layout)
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

const statsSnapshot = ref({ monthOrders: 0, totalOrders: 0 });
const statsLoading = ref(true);
// 仅在无状态/关键词过滤时刷新基准待审核数，避免切换到其他状态标签后顶部待审核瞬间归零
const baselinePendingCount = ref(null);
let statsRequestId = 0;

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
  return storeName
    ? `${storeName} · ${salesperson.value.name}`
    : salesperson.value.name;
});

const summaryMetrics = computed(() => {
  const currentPending = orders.value.filter(
    (item) => String(item?.status || '').toLowerCase() === 'pending'
  ).length;
  return {
    month: statsSnapshot.value.monthOrders || 0,
    pending:
      hasActiveFilter.value && baselinePendingCount.value !== null
        ? baselinePendingCount.value
        : currentPending,
    total: statsSnapshot.value.totalOrders || pagination?.total || orders.value.length,
  };
});

const statusTabs = computed(() => [
  { value: '', label: t('sales.orders.statusAll', '全部') },
  { value: 'pending', label: t('order.statuses.pending', '待审核') },
  { value: 'confirmed', label: t('order.statuses.confirmed', '已确认') },
  { value: 'production', label: t('order.statuses.production', '备货中') },
  { value: 'fulfilled', label: t('order.statuses.fulfilled', '已完成') },
  { value: 'rejected', label: t('order.statuses.rejected', '已驳回') },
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

const fetchStatsSummary = async () => {
  const reqId = ++statsRequestId;
  try {
    const res = await salesApi.stats();
    if (reqId !== statsRequestId) return;
    if (res?.ok && res.data && typeof res.data === 'object') {
      statsSnapshot.value = {
        monthOrders: Number(res.data.monthOrders || 0),
        totalOrders: Number(res.data.totalOrders || 0),
      };
    }
  } catch {
    /* 统计概览为辅助信息，失败时平滑回退到列表聚合值 */
  } finally {
    if (reqId === statsRequestId) {
      statsLoading.value = false;
    }
  }
};

// Pull to Refresh
const { isPulling, pullDistance, handleTouchStart, handleTouchMove, handleTouchEnd } =
  usePullToRefresh(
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
    if (activeStatus.value) {
      await loadOrders(pagination.page + 1, true, searchQuery.value.trim(), activeStatus.value);
    } else {
      await loadOrders(pagination.page + 1, true, searchQuery.value.trim());
    }
    infiniteScroll.setCanLoadMore(pagination.page < pagination.totalPages);
  },
  { rootMargin: '200px' }
);

// 服务端检索（保持 3 参数兼容契约，有状态筛选时透传第 4 参数）
const handleSearch = async () => {
  if (activeStatus.value) {
    await loadOrders(1, false, searchQuery.value.trim(), activeStatus.value);
  } else {
    await loadOrders(1, false, searchQuery.value.trim());
  }
  infiniteScroll.setCanLoadMore(pagination?.page < pagination?.totalPages);
};

const handleStatusSelect = async (statusVal) => {
  orderStatusFilter.value = statusVal;
  if (statusVal) {
    await loadOrders(1, false, searchQuery.value.trim(), statusVal);
  } else {
    await loadOrders(1, false, searchQuery.value.trim());
  }
  infiniteScroll.setCanLoadMore(pagination?.page < pagination?.totalPages);
};

const handleClearFilters = async () => {
  searchQuery.value = '';
  orderStatusFilter.value = '';
  await loadOrders(1, false, '');
  infiniteScroll.setCanLoadMore(pagination?.page < pagination?.totalPages);
};

let hasMountedOnce = false;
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
  hasMountedOnce = true;
  fetchStatsSummary();
});

onDeactivated(() => {
  cancelKeepAliveRestoreRaf();
  keepAliveRestored.value = true;
});

onActivated(() => {
  if (hasMountedOnce) {
    fetchStatsSummary();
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
  cancelKeepAliveRestoreRaf();
});
</script>
