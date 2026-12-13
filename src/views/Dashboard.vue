<template>
  <div class="min-w-0 text-(--text-secondary)">
    <DashboardShell :title="t('dashboard.title')" :description="dashboardDescription">
      <template #actions>
        <AppButton
          variant="secondary"
          :text="t('common.refresh')"
          :loading="isRefreshing"
          @click="handleRefresh"
        >
          <template #icon-left>
            <AppIcon name="arrow-path" class="size-4" />
          </template>
        </AppButton>
      </template>

      <template #summary>
        <div v-if="dashboardErrorCode === ErrorCode.FORBIDDEN" class="mb-8">
          <PermissionDeniedState
            :reason="dashboardError"
            home-to="/admin/forbidden"
            @retry="fetchDashboardData"
          />
        </div>

        <!-- 网络错误：明确区分"加载失败"与"空数据"，提供重试入口 -->
        <div v-else-if="showRequestErrorState" class="mb-8">
          <EmptyState
            icon="exclamation-triangle"
            :title="t('common.error.network_error')"
            :description="dashboardError"
          >
            <template #action>
              <AppButton variant="secondary" :text="t('common.action.retry')" @click="fetchDashboardData" />
            </template>
          </EmptyState>
        </div>

        <StatGroup v-else-if="dashboardLoading && !hasLoadedDashboard" :columns="4">
          <Skeleton v-for="i in 4" :key="'sk-summary-' + i" template="stat-card" />
        </StatGroup>
        <StatGroup v-else :columns="summaryCardColumns">
          <AppStatCard
            v-for="card in summaryCards"
            :key="card.key"
            :label="card.label"
            :value="card.value"
            :variant="card.variant"
          >
            <template #icon>
              <AppIcon :name="card.icon" class="size-5" />
            </template>
            <template #footer>
              <div class="flex items-center gap-2 text-xs text-(--text-secondary)">
                <span v-if="card.footer">{{ card.footer }}</span>
                <span v-if="card.meta" :class="card.metaClass">{{ card.meta }}</span>
              </div>
            </template>
          </AppStatCard>
        </StatGroup>
      </template>

      <template #main>
        <div
          v-if="dashboardErrorCode !== ErrorCode.FORBIDDEN && !showRequestErrorState"
          class="grid min-w-0 grid-cols-1 gap-6 pb-6 lg:grid-cols-12"
          :class="{ 'lg:items-start': orderStats.recentPendingOrders.length === 0 }"
        >
          <div class="min-w-0" :class="isStoreScoped ? 'lg:col-span-12' : 'lg:col-span-5'">
            <SurfaceSection
              class="flex min-h-[280px] flex-col sm:min-h-[320px]"
              :class="{ 'h-full': orderStats.recentPendingOrders.length > 0 }"
              body-class="flex flex-1 flex-col p-0"
            >
              <template #header>
                <div class="flex items-center gap-2">
                  <h3 class="text-sm font-semibold text-(--text-main)">
                    {{ t('dashboard.pendingOrders') }}
                  </h3>
                  <StatusBadge variant="danger" dot>{{ t('dashboard.actionNeeded') }}</StatusBadge>
                </div>
              </template>
              <template #actions>
                <StatusBadge v-if="orderStats.pendingCount > 0" variant="danger">
                  {{ orderStats.pendingCount }}
                </StatusBadge>
              </template>

              <div class="custom-scrollbar flex-1 overflow-y-auto bg-(--bg-muted)/40">
                <div v-if="dashboardLoading" class="space-y-3 p-4">
                  <Skeleton v-for="i in 3" :key="'sk-order-' + i" template="list-card" />
                </div>
                <div
                  v-else-if="orderStats.recentPendingOrders.length > 0"
                  class="divide-y divide-(--border-color)"
                >
                  <div
                    v-for="order in orderStats.recentPendingOrders"
                    :key="order.id"
                    :role="canManageOrders ? 'button' : undefined"
                    :tabindex="canManageOrders ? 0 : undefined"
                    class="group border-l-2 border-transparent p-4 transition-all duration-200"
                    :class="
                      canManageOrders
                        ? 'cursor-pointer hover:border-warning/50 hover:bg-(--bg-hover) hover:pl-5 focus-visible:bg-(--bg-hover) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30'
                        : ''
                    "
                    @click="canManageOrders && viewOrder(order)"
                    @keydown.enter.prevent="canManageOrders && viewOrder(order)"
                    @keydown.space.prevent="canManageOrders && viewOrder(order)"
                  >
                    <div class="mb-1 flex items-start justify-between gap-3">
                      <span class="text-primary font-mono text-xs font-medium">
                        {{ order.orderNo }}
                      </span>
                      <StatusBadge variant="neutral" outline>
                        {{ formatRelativeTime(order.createdAt, t) }}
                      </StatusBadge>
                    </div>
                    <div class="mb-2 text-xs text-(--text-secondary)">
                      {{ order.name || order.productName }}
                    </div>
                    <div class="flex items-center gap-2">
                      <span class="text-xs font-bold tracking-wider text-(--text-muted) uppercase">
                        {{ t('dashboard.awaitingAction') }}
                      </span>
                    </div>
                  </div>
                </div>
                <div v-else class="flex h-full items-center">
                  <EmptyState
                    icon="check-circle"
                    :title="t('dashboard.noPendingOrders')"
                    :description="t('dashboard.liveStatus')"
                    container-class="w-full py-12"
                  />
                </div>
              </div>

              <div v-if="canManageOrders" class="border-t border-(--border-color) p-3">
                <AppButton
                  variant="ghost"
                  class="w-full justify-center"
                  size="sm"
                  :text="t('dashboard.viewAllPending')"
                  @click="router.push({ name: 'Orders', query: { status: 'pending' } })"
                >
                  <template #icon-right>
                    <AppIcon name="arrow-right" class="size-3.5" />
                  </template>
                </AppButton>
              </div>
            </SurfaceSection>
          </div>

          <div v-if="!isStoreScoped" class="flex min-w-0 flex-col gap-6 lg:col-span-7">
            <SurfaceSection
              class="flex min-h-[300px] flex-col"
              body-class="flex flex-1 flex-col p-0"
            >
              <template #header>
                <div class="flex items-center gap-2">
                  <AppIcon name="share" class="size-4 text-primary" />
                  <h3 class="text-sm font-semibold text-(--text-main)">
                    {{ t('dashboard.recentShares') }}
                  </h3>
                </div>
              </template>

              <div v-if="dashboardLoading" class="flex-1 space-y-3 p-4">
                <Skeleton v-for="i in 3" :key="'sk-share-' + i" template="list-card" />
              </div>
              <div v-else-if="recentShares.length === 0" class="flex flex-1 items-center">
                <EmptyState
                  icon="no-symbol"
                  :title="t('dashboard.noActiveShares')"
                  :description="t('dashboard.noActiveSharesDesc')"
                  container-class="w-full py-12"
                >
                  <template v-if="canManageSpaces" #action>
                    <AppButton
                      variant="primary"
                      class="mt-6"
                      :text="t('dashboard.shareFile')"
                      @click="showShareManager = true"
                    />
                  </template>
                </EmptyState>
              </div>

              <div v-else class="flex-1 overflow-auto bg-(--bg-muted)/20">
                <ul class="divide-y divide-(--border-color)">
                  <li
                    v-for="item in recentShares"
                    :key="item.id"
                    class="flex items-center justify-between gap-3 p-4 transition-all duration-200 hover:bg-(--bg-hover)"
                  >
                    <div class="flex min-w-0 items-center gap-3">
                      <div
                        class="flex size-8 shrink-0 items-center justify-center rounded-lg bg-(--color-primary-bg) text-primary"
                      >
                        <AppIcon name="folder" class="size-4.5" />
                      </div>
                      <div class="min-w-0">
                        <div class="truncate text-sm font-medium text-(--text-main)">
                          {{ item.name }}
                        </div>
                        <AppButton
                          variant="link"
                          class="!text-(--text-secondary) hover:!text-primary font-mono text-xs"
                          @click="handleCopyShareLink(item)"
                        >
                          {{ item.shareToken }}
                        </AppButton>
                      </div>
                    </div>
                    <StatusBadge variant="neutral" outline>
                      {{ formatExpiry(item.expiresAt, t) }}
                    </StatusBadge>
                  </li>
                </ul>
              </div>

              <div v-if="canManageSpaces" class="border-t border-(--border-color) p-3">
                <AppButton
                  variant="ghost"
                  class="w-full justify-center"
                  size="sm"
                  :text="t('dashboard.viewHistory')"
                  @click="showShareManager = true"
                >
                  <template #icon-right>
                    <AppIcon name="arrow-right" class="size-3.5" />
                  </template>
                </AppButton>
              </div>
            </SurfaceSection>

            <SurfaceSection
              class="flex min-h-[300px] flex-col"
              body-class="flex flex-1 flex-col p-0"
            >
              <template #header>
                <div class="flex items-center gap-2">
                  <AppIcon name="document-text" class="size-4 text-info" />
                  <h3 class="text-sm font-semibold text-(--text-main)">
                    {{ t('dashboard.recentFiles') }}
                  </h3>
                </div>
              </template>

              <div v-if="dashboardLoading" class="flex-1 space-y-3 p-4">
                <Skeleton v-for="i in 3" :key="'sk-file-' + i" template="list-card" />
              </div>
              <div v-else-if="recentFiles.length === 0" class="flex flex-1 items-center">
                <EmptyState
                  icon="archive-box-x-mark"
                  :title="t('dashboard.noRecentFiles')"
                  :description="t('dashboard.noRecentFilesDesc')"
                  container-class="w-full py-12"
                />
              </div>

              <div v-else class="flex-1 overflow-auto bg-(--bg-muted)/20">
                <ul class="divide-y divide-(--border-color)">
                  <li
                    v-for="file in recentFiles"
                    :key="file.id ?? file.url ?? file.name"
                    class="flex items-center justify-between gap-3 p-4 transition-all duration-200 hover:bg-(--bg-hover)"
                  >
                    <div class="flex min-w-0 items-center gap-3 overflow-hidden">
                      <div
                        class="flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-info/20 bg-(--color-info-bg) text-info text-xs font-bold uppercase"
                      >
                        <AppImage
                          v-if="isImage(file)"
                          :src="file.url"
                          :alt="file.name"
                          class="size-full"
                          fit="cover"
                        />
                        <AppIcon v-else name="document-text" class="size-4.5" />
                      </div>
                      <div class="min-w-0 flex-1">
                        <div class="truncate text-sm font-medium text-(--text-main)">
                          {{ file.name }}
                        </div>
                        <div class="text-xs text-(--text-secondary)">
                          {{ formatSize(file.size) }} • {{ formatDate(file.timestamp) }}
                        </div>
                      </div>
                    </div>
                  </li>
                </ul>
              </div>

              <div v-if="canReadFiles" class="border-t border-(--border-color) p-3">
                <AppButton
                  variant="ghost"
                  class="w-full justify-center"
                  size="sm"
                  :text="t('dashboard.browseAllFiles')"
                  @click="router.push('/admin/files')"
                >
                  <template #icon-right>
                    <AppIcon name="arrow-right" class="size-3.5" />
                  </template>
                </AppButton>
              </div>
            </SurfaceSection>
          </div>
        </div>

        <!-- 新增图表区域（网络错与权限错均不渲染空图表占位） -->
        <div
          v-if="dashboardErrorCode !== ErrorCode.FORBIDDEN && !showRequestErrorState"
          class="grid min-w-0 grid-cols-1 gap-6 pb-6 lg:grid-cols-12"
        >
          <!-- 销售趋势折线图 -->
          <div class="min-w-0 lg:col-span-8">
            <SurfaceSection
              class="flex min-h-[260px] flex-col sm:min-h-[320px]"
              body-class="flex flex-1 flex-col p-0"
            >
              <template #header>
                <div class="flex items-center gap-2">
                  <AppIcon name="chart-bar" class="size-4 text-primary" />
                  <h3 class="text-sm font-semibold text-(--text-main)">
                    {{ t('dashboard.salesTrend') }}
                  </h3>
                </div>
              </template>

              <div class="relative flex-1 p-3 sm:p-4">
                <AppChart
                  :config="salesTrendChartConfig"
                  :loading="dashboardLoading && !hasLoadedDashboard"
                  :empty="salesTrendData.length === 0"
                  :empty-text="t('stats.noData')"
                  :aria-label="t('dashboard.salesTrend')"
                  height="250px"
                />
              </div>
            </SurfaceSection>
          </div>

          <!-- 订单状态分布饼图 -->
          <div class="min-w-0 lg:col-span-4">
            <SurfaceSection
              class="flex min-h-[260px] flex-col sm:min-h-[320px]"
              body-class="flex flex-1 flex-col p-0"
            >
              <template #header>
                <div class="flex items-center gap-2">
                  <AppIcon name="chart-pie" class="size-4 text-info" />
                  <h3 class="text-sm font-semibold text-(--text-main)">
                    {{ t('dashboard.orderStatusDistribution') }}
                  </h3>
                </div>
              </template>

              <div class="relative flex-1 p-3 sm:p-4">
                <AppChart
                  :config="statusDistributionChartConfig"
                  :loading="dashboardLoading && !hasLoadedDashboard"
                  :empty="statusDistributionData.length === 0"
                  :empty-text="t('stats.noData')"
                  :aria-label="t('dashboard.orderStatusDistribution')"
                  height="250px"
                />
              </div>
            </SurfaceSection>
          </div>
        </div>
      </template>

      <template #secondary>
        <footer
          v-if="dashboardErrorCode !== ErrorCode.FORBIDDEN"
          class="border-t border-(--border-subtle) bg-(--bg-card) py-4 text-center text-xs text-(--text-muted)"
        >
          {{ t('dashboard.footer') }}
        </footer>
      </template>
    </DashboardShell>

    <ShareManagementModal v-model="showShareManager" @edit="handleManagerEdit" />
    <ShareFolderModal
      v-model="showEditShare"
      :folder="editingFolder"
      @updated="handleEditUpdated"
    />
    <OrderWorkflowModal
      v-model:show="showDetailModal"
      :order="viewingOrder"
      :hydrating="detailHydrating"
      :hydration-error="detailHydrationError"
      :commenting="commenting"
      @close="closeDetail"
      @retry="() => viewingOrder?.id && viewOrder(viewingOrder)"
      @refresh="refreshOrderDetail"
      @comment="handleComment"
    />
  </div>
</template>

<script setup>
import {
  ref,
  onMounted,
  onActivated,
  onDeactivated,
  onBeforeUnmount,
  computed,
  watch,
} from 'vue';
import { useRouter } from 'vue-router';
import { useAuth } from '@/composables/useAuth';
import { useAccessControl } from '@/composables/useAccessControl';
import { useI18n } from '@/composables/useI18n';
import { useOrders } from '@/composables/useOrders';
import { useOrderDetailViewer } from '@/composables/useOrderDetailViewer';
import { useClipboard } from '@/composables/useClipboard';
import { useAI } from '@/composables/useAI';
import { useAppRefreshBus } from '@/composables/useAppRefreshBus';
import { configureChartDefaults } from '@/composables/useStatsCharts';
import ShareManagementModal from '@/components/ShareManagementModal.vue';
import ShareFolderModal from '@/components/ShareFolderModal.vue';
import OrderWorkflowModal from '@/components/order/OrderWorkflowModal.vue';
import EmptyState from '@/components/ui/EmptyState.vue';
import PermissionDeniedState from '@/components/ui/PermissionDeniedState.vue';
import StatusBadge from '@/components/ui/StatusBadge.vue';
import {
  formatSize,
  formatDate,
  formatExpiry,
  formatRelativeTime,
  isImage,
} from '@/utils/formatters';
import { API } from '@/utils/constants';
import AppImage from '@/components/ui/AppImage.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppStatCard from '@/components/ui/AppStatCard.vue';
import AppChart from '@/components/ui/AppChart.vue';
import Skeleton from '@/components/ui/Skeleton.vue';
import SurfaceSection from '@/design-system/composed/SurfaceSection.vue';
import DashboardShell from '@/design-system/patterns/DashboardShell.vue';
import StatGroup from '@/design-system/composed/StatGroup.vue';
import { ErrorCode } from '@/utils/error-codes';
import { classifyError, extractErrorMessage } from '@/utils/api-helpers';
import { formatCurrencyCompact } from '@/utils/formatters';
import {
  buildSalesTrendChartConfig,
  buildStatusDistributionChartConfig,
  createLineChartGradient,
  getDashboardChartPalette,
} from '@/utils/dashboard-charts';

const router = useRouter();
const { authFetchJson } = useAuth();
const { hasPermission, permissionsLoaded } = useAccessControl();
const { t } = useI18n();
const { getOrder, addComment } = useOrders();
const { copyShareLink } = useClipboard();
const { setContext } = useAI();
const { subscribeModule, getTopicVersion } = useAppRefreshBus();
const isRefreshing = ref(false);
const dashboardLoading = ref(true);
const hasLoadedDashboard = ref(false);
const lastUpdatedTime = ref(new Date().toLocaleTimeString());
const dashboardErrorCode = ref(null);
const dashboardError = ref('');

// 仅在权限加载完成后对只读角色（如 viewer）隐藏受限快捷操作，避免点击直撞 403
const canManageOrders = computed(() => !permissionsLoaded.value || hasPermission('orders:manage'));
const canManageSpaces = computed(() => !permissionsLoaded.value || hasPermission('spaces:manage'));
const canReadFiles = computed(() => !permissionsLoaded.value || hasPermission('files:read'));

// 网络错误态：与空数据明确区分，独占渲染并给出重试入口
const showRequestErrorState = computed(
  () =>
    !dashboardLoading.value &&
    dashboardErrorCode.value !== null &&
    dashboardErrorCode.value !== ErrorCode.FORBIDDEN
);

const recentFiles = ref([]);
const recentShares = ref([]);
const orderStats = ref({
  todayCount: 0,
  pendingCount: 0,
  weekCount: 0,
  lastWeekCount: 0,
  activeSharesCount: 0,
  recentPendingOrders: [],
});

// 新增图表数据
const salesTrendData = ref([]);
const statusDistributionData = ref([]);

const weekTrend = computed(() => {
  const current = orderStats.value.weekCount || 0;
  const last = orderStats.value.lastWeekCount || 0;
  if (last === 0) return current > 0 ? 100 : 0;
  return Math.round(((current - last) / last) * 100);
});

const dashboardDescription = computed(() => {
  return `${t('dashboard.liveStatus')} · ${t('dashboard.lastUpdated')}: ${lastUpdatedTime.value}`;
});

// 格式化利润值
const formatProfitValue = (num) => {
  if (num == null || !Number.isFinite(num)) return '-';
  return formatCurrencyCompact(num);
};

const isStoreScoped = computed(() => Array.isArray(orderStats.value?.scopedStores));

const summaryCards = computed(() => {
  const cards = [
    {
      key: 'today',
      label: t('dashboard.todayOrders'),
      value: orderStats.value.todayCount ?? 0,
      variant: 'info',
      icon: 'clock',
      footer: t('dashboard.liveStatus'),
      meta: '',
      metaClass: '',
    },
    {
      key: 'pending',
      label: t('dashboard.pendingOrders'),
      value: orderStats.value.pendingCount ?? 0,
      variant: 'danger',
      icon: 'exclamation-circle',
      footer: t('dashboard.actionNeeded'),
      meta: '',
      metaClass: '',
    },
    {
      key: 'week',
      label: t('dashboard.weekOrders'),
      value: orderStats.value.weekCount || 0,
      variant: 'success',
      icon: 'chart-bar',
      footer: isStoreScoped.value
        ? t('dashboard.liveStatus')
        : weekTrend.value === 0
          ? t('dashboard.trendSame')
          : '',
      meta:
        isStoreScoped.value || weekTrend.value === 0
          ? ''
          : `${weekTrend.value > 0 ? '↑' : '↓'} ${Math.abs(weekTrend.value)}%`,
      metaClass: weekTrend.value > 0 ? 'text-success' : 'text-danger',
    },
  ];
  if (!isStoreScoped.value) {
    cards.push({
      key: 'shares',
      label: t('dashboard.activeShares'),
      value: orderStats.value.activeSharesCount || 0,
      variant: 'primary',
      icon: 'share',
      footer: t('dashboard.acrossProjects'),
      meta: '',
      metaClass: '',
    });
  }
  if (orderStats.value.profit && orderStats.value.profit.totalProfit != null) {
    cards.push({
      key: 'profit',
      label: t('dashboard.totalProfit'),
      value: formatProfitValue(orderStats.value.profit.totalProfit),
      variant: (orderStats.value.profit?.totalProfit ?? 0) >= 0 ? 'success' : 'danger',
      icon: 'banknotes',
      footer: t('dashboard.profitMargin'),
      meta: orderStats.value.profit?.margin != null ? `${orderStats.value.profit.margin}%` : '',
      metaClass: (orderStats.value.profit?.margin ?? 0) >= 0 ? 'text-success' : 'text-danger',
    });
  }
  return cards;
});

const summaryCardColumns = computed(() => Math.min(5, Math.max(3, summaryCards.value.length)));

const showShareManager = ref(false);
const showEditShare = ref(false);
const editingFolder = ref(null);

// Order Management
// Data Fetching
let fetchPromise = null;
let refreshSpinnerTimer = null;
let seenStatsVersion = getTopicVersion?.('stats') || 0;
let seenGlobalVersion = getTopicVersion?.('') || 0;

const _fetchDashboardData = async (options = {}) => {
  try {
    dashboardErrorCode.value = null;
    dashboardError.value = '';
    const fetchInit = options.forceFresh ? { cache: 'no-store' } : undefined;
    const res = fetchInit
      ? await authFetchJson(API.MANAGE_DASHBOARD_OVERVIEW, fetchInit)
      : await authFetchJson(API.MANAGE_DASHBOARD_OVERVIEW);
    if (res.success && res.data) {
      if (Array.isArray(res.data.scopedStores)) {
        const scopedStats = res.data.stats || {};
        const distMap = scopedStats.statusDistribution || {};
        const recentPending = (res.data.recentPendingOrders || []).map((order) => ({
          ...order,
          name: order.name || order.productName || '',
        }));
        orderStats.value = {
          todayCount: Number(scopedStats.today || 0),
          pendingCount: Number(distMap.pending || 0),
          weekCount: Number(scopedStats.week || 0),
          lastWeekCount: 0,
          activeSharesCount: 0,
          profit: null,
          scopedStores: res.data.scopedStores,
          recentPendingOrders: recentPending,
        };
        recentFiles.value = [];
        recentShares.value = [];
        salesTrendData.value = (scopedStats.recentTrend || []).map((row) => ({
          date: row.date,
          orderCount: Number(row.count || 0),
        }));
        statusDistributionData.value = Object.entries(distMap)
          .map(([status, count]) => ({ status, count: Number(count || 0) }))
          .filter((item) => item.count > 0);
      } else {
        orderStats.value = {
          ...res.data,
          recentPendingOrders: (res.data.recentPendingOrders || []).map((order) => ({
            ...order,
            name: order.name || order.productName || '',
          })),
        };

        recentFiles.value = Array.isArray(res.data.recentFiles) ? res.data.recentFiles : [];
        recentShares.value = Array.isArray(res.data.recentShares) ? res.data.recentShares : [];

        if (res.data.charts) {
          salesTrendData.value = Array.isArray(res.data.charts.salesTrend)
            ? res.data.charts.salesTrend
            : [];
          statusDistributionData.value = Array.isArray(res.data.charts.statusDistribution)
            ? res.data.charts.statusDistribution
            : [];
        }
      }

      hasLoadedDashboard.value = true;
      seenStatsVersion = getTopicVersion?.('stats') || seenStatsVersion;
      seenGlobalVersion = getTopicVersion?.('') || seenGlobalVersion;
      lastUpdatedTime.value = new Date().toLocaleTimeString();
    }
  } catch (e) {
    const code = classifyError(e);
    if (code === ErrorCode.FORBIDDEN) {
      dashboardErrorCode.value = ErrorCode.FORBIDDEN;
      dashboardError.value = extractErrorMessage(e, t('common.error.forbidden'));
      return;
    }
    dashboardErrorCode.value = ErrorCode.NETWORK_ERROR;
    dashboardError.value = extractErrorMessage(e, t('common.loadFailed'));
    console.error('Dashboard data load failed', e);
  } finally {
    dashboardLoading.value = false;
  }
};

const fetchDashboardData = async (options = {}) => {
  if (fetchPromise) return fetchPromise;
  try {
    fetchPromise = _fetchDashboardData(options);
    return await fetchPromise;
  } finally {
    fetchPromise = null;
  }
};

// Order Detail Viewer
const {
  showDetailModal,
  viewingOrder,
  detailHydrating,
  detailHydrationError,
  commenting,
  viewOrder,
  closeDetail,
  refreshOrderDetail: refreshOrderDetailBase,
  handleComment,
} = useOrderDetailViewer({
  getOrder,
  addComment,
  onClose: () => fetchDashboardData(),
});

// refreshOrderDetailBase 内部已完成 getOrder 刷新，不再重复请求
const refreshOrderDetail = async () => {
  await Promise.all([refreshOrderDetailBase(), fetchDashboardData()]);
};

const clearRefreshSpinnerTimer = () => {
  if (refreshSpinnerTimer) {
    clearTimeout(refreshSpinnerTimer);
    refreshSpinnerTimer = null;
  }
};

const handleRefresh = async () => {
  if (isRefreshing.value) return;
  isRefreshing.value = true;
  await fetchDashboardData({ forceFresh: true });
  clearRefreshSpinnerTimer();
  refreshSpinnerTimer = setTimeout(() => {
    refreshSpinnerTimer = null;
    isRefreshing.value = false;
  }, 500);
};

const handleCopyShareLink = async (item) => {
  await copyShareLink(item.shareUrl, { successMessage: t('dashboard.linkCopied') });
};

const handleManagerEdit = (item) => {
  editingFolder.value = item;
  showEditShare.value = true;
};

const handleEditUpdated = () => {
  void fetchDashboardData();
};

const getIsMobileChart = () => typeof window !== 'undefined' && window.innerWidth < 640;

const salesTrendChartConfig = computed(() => {
  const series = salesTrendData.value;
  return () => {
    configureChartDefaults();
    const palette = getDashboardChartPalette();
    return buildSalesTrendChartConfig({
      data: series,
      t,
      palette,
      backgroundColor: (scriptableCtx) => {
        const chart = scriptableCtx?.chart;
        if (!chart?.ctx) return palette.primary;
        return createLineChartGradient(chart.ctx, palette.primary, chart.chartArea?.bottom || 250);
      },
      isMobile: getIsMobileChart(),
    });
  };
});

const statusDistributionChartConfig = computed(() => {
  const distribution = statusDistributionData.value;
  return () => {
    configureChartDefaults();
    const palette = getDashboardChartPalette();
    return buildStatusDistributionChartConfig({
      data: distribution,
      t,
      palette,
      isMobile: getIsMobileChart(),
    });
  };
});

let unsubscribeGlobalRefresh = null;
let unsubscribeStatsRefresh = null;
let isDashboardDeactivated = false;

const startDashboardSubscriptions = () => {
  if (!unsubscribeGlobalRefresh) {
    // 订阅 Header 全局刷新事件
    unsubscribeGlobalRefresh = subscribeModule('', () => {
      void fetchDashboardData({ forceFresh: true });
    });
  }
  if (!unsubscribeStatsRefresh) {
    // 订阅业务域变更扩散到 stats 的版本化刷新事件
    unsubscribeStatsRefresh = subscribeModule('stats', () => {
      void fetchDashboardData();
    });
  }
};

const stopDashboardSubscriptions = () => {
  if (unsubscribeGlobalRefresh) {
    unsubscribeGlobalRefresh();
    unsubscribeGlobalRefresh = null;
  }
  if (unsubscribeStatsRefresh) {
    unsubscribeStatsRefresh();
    unsubscribeStatsRefresh = null;
  }
};

onMounted(async () => {
  isDashboardDeactivated = false;
  startDashboardSubscriptions();
  await fetchDashboardData();
});

onActivated(() => {
  startDashboardSubscriptions();
  // 避免与首次 onMounted 重复拉取：从 keep-alive 恢复后若失活期发生领域变更或尚未完成加载则补刷
  if (isDashboardDeactivated) {
    isDashboardDeactivated = false;
    const currentStatsVersion = getTopicVersion?.('stats') || 0;
    const currentGlobalVersion = getTopicVersion?.('') || 0;
    const isDirty =
      currentStatsVersion !== seenStatsVersion || currentGlobalVersion !== seenGlobalVersion;
    if (!dashboardLoading.value && (!hasLoadedDashboard.value || isDirty)) {
      void fetchDashboardData();
    }
  }
});

onDeactivated(() => {
  isDashboardDeactivated = true;
  clearRefreshSpinnerTimer();
  isRefreshing.value = false;
  stopDashboardSubscriptions();
});

onBeforeUnmount(() => {
  clearRefreshSpinnerTimer();
  stopDashboardSubscriptions();
});

watch([showDetailModal, viewingOrder], ([isOpen, order]) => {
  if (isOpen && order?.id) {
    setContext({
      selectedId: order.id,
      selectedType: 'order',
    });
    return;
  }
  setContext({
    selectedId: null,
    selectedType: null,
  });
});
</script>

<style scoped>
.custom-scrollbar {
  scrollbar-width: thin;
  scrollbar-color: var(--border-color) transparent;
}
</style>
