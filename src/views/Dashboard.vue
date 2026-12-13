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

        <StatGroup v-else-if="dashboardLoading && !orderStats.todayCount" :columns="4">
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
                    role="button"
                    tabindex="0"
                    class="group cursor-pointer border-l-2 border-transparent p-4 transition-all duration-200 hover:border-warning/50 hover:bg-(--bg-hover) hover:pl-5 focus-visible:bg-(--bg-hover) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30"
                    @click="viewOrder(order)"
                    @keydown.enter.prevent="viewOrder(order)"
                    @keydown.space.prevent="viewOrder(order)"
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

              <div class="border-t border-(--border-color) p-3">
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
                  <template #action>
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

              <div class="border-t border-(--border-color) p-3">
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

              <div class="border-t border-(--border-color) p-3">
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

        <!-- 新增图表区域 -->
        <div
          v-if="dashboardErrorCode !== ErrorCode.FORBIDDEN"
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
                <div
                  v-if="salesTrendData.length === 0"
                  class="flex h-full items-center justify-center"
                >
                  <EmptyState
                    icon="chart-bar"
                    :title="t('stats.noData')"
                    container-class="w-full py-8"
                  />
                </div>
                <div v-else class="h-[180px] sm:h-[250px]">
                  <canvas ref="salesTrendChartRef"></canvas>
                </div>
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
                <div
                  v-if="statusDistributionData.length === 0"
                  class="flex h-full items-center justify-center"
                >
                  <EmptyState
                    icon="chart-pie"
                    :title="t('stats.noData')"
                    container-class="w-full py-8"
                  />
                </div>
                <div v-else class="h-[200px] sm:h-[250px]">
                  <canvas ref="statusDistributionChartRef"></canvas>
                </div>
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
  nextTick,
} from 'vue';
import { useRouter } from 'vue-router';
import { useAuth } from '@/composables/useAuth';
import { useI18n } from '@/composables/useI18n';
import { useOrders } from '@/composables/useOrders';
import { useOrderDetailViewer } from '@/composables/useOrderDetailViewer';
import { useClipboard } from '@/composables/useClipboard';
import { useAI } from '@/composables/useAI';
import { useAppRefreshBus } from '@/composables/useAppRefreshBus';
import { useChartTheme } from '@/composables/useChartTheme';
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
import Skeleton from '@/components/ui/Skeleton.vue';
import SurfaceSection from '@/design-system/composed/SurfaceSection.vue';
import DashboardShell from '@/design-system/patterns/DashboardShell.vue';
import StatGroup from '@/design-system/composed/StatGroup.vue';
import { Chart } from '@/utils/chart-setup';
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
const { t } = useI18n();
const { getOrder, addComment } = useOrders();
const { copyShareLink } = useClipboard();
const { setContext } = useAI();
const { subscribeModule } = useAppRefreshBus();
const isRefreshing = ref(false);
const dashboardLoading = ref(true);
const lastUpdatedTime = ref(new Date().toLocaleTimeString());
const dashboardErrorCode = ref(null);
const dashboardError = ref('');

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

const salesTrendChartRef = ref(null);
const statusDistributionChartRef = ref(null);

// Chart Instances
const charts = {
  salesTrendChart: null,
  statusDistributionChart: null,
};

// Order Management
// Data Fetching
let fetchPromise = null;

const _fetchDashboardData = async () => {
  try {
    dashboardErrorCode.value = null;
    dashboardError.value = '';
    const res = await authFetchJson(API.MANAGE_DASHBOARD_OVERVIEW);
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
        const chartsPayload = {
          salesTrend: (scopedStats.recentTrend || []).map((row) => ({
            date: row.date,
            orderCount: Number(row.count || 0),
          })),
          statusDistribution: Object.entries(distMap)
            .map(([status, count]) => ({ status, count: Number(count || 0) }))
            .filter((item) => item.count > 0),
        };
        await updateCharts(chartsPayload);
      } else {
        orderStats.value = {
          ...res.data,
          recentPendingOrders: (res.data.recentPendingOrders || []).map((order) => ({
            ...order,
            name: order.name || order.productName || '',
          })),
        };

        // Update Lists
        if (res.data.recentFiles) {
          recentFiles.value = res.data.recentFiles;
        }
        if (res.data.recentShares) {
          recentShares.value = res.data.recentShares;
        }

        if (res.data.charts) {
          await updateCharts(res.data.charts);
        }
      }

      lastUpdatedTime.value = new Date().toLocaleTimeString();
    }
    dashboardLoading.value = false;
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
    dashboardLoading.value = false;
  }
};

const fetchDashboardData = async () => {
  if (fetchPromise) return fetchPromise;
  try {
    fetchPromise = _fetchDashboardData();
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
  onClose: fetchDashboardData,
});

const refreshOrderDetail = async () => {
  await refreshOrderDetailBase();
  fetchDashboardData();
  // 刷新仪表盘数据后重新加载订单详情以显示新评论
  if (viewingOrder.value) {
    const fullOrder = await getOrder(viewingOrder.value.id);
    if (fullOrder) viewingOrder.value = fullOrder;
  }
};

const handleRefresh = async () => {
  if (isRefreshing.value) return;
  isRefreshing.value = true;
  await fetchDashboardData();
  setTimeout(() => {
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
  fetchDashboardData();
};

const getIsMobileChart = () => typeof window !== 'undefined' && window.innerWidth < 640;

const updateCharts = async (data = {}) => {
  if (data.salesTrend) {
    salesTrendData.value = data.salesTrend;
  }
  if (data.statusDistribution) {
    statusDistributionData.value = data.statusDistribution;
  }

  await nextTick();
  initCharts();
};

const initCharts = () => {
  initSalesTrendChart();
  initStatusDistributionChart();
};

// 深/浅色切换 → 重置 Chart 全局默认配色并重建图表（与 Stats 页共用 useChartTheme）
const chartThemeWatcher = useChartTheme(() => {
  configureChartDefaults();
  initCharts();
});

// 销售趋势折线图
const initSalesTrendChart = () => {
  if (charts.salesTrendChart) {
    charts.salesTrendChart.destroy();
    charts.salesTrendChart = null;
  }

  const canvas = salesTrendChartRef.value;
  if (!canvas || salesTrendData.value.length === 0) return;

  const ctx = canvas.getContext('2d');
  const palette = getDashboardChartPalette();
  const backgroundColor = createLineChartGradient(ctx, palette.primary);

  charts.salesTrendChart = new Chart(
    ctx,
    buildSalesTrendChartConfig({
      data: salesTrendData.value,
      t,
      palette,
      backgroundColor,
      isMobile: getIsMobileChart(),
    })
  );
};

const createStatusDistributionChart = (ctx) => {
  const palette = getDashboardChartPalette();
  return new Chart(
    ctx,
    buildStatusDistributionChartConfig({
      data: statusDistributionData.value,
      t,
      palette,
      isMobile: getIsMobileChart(),
    })
  );
};

const initStatusDistributionChart = () => {
  if (charts.statusDistributionChart) {
    charts.statusDistributionChart.destroy();
    charts.statusDistributionChart = null;
  }

  const canvas = statusDistributionChartRef.value;
  if (!canvas || statusDistributionData.value.length === 0) return;

  const ctx = canvas.getContext('2d');
  charts.statusDistributionChart = createStatusDistributionChart(ctx);
};

const destroyCharts = () => {
  for (const key of Object.keys(charts)) {
    charts[key]?.destroy?.();
    charts[key] = null;
  }
};

let unsubscribeRefresh = null;
let isDashboardDeactivated = false;

const startDashboardSubscriptions = () => {
  if (!unsubscribeRefresh) {
    // 订阅 Header 刷新按钮事件
    unsubscribeRefresh = subscribeModule('', () => fetchDashboardData());
  }
  chartThemeWatcher.start();
};

const stopDashboardSubscriptions = () => {
  chartThemeWatcher.stop();
  if (unsubscribeRefresh) {
    unsubscribeRefresh();
    unsubscribeRefresh = null;
  }
};

onMounted(async () => {
  isDashboardDeactivated = false;
  startDashboardSubscriptions();
  await fetchDashboardData();
});

onActivated(() => {
  startDashboardSubscriptions();
  // 避免与首次 onMounted 重复拉取：仅在从 keep-alive 失活恢复后重新获取
  if (isDashboardDeactivated) {
    isDashboardDeactivated = false;
    if (!dashboardLoading.value) fetchDashboardData();
  }
});

onDeactivated(() => {
  isDashboardDeactivated = true;
  stopDashboardSubscriptions();
});

onBeforeUnmount(() => {
  stopDashboardSubscriptions();
  destroyCharts();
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
