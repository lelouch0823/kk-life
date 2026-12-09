<template>
  <div
    class="min-h-[calc(100dvh-6rem)] space-y-4"
    :data-sales-order-mode="salesOrderEntry"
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
          class="sales-spring-press relative min-h-11 min-w-11 !size-10 !rounded-full !p-0 text-(--text-main)"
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
          class="sales-spring-press relative min-h-11 min-w-11 !size-10 !rounded-full !p-0 text-(--text-main)"
          @click="toggleNotifications"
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
          variant="primary"
          size="sm"
          class="sales-spring-press !h-10 !rounded-lg px-3.5 whitespace-nowrap"
          @click="navigateSalesWithMotion(router, '/sales/create', 'forward')"
        >
          <template #icon-left>
            <AppIcon name="plus" class="size-4" />
          </template>
          {{ t('sales.orders.createBtn', '建新单') }}
        </AppButton>
      </template>
    </SalesStickyHeader>

    <!-- Compact 3-Column Editorial Summary Strip -->
    <section
      class="sales-stagger-item grid grid-cols-3 divide-x divide-(--border-color) rounded-lg border border-(--border-color) bg-(--bg-card) py-3 text-center"
      style="box-shadow: var(--shadow-card); --sales-stagger-idx: 0"
    >
      <div class="px-2">
        <p class="text-[11px] text-(--text-secondary)">
          {{ t('sales.orders.metricMonth', '本月累计') }}
        </p>
        <p class="sales-editorial-serif mt-0.5 text-xl font-medium text-(--text-main)">
          {{ summaryMetrics.month }}
        </p>
      </div>
      <div class="px-2">
        <p class="text-[11px] text-(--text-secondary)">
          {{ t('sales.orders.metricPending', '待审核') }}
        </p>
        <p
          class="sales-editorial-serif mt-0.5 text-xl font-medium"
          style="color: var(--sales-gold-deep)"
        >
          {{ summaryMetrics.pending }}
        </p>
      </div>
      <div class="px-2">
        <p class="text-[11px] text-(--text-secondary)">
          {{ t('sales.orders.metricTotal', '累计订单') }}
        </p>
        <p class="sales-editorial-serif mt-0.5 text-xl font-medium text-(--text-main)">
          {{ summaryMetrics.total }}
        </p>
      </div>
    </section>

    <!-- Search Bar -->
    <div class="space-y-3">
      <SearchInput
        v-model="searchQuery"
        :placeholder="t('sales.orders.searchPlaceholder', '搜索单号、商品名称或 SKU')"
        input-class="!h-11 !rounded-lg !border-(--border-color) !bg-(--bg-muted) text-sm"
        :debounce="300"
        @search="handleSearch"
      />

      <!-- Status Filter Capsules -->
      <div
        class="sales-editorial-scrollbar-none -mx-4 flex items-center gap-2 overflow-x-auto px-4 py-0.5 sm:mx-0 sm:px-0"
        role="tablist"
        :aria-label="t('sales.orders.statusFilter', '订单状态筛选')"
      >
        <SalesFilterChip
          v-for="tab in statusTabs"
          :key="tab.value"
          :label="tab.label"
          :active="activeStatus === tab.value"
          size="sm"
          @click="handleStatusSelect(tab.value)"
        />
      </div>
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
        @refresh="handleRefresh"
        @view="handleViewOrder"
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
        class="py-4 text-center text-xs text-(--text-muted)"
      >
        {{ t('common.total') }} {{ pagination?.total || orders.length }} {{ t('common.items') }}
        <div v-if="listTruncated" class="mt-1 text-xs">
          {{ t('order.listTruncatedHint') }}
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { inject, computed, ref, onMounted, onActivated } from 'vue';
import { useRouter } from 'vue-router';
import { navigateSalesWithMotion } from '@/composables/sales/useSalesTransition';
import { useSalesScrollChrome } from '@/composables/sales/useSalesScrollChrome';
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

const statsSnapshot = ref({ monthOrders: 0, totalOrders: 0 });

const advisorCaption = computed(() => {
  if (!salesperson.value?.name) return '';
  return salesperson.value.store
    ? `${salesperson.value.store} · ${salesperson.value.name}`
    : salesperson.value.name;
});

const summaryMetrics = computed(() => ({
  month: statsSnapshot.value.monthOrders || 0,
  pending: orders.value.filter((item) => item?.status === 'pending').length,
  total: statsSnapshot.value.totalOrders || pagination?.total || orders.value.length,
}));

const statusTabs = computed(() => [
  { value: '', label: t('sales.orders.statusAll', '全部') },
  { value: 'pending', label: t('order.statuses.pending', '待审核') },
  { value: 'confirmed', label: t('order.statuses.confirmed', '已确认') },
  { value: 'production', label: t('order.statuses.production', '备货中') },
  { value: 'fulfilled', label: t('order.statuses.fulfilled', '已完成') },
  { value: 'rejected', label: t('order.statuses.rejected', '已驳回') },
]);

const fetchStatsSummary = async () => {
  try {
    const res = await salesApi.stats();
    if (res?.ok && res.data && typeof res.data === 'object') {
      statsSnapshot.value = {
        monthOrders: Number(res.data.monthOrders || 0),
        totalOrders: Number(res.data.totalOrders || 0),
      };
    }
  } catch {
    /* 统计概览为辅助信息，失败时平滑回退到列表聚合值 */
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
  await loadOrders(1, false, searchQuery.value.trim(), statusVal);
  infiniteScroll.setCanLoadMore(pagination?.page < pagination?.totalPages);
};

let hasMountedOnce = false;

onMounted(() => {
  hasMountedOnce = true;
  fetchStatsSummary();
});

onActivated(() => {
  if (hasMountedOnce) {
    fetchStatsSummary();
  }
});
</script>
