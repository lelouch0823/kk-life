<template>
  <div class="min-w-0 text-(--text-secondary)">
    <DashboardShell :title="t('dashboard.title', '控制台')" :description="dashboardDescription">
      <template #actions>
        <div class="flex flex-wrap items-center gap-2">
          <AppButton
            v-if="canManageOrders"
            variant="primary"
            size="sm"
            data-testid="dashboard-quick-new-order"
            :text="t('dashboard.newPreOrderAction', '新建预订单')"
            @click="navigateTo({ name: 'Orders' })"
          >
            <template #icon-left>
              <AppIcon name="plus" class="size-4" />
            </template>
          </AppButton>

          <AppButton
            v-if="canManageProducts && !model.isStoreScoped"
            variant="secondary"
            size="sm"
            :text="t('dashboard.createPurchaseOrder', '创建采购单')"
            @click="navigateTo('/admin/purchase-orders')"
          >
            <template #icon-left>
              <AppIcon name="shopping-cart" class="size-4" />
            </template>
          </AppButton>

          <AppButton
            v-if="canManageSpaces && !model.isStoreScoped"
            variant="secondary"
            size="sm"
            :text="t('dashboard.shareFile', '去分享文件')"
            @click="showShareManager = true"
          >
            <template #icon-left>
              <AppIcon name="share" class="size-4" />
            </template>
          </AppButton>

          <AppButton
            variant="secondary"
            size="sm"
            :text="t('common.refresh', '刷新')"
            :loading="isRefreshing"
            @click="handleRefresh"
          >
            <template #icon-left>
              <AppIcon name="arrow-path" class="size-4" />
            </template>
          </AppButton>
        </div>
      </template>

      <template #summary>
        <div v-if="dashboardErrorCode === ErrorCode.FORBIDDEN" class="mb-6">
          <PermissionDeniedState
            :reason="dashboardError"
            home-to="/admin/forbidden"
            @retry="fetchDashboardData"
          />
        </div>

        <!-- 网络错误：明确区分"加载失败"与"空数据"，不渲染空白图表或误示 0 欠款 -->
        <div v-else-if="showRequestErrorState" class="mb-6">
          <EmptyState
            icon="exclamation-triangle"
            :title="t('common.error.network_error', '网络连接异常')"
            :description="dashboardError"
          >
            <template #action>
              <AppButton
                variant="secondary"
                :text="t('common.action.retry', '重试')"
                @click="fetchDashboardData"
              />
            </template>
          </EmptyState>
        </div>

        <StatGroup v-else-if="dashboardLoading && !hasLoadedDashboard" :columns="4">
          <Skeleton v-for="i in 4" :key="'sk-summary-' + i" template="stat-card" />
        </StatGroup>

        <StatGroup v-else :columns="kpiColumns">
          <MetricTile
            v-for="card in kpiCards"
            :key="card.key"
            :label="card.label"
            :value="card.value"
            :icon="card.icon"
            :tone="card.tone"
            :clickable="card.clickable"
            :data-testid="`dashboard-kpi-${card.key}`"
            @click="handleKpiClick(card)"
          >
            <template v-if="card.sparkValues && card.sparkValues.length > 1" #value-trailing>
              <MiniSparkline :values="card.sparkValues" :tone="card.tone" />
            </template>
            <template #meta>
              <span>{{ card.footer }}</span>
            </template>
            <template v-if="card.badgeText" #meta-trailing>
              <StatusBadge :variant="card.badgeTone">
                {{ card.badgeText }}
              </StatusBadge>
            </template>
          </MetricTile>
        </StatGroup>
      </template>

      <template #main>
        <div
          v-if="dashboardErrorCode !== ErrorCode.FORBIDDEN && !showRequestErrorState"
          class="space-y-6 pb-6"
        >
          <!-- 初次加载等高同步骨架屏 -->
          <template v-if="dashboardLoading && !hasLoadedDashboard">
            <div class="grid min-w-0 grid-cols-1 gap-6 lg:grid-cols-12">
              <SurfaceSection class="lg:col-span-8" body-class="p-5">
                <div class="space-y-4">
                  <Skeleton height="4" width="1/3" />
                  <div class="skeleton-shimmer h-[220px] w-full rounded-xl bg-(--bg-muted)" />
                </div>
              </SurfaceSection>
              <SurfaceSection class="lg:col-span-4" body-class="space-y-3 p-4">
                <Skeleton v-for="i in 4" :key="`sk-main-${i}`" template="list-card" />
              </SurfaceSection>
            </div>
            <div class="grid min-w-0 grid-cols-1 gap-6 lg:grid-cols-12">
              <SurfaceSection class="lg:col-span-6" body-class="space-y-3 p-5">
                <Skeleton template="list-card" />
                <Skeleton template="list-card" />
              </SurfaceSection>
              <SurfaceSection class="lg:col-span-6" body-class="space-y-3 p-5">
                <Skeleton template="list-card" />
                <Skeleton template="list-card" />
              </SurfaceSection>
            </div>
          </template>

          <!-- 状态 1：全空冷启动 -> 5 步初始化引导台 -->
          <DashboardOnboarding
            v-else-if="layoutMode === 'cold_start'"
            :can-manage-orders="canManageOrders"
            :can-manage-products="canManageProducts"
            :can-manage-spaces="canManageSpaces"
            :can-read-files="canReadFiles"
            @navigate="navigateTo"
            @open-share="showShareManager = true"
          />

          <!-- 状态 2：纯文件资产（0 经营业务数据，有文件/分享） -> 折叠空图表，资产区直提首屏 -->
          <template v-else-if="layoutMode === 'files_only'">
            <section
              class="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-(--border-color) bg-(--bg-secondary)/80 px-4 py-3 text-xs sm:px-5"
            >
              <div class="flex min-w-0 items-center gap-2.5">
                <AppIcon name="information-circle" class="size-4 shrink-0 text-(--text-muted)" />
                <span class="font-medium text-(--text-main)">
                  {{ t('dashboard.filesOnlyNoticeTitle', '当前暂无预订单、采购与应收数据') }}
                </span>
                <span class="hidden text-(--text-muted) sm:inline">
                  · {{ t('dashboard.filesOnlyNoticeDesc', '已自动折叠空白图表，将文件资产与分享提升至首屏') }}
                </span>
              </div>
              <AppButton
                v-if="canManageOrders"
                variant="secondary"
                size="sm"
                :text="t('dashboard.createFirstPreOrder', '录入首笔预订单')"
                @click="navigateTo({ name: 'Orders' })"
              />
            </section>

            <DashboardAssetsHub
              v-if="canReadFiles || canManageSpaces"
              :recent-files="model.recentFiles"
              :recent-shares="model.recentShares"
              :can-read-files="canReadFiles"
              :can-manage-spaces="canManageSpaces"
              elevated
              @navigate="navigateTo"
              @open-share="showShareManager = true"
              @copy-share="handleCopyShareLink"
            />
          </template>

          <!-- 状态 3：门店受限视角（店长） -> L2 (8+4) + L3 门店对比与本店应收 (6+6) -->
          <template v-else-if="layoutMode === 'store_scoped'">
            <div class="grid min-w-0 grid-cols-1 gap-6 lg:grid-cols-12 lg:items-stretch">
              <div class="min-w-0 lg:col-span-8">
                <DashboardPreOrderPulse
                  :sales-trend="model.salesTrend"
                  :status-distribution="model.statusDistribution"
                  :today-count="model.todayCount"
                  :week-count="model.weekCount"
                  :is-store-scoped="true"
                  :loading="dashboardLoading && !hasLoadedDashboard"
                />
              </div>
              <div class="min-w-0 lg:col-span-4">
                <DashboardActionCenter
                  :pending-orders="model.recentPendingOrders"
                  :pending-count="model.pendingCount"
                  :status-distribution="model.statusDistribution"
                  :can-manage-orders="canManageOrders"
                  :can-manage-products="false"
                  :can-manage-spaces="false"
                  :is-store-scoped="true"
                  :loading="dashboardLoading && !hasLoadedDashboard"
                  @view-order="viewOrder"
                  @navigate="navigateTo"
                />
              </div>
            </div>

            <div class="grid min-w-0 grid-cols-1 gap-6 lg:grid-cols-12 lg:items-stretch">
              <div
                class="min-w-0"
                :class="showReceivablesCard ? 'lg:col-span-6' : 'lg:col-span-12'"
              >
                <DashboardStoreComparisonCard
                  :stores="model.storeBreakdown"
                  :can-manage-orders="canManageOrders"
                  @navigate="navigateTo"
                />
              </div>
              <div v-if="showReceivablesCard" class="min-w-0 lg:col-span-6">
                <DashboardReceivablesCard
                  :receivables="model.receivables"
                  :is-store-scoped="true"
                  @navigate="navigateTo"
                />
              </div>
            </div>
          </template>

          <!-- 状态 4：标准全链路视图 -> L2 (8+4) + L3 供应链与应收 (6+6) + L4 文件协作 (12) -->
          <template v-else>
            <div class="grid min-w-0 grid-cols-1 gap-6 lg:grid-cols-12 lg:items-stretch">
              <div class="min-w-0 lg:col-span-8">
                <DashboardPreOrderPulse
                  :sales-trend="model.salesTrend"
                  :status-distribution="model.statusDistribution"
                  :today-count="model.todayCount"
                  :week-count="model.weekCount"
                  :is-store-scoped="false"
                  :loading="dashboardLoading && !hasLoadedDashboard"
                />
              </div>
              <div class="min-w-0 lg:col-span-4">
                <DashboardActionCenter
                  :pending-orders="model.recentPendingOrders"
                  :pending-count="model.pendingCount"
                  :inventory-alerts="inventoryAlerts"
                  :inventory-alert-count="inventoryAlertTotal"
                  :active-purchase-orders="activePurchaseOrders"
                  :active-purchase-count="activePurchaseCount"
                  :status-distribution="model.statusDistribution"
                  :can-manage-orders="canManageOrders"
                  :can-manage-products="canManageProducts"
                  :can-manage-spaces="canManageSpaces"
                  :is-store-scoped="false"
                  :loading="dashboardLoading && !hasLoadedDashboard"
                  @view-order="viewOrder"
                  @navigate="navigateTo"
                  @open-share="showShareManager = true"
                />
              </div>
            </div>

            <div
              v-if="showSupplyChainCard || showReceivablesCard"
              class="grid min-w-0 grid-cols-1 gap-6 lg:grid-cols-12 lg:items-stretch"
            >
              <div
                v-if="showSupplyChainCard"
                class="min-w-0"
                :class="showReceivablesCard ? 'lg:col-span-6' : 'lg:col-span-12'"
              >
                <DashboardSupplyChainCard
                  :inventory-summary="model.inventory?.summary || null"
                  :procurement-stats="model.procurement?.stats || null"
                  @navigate="navigateTo"
                />
              </div>
              <div
                v-if="showReceivablesCard"
                class="min-w-0"
                :class="showSupplyChainCard ? 'lg:col-span-6' : 'lg:col-span-12'"
              >
                <DashboardReceivablesCard
                  :receivables="model.receivables"
                  :is-store-scoped="false"
                  @navigate="navigateTo"
                />
              </div>
            </div>

            <DashboardAssetsHub
              v-if="canReadFiles || canManageSpaces"
              :recent-files="model.recentFiles"
              :recent-shares="model.recentShares"
              :can-read-files="canReadFiles"
              :can-manage-spaces="canManageSpaces"
              @navigate="navigateTo"
              @open-share="showShareManager = true"
              @copy-share="handleCopyShareLink"
            />
          </template>
        </div>
      </template>

      <template #secondary>
        <footer
          v-if="dashboardErrorCode !== ErrorCode.FORBIDDEN"
          class="border-t border-(--border-subtle) bg-(--bg-card) py-4 text-center text-xs text-(--text-muted)"
        >
          {{ t('dashboard.footer', 'B1OCK Index 版权所有') }}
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
import ShareManagementModal from '@/components/ShareManagementModal.vue';
import ShareFolderModal from '@/components/ShareFolderModal.vue';
import OrderWorkflowModal from '@/components/order/OrderWorkflowModal.vue';
import EmptyState from '@/components/ui/EmptyState.vue';
import PermissionDeniedState from '@/components/ui/PermissionDeniedState.vue';
import StatusBadge from '@/components/ui/StatusBadge.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import MiniSparkline from '@/components/ui/MiniSparkline.vue';
import Skeleton from '@/components/ui/Skeleton.vue';
import SurfaceSection from '@/design-system/composed/SurfaceSection.vue';
import MetricTile from '@/design-system/composed/MetricTile.vue';
import DashboardShell from '@/design-system/patterns/DashboardShell.vue';
import StatGroup from '@/design-system/composed/StatGroup.vue';
import DashboardPreOrderPulse from '@/components/dashboard/DashboardPreOrderPulse.vue';
import DashboardActionCenter from '@/components/dashboard/DashboardActionCenter.vue';
import DashboardSupplyChainCard from '@/components/dashboard/DashboardSupplyChainCard.vue';
import DashboardReceivablesCard from '@/components/dashboard/DashboardReceivablesCard.vue';
import DashboardStoreComparisonCard from '@/components/dashboard/DashboardStoreComparisonCard.vue';
import DashboardAssetsHub from '@/components/dashboard/DashboardAssetsHub.vue';
import DashboardOnboarding from '@/components/dashboard/DashboardOnboarding.vue';
import { API } from '@/utils/constants';
import { ErrorCode } from '@/utils/error-codes';
import { classifyError, extractErrorMessage } from '@/utils/api-helpers';
import {
  buildDashboardKpiCards,
  buildInventoryAlertList,
  createEmptyDashboardModel,
  getActivePurchaseOrderCount,
  normalizeDashboardPayload,
  resolveDashboardLayoutMode,
} from '@/utils/dashboard-overview';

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

// 仅在权限加载完成后对受限角色隐藏无权入口，避免点击直撞 403
const canManageOrders = computed(() => !permissionsLoaded.value || hasPermission('orders:manage'));
const canManageProducts = computed(
  () => !permissionsLoaded.value || hasPermission('products:manage')
);
const canManageSpaces = computed(() => !permissionsLoaded.value || hasPermission('spaces:manage'));
const canReadFiles = computed(() => !permissionsLoaded.value || hasPermission('files:read'));

// 网络错误态：与空数据明确区分，独占渲染并给出重试入口
const showRequestErrorState = computed(
  () =>
    !dashboardLoading.value &&
    dashboardErrorCode.value !== null &&
    dashboardErrorCode.value !== ErrorCode.FORBIDDEN
);

const model = ref(createEmptyDashboardModel());

const permissionFlags = computed(() => ({
  canManageOrders: canManageOrders.value,
  canManageProducts: canManageProducts.value,
  canManageSpaces: canManageSpaces.value,
  canReadFiles: canReadFiles.value,
}));

const dashboardDescription = computed(() => {
  const scopeLabel = model.value.isStoreScoped
    ? t('dashboard.storeScopedHint', '受限门店数据范围')
    : t('dashboard.controlTowerSubtitle', '预订单 · 库存 · 采购 · 应收 · 资产');
  return `${t('dashboard.liveStatus', '实时监测')} · ${t('dashboard.lastUpdated', '最后刷新')}: ${lastUpdatedTime.value} · ${scopeLabel}`;
});

const kpiCards = computed(() => buildDashboardKpiCards(model.value, permissionFlags.value, t));
const kpiColumns = computed(() => Math.min(4, Math.max(2, kpiCards.value.length)));

const layoutMode = computed(() => resolveDashboardLayoutMode(model.value));

const inventoryAlerts = computed(() => buildInventoryAlertList(model.value.inventory, 6));
const inventoryAlertTotal = computed(() => {
  const summary = model.value.inventory?.summary;
  if (!summary) return 0;
  return Number(summary.zeroStockCount || 0) + Number(summary.lowStockCount || 0);
});

const activePurchaseOrders = computed(() => model.value.procurement?.activeOrders || []);
const activePurchaseCount = computed(() => getActivePurchaseOrderCount(model.value.procurement));

const showSupplyChainCard = computed(
  () =>
    !model.value.isStoreScoped &&
    canManageProducts.value &&
    (model.value.inventory !== null || model.value.procurement !== null)
);

const showReceivablesCard = computed(
  () => canManageOrders.value && model.value.receivables !== null
);

const showShareManager = ref(false);
const showEditShare = ref(false);
const editingFolder = ref(null);

const navigateTo = (target) => {
  if (!target) return;
  void router.push(target);
};

const handleKpiClick = (card) => {
  if (!card?.clickable) return;
  if (card.action === 'open-shares') {
    showShareManager.value = true;
    return;
  }
  if (card.routeTo) {
    navigateTo(card.routeTo);
  }
};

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
      model.value = normalizeDashboardPayload(res.data);
      hasLoadedDashboard.value = true;
      seenStatsVersion = getTopicVersion?.('stats') || seenStatsVersion;
      seenGlobalVersion = getTopicVersion?.('') || seenGlobalVersion;
      lastUpdatedTime.value = new Date().toLocaleTimeString();
    }
  } catch (e) {
    const code = classifyError(e);
    if (code === ErrorCode.FORBIDDEN) {
      dashboardErrorCode.value = ErrorCode.FORBIDDEN;
      dashboardError.value = extractErrorMessage(e, t('common.error.forbidden', '无权访问'));
      return;
    }
    dashboardErrorCode.value = ErrorCode.NETWORK_ERROR;
    dashboardError.value = extractErrorMessage(e, t('common.loadFailed', '加载失败'));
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
  const url = item?.shareUrl || (item?.shareToken ? `/gallery/${item.shareToken}` : '');
  if (!url) return;
  await copyShareLink(url, { successMessage: t('dashboard.linkCopied', '链接已复制') });
};

const handleManagerEdit = (item) => {
  editingFolder.value = item;
  showEditShare.value = true;
};

const handleEditUpdated = () => {
  void fetchDashboardData();
};

let unsubscribeGlobalRefresh = null;
let unsubscribeStatsRefresh = null;
let isDashboardDeactivated = false;

const startDashboardSubscriptions = () => {
  if (!unsubscribeGlobalRefresh) {
    unsubscribeGlobalRefresh = subscribeModule('', () => {
      void fetchDashboardData({ forceFresh: true });
    });
  }
  if (!unsubscribeStatsRefresh) {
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

// 同步 AI 上下文，让 AI 助手了解全链路经营摘要
watch(
  model,
  (current) => {
    setContext({
      view: 'dashboard',
      todayOrders: current.todayCount,
      pendingOrders: current.pendingCount,
      weekOrders: current.weekCount,
      activeShares: current.activeSharesCount,
      lowStockCount: current.inventory?.summary?.lowStockCount ?? 0,
      zeroStockCount: current.inventory?.summary?.zeroStockCount ?? 0,
      receivablesOutstanding: current.receivables?.totalOutstanding ?? 0,
    });
  },
  { deep: false }
);

onMounted(() => {
  startDashboardSubscriptions();
  void fetchDashboardData();
});

onActivated(() => {
  startDashboardSubscriptions();
  if (!isDashboardDeactivated) return;
  isDashboardDeactivated = false;
  const nextStatsVersion = getTopicVersion?.('stats') || 0;
  const nextGlobalVersion = getTopicVersion?.('') || 0;
  if (nextStatsVersion > seenStatsVersion || nextGlobalVersion > seenGlobalVersion) {
    void fetchDashboardData();
  }
});

onDeactivated(() => {
  isDashboardDeactivated = true;
  stopDashboardSubscriptions();
  clearRefreshSpinnerTimer();
  isRefreshing.value = false;
});

onBeforeUnmount(() => {
  stopDashboardSubscriptions();
  clearRefreshSpinnerTimer();
});

defineExpose({
  viewOrder,
  closeDetail,
  refreshOrderDetail,
  showDetailModal,
  viewingOrder,
  dashboardLoading,
  dashboardErrorCode,
});
</script>
