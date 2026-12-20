<template>
  <ManagementListShell
    :title="t('order.manage.title')"
    :description="t('order.manage.subtitle')"
  >
    <div
      v-if="errorCode === ErrorCode.FORBIDDEN"
      class="flex flex-1 items-center justify-center py-12"
    >
      <PermissionDeniedState
        :title="t('order.manage.permissionDenied')"
        :description="error || t('order.manage.permissionDeniedDesc')"
        required-permission="orders:read"
        @retry="refreshOrders"
      />
    </div>

    <!-- 订单统计仪表盘 (Desktop only inline) - NOTE: This seems unused or legacy comment, keeping structure but cleaning up -->

    <!-- Mobile Stats Modal -->
    <Modal
      v-if="errorCode !== ErrorCode.FORBIDDEN"
      v-model="showStatsModal"
      :title="t('dashboard.stats')"
      size="xl"
    >
      <OrderDashboard
        @filter="
          (type) => {
            handleDashboardFilter(type);
            showStatsModal = false;
          }
        "
      />
    </Modal>

    <!-- 订单列表 -->
    <template #content>
      <div v-if="errorCode !== ErrorCode.FORBIDDEN" class="lg:overflow-y-auto">
        <!-- 桌面表格视图 (lg+) -->
        <div class="hidden lg:block">
          <OrderTable
            v-model:selected-ids="selectedIds"
            :data="orders"
            :loading="loading"
            :selectable="canManageOrders"
            :can-manage="canManageOrders"
            @detail="openDetailModal"
            @edit="openEditModal"
            @void="handleVoidOrder"
          >
            <!-- Toolbar Slot: Filters -->
            <template #toolbar>
              <OrderFilters
                v-model:filters="filterState"
                :salespersons="salespersons"
                :statuses="statuses"
                :procurement-statuses="procurementStatuses"
                :delivery-statuses="deliveryStatuses"
                :exporting="exporting"
                :show-create="canManageOrders"
                :show-export="canManageOrders"
                class="border-none bg-transparent p-0 shadow-none"
                @search="handleFilterChange"
                @export="exportOrders"
                @create="showCreateModal = true"
                @show-stats="showStatsModal = true"
              />
            </template>

            <!-- Status Slot -->
            <template #status="{ order }">
              <OrderListStatusStack
                :status="order.status"
                :procurement-status="resolveOrderProgressStatus(order)"
                :delivery-status="resolveOrderDeliveryStatus(order)"
                :loading="statusChanging[order.id]"
                :permissions="effectivePermissions"
                :can-deliver="order.canDeliver"
                :can-manage="canManageOrders"
                mode="manage"
                :on-status-change="(e) => handleStatusChange(order, e)"
              />
            </template>

            <!-- Footer Slot: Pagination -->
            <template #footer>
              <div class="flex w-full items-center justify-end gap-4">
                <span v-if="pagination.total > 0" class="text-sm text-(--text-secondary)">
                  {{ t('common.total') }} {{ pagination.total }}
                </span>
                <Pagination
                  v-if="pagination.totalPages > 1"
                  v-model:current-page="pagination.page"
                  :total-pages="pagination.totalPages"
                  @change="changePage"
                />
              </div>
            </template>
          </OrderTable>
        </div>

        <!-- 移动端卡片视图 (<lg) -->
        <div class="h-full overflow-y-auto p-4 lg:hidden">
          <!-- Mobile view needs its own filters since it doesn't use OrderTable -->
          <OrderFilters
            v-model:filters="filterState"
            :salespersons="salespersons"
            :statuses="statuses"
            :procurement-statuses="procurementStatuses"
            :delivery-statuses="deliveryStatuses"
            :exporting="exporting"
            :show-create="canManageOrders"
            :show-export="canManageOrders"
            class="mb-4"
            @search="handleFilterChange"
            @export="exportOrders"
            @create="showCreateModal = true"
            @show-stats="showStatsModal = true"
          />
          <OrderCards
            :data="orders"
            :loading="loading"
            :can-manage="canManageOrders"
            @detail="openDetailModal"
            @edit="openEditModal"
          >
            <template #status="{ order }">
              <OrderListStatusStack
                :status="order.status"
                :procurement-status="resolveOrderProgressStatus(order)"
                :delivery-status="resolveOrderDeliveryStatus(order)"
                :loading="statusChanging[order.id]"
                :permissions="effectivePermissions"
                :can-deliver="order.canDeliver"
                :can-manage="canManageOrders"
                mode="manage"
                :on-status-change="(e) => handleStatusChange(order, e)"
              />
            </template>
          </OrderCards>
          <!-- Mobile Infinite Scroll Trigger -->
          <div class="mt-4 pb-20">
            <!-- Loading More Indicator -->
            <div
              v-if="mobileInfiniteScroll.isLoading.value"
              class="flex items-center justify-center py-4 text-sm text-(--text-secondary)"
            >
              <AppIcon name="spinner" class="mr-2 size-5 animate-spin" />
              <span>{{ t('common.loadingMore') }}</span>
            </div>
            <!-- Intersection Observer Trigger -->
            <div
              v-else-if="mobileInfiniteScroll.canLoadMore.value"
              :ref="(el) => (mobileInfiniteScroll.triggerRef.value = el)"
              class="h-10 w-full"
            ></div>
            <!-- End of List -->
            <div
              v-else-if="orders.length > 0"
              class="py-4 text-center text-sm text-(--text-secondary)"
            >
              {{ t('common.total') }} {{ pagination.total }} {{ t('common.items') }}
              <!-- F5：超过列表上限后最早条目被移出——明示而非静默截断 -->
              <div v-if="listTruncated" class="mt-1 text-xs">
                {{ t('order.listTruncatedHint') }}
              </div>
            </div>
          </div>
        </div>
      </div>
    </template>

    <!-- Create Modal -->
    <OrderCreateModal
      v-if="errorCode !== ErrorCode.FORBIDDEN && canManageOrders && showCreateModal"
      v-model="showCreateModal"
      :salespersons="salespersons"
      :statuses="statuses"
      :submit-handler="handleCreateOrder"
    />

    <!-- 订单详情弹窗 -->
    <OrderWorkflowModal
      v-if="errorCode !== ErrorCode.FORBIDDEN"
      v-model:show="showDetailModal"
      :order="viewingOrder"
      :can-manage="canManageOrders"
      :hydrating="detailHydrating"
      :hydration-error="detailHydrationError"
      :commenting="commenting"
      :line-command-state="lineCommandState"
      :delivery-confirm-pending="deliveryConfirm.pending"
      :return-cancel-state="returnCancelState"
      :edit-pending="detailEditLoading"
      @close="closeDetailModal"
      @retry="() => viewingOrder?.id && openDetailModal(viewingOrder)"
      @comment="handleAdminComment"
      @refresh="refreshAfterComment"
      @edit="handleEditFromDetail"
      @delete-order="() => (showDeleteModal = true)"
      @line-command="handleOrderLineCommand"
      @confirm-delivery="openDeliveryConfirm"
      @cancel-return="handleCancelOrderReturn"
    />

    <!-- 订单编辑弹窗 -->
    <OrderEditModal
      v-if="errorCode !== ErrorCode.FORBIDDEN && canManageOrders && showEditModal && editingOrder"
      :order="editingOrder"
      :submitting="isEditing"
      :statuses="statuses"
      :salespersons="salespersons"
      @close="closeEditModal"
      @submit="onEditSubmit"
      @delete-order="handleDeleteFromEdit"
    />
    <!-- Confirm Dialog -->
    <ConfirmDialog
      v-if="errorCode !== ErrorCode.FORBIDDEN"
      v-model="lineCommandConfirm.show"
      :title="lineCommandConfirm.title"
      :message="lineCommandConfirm.message"
      :confirm-text="lineCommandConfirm.confirmText"
      :type="lineCommandConfirm.type"
      :loading="lineCommandState.pending"
      @confirm="confirmLineCommand"
      @cancel="cancelLineCommandConfirm"
    />

    <ConfirmDialog
      v-if="errorCode !== ErrorCode.FORBIDDEN"
      v-model="confirmData.show"
      :title="confirmData.title"
      :message="confirmData.message"
      :type="confirmData.type"
      :loading="confirmData.loading"
      @confirm="confirmData.onConfirm"
    />

    <ConfirmDialog
      v-if="errorCode !== ErrorCode.FORBIDDEN"
      v-model="deliveryConfirm.show"
      :title="deliveryConfirm.title"
      :message="deliveryConfirm.message"
      :confirm-text="deliveryConfirm.confirmText"
      :type="deliveryConfirm.type"
      :loading="deliveryConfirm.pending"
      @confirm="confirmDelivery"
      @cancel="cancelDeliveryConfirm"
    />

    <OrderReturnDialog
      v-if="errorCode !== ErrorCode.FORBIDDEN"
      v-model="returnDialog.show"
      :quantity="returnDialog.quantity"
      :line-label="returnDialog.lineLabel"
      :loading="returnDialog.pending"
      @confirm="confirmReturn"
      @cancel="cancelReturnDialog"
    />

    <!-- Destructive Delete Modal -->
    <DestructiveConfirmModal
      v-if="errorCode !== ErrorCode.FORBIDDEN && canManageOrders"
      v-model="showDeleteModal"
      :title="t('order.detail.deletePermanently')"
      :description="t('order.detail.dangerWarning')"
      :required-text="viewingOrder?.orderNo || ''"
      :require-text-label="
        t('order.detail.typeOrderNoToConfirm', { orderNo: viewingOrder?.orderNo || '' })
      "
      :confirm-text="t('order.detail.deletePermanently')"
      :loading="isDeleting"
      @confirm="executeOrderDeletion(viewingOrder)"
    />

    <!-- 批量操作浮动栏 -->
    <OrderBatchActions
      v-if="errorCode !== ErrorCode.FORBIDDEN && canManageOrders"
      :selected-count="selectedIds.length"
      :processing="batchProcessing"
      :exporting="batchExporting"
      :statuses="statuses"
      @cancel="selectedIds = []"
      @action="(action) => handleBatchAction(action, pagination.page)"
      @change-status="(status) => handleBatchChangeStatus(status, pagination.page)"
    />
  </ManagementListShell>
</template>

<script setup>
import {
  onMounted,
  onUnmounted,
  onActivated,
  onDeactivated,
  computed,
  watch,
  reactive,
  ref,
  defineAsyncComponent,
} from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useOrders } from '@/composables/useOrders';
import { useNotifications } from '@/composables/useNotifications';
import { useAppRefreshBus } from '@/composables/useAppRefreshBus';
import { useI18n } from '@/composables/useI18n';
import { useAI } from '@/composables/useAI';
import { useOrderFilters } from '@/composables/order/useOrderFilters';
import { useOrderModals } from '@/composables/order/useOrderModals';
import { useOrderBatch } from '@/composables/order/useOrderBatch';
import { useInfiniteScroll } from '@/composables/useInfiniteScroll';
import { useKeepAliveRouteQuery } from '@/composables/useRouteQueryScope';

// Components
import Pagination from '@/components/ui/Pagination.vue';
import Modal from '@/components/ui/Modal.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
import OrderFilters from './order/OrderFilters.vue';
import OrderTable from './order/OrderTable.vue';
import OrderCards from './order/OrderCards.vue';
import OrderListStatusStack from './order/OrderListStatusStack.vue';
import OrderBatchActions from './order/OrderBatchActions.vue';
const OrderEditModal = defineAsyncComponent(() => import('./OrderEditModal.vue'));
const OrderWorkflowModal = defineAsyncComponent(() => import('./order/OrderWorkflowModal.vue'));
const OrderReturnDialog = defineAsyncComponent(() => import('./order/OrderReturnDialog.vue'));
const OrderDashboard = defineAsyncComponent(() => import('./order/OrderDashboard.vue'));
const OrderCreateModal = defineAsyncComponent(() => import('@/components/OrderCreateModal.vue'));
const DestructiveConfirmModal = defineAsyncComponent(
  () => import('@/components/common/DestructiveConfirmModal.vue')
);
import PermissionDeniedState from '@/components/ui/PermissionDeniedState.vue';
import ManagementListShell from '@/design-system/patterns/ManagementListShell.vue';
import { useAuth } from '@/composables/useAuth';
import { useAccessControl } from '@/composables/useAccessControl';
import { useToast } from '@/composables/useToast';
import { API } from '@/utils/constants';
import { extractErrorMessage } from '@/utils/api-helpers';
import { resolveOrderDeliveryStatus, resolveOrderProgressStatus } from '@/utils/order-display';
import { ErrorCode } from '@/utils/error-codes';

const {
  orders,
  salespersons,
  statuses,
  procurementStatuses,
  deliveryStatuses,
  loading,
  error,
  errorCode,
  pagination,
  loadOrders,
  getOrder,
  updateOrder,
  reserveOrderLine,
  releaseOrderLine,
  shipOrderLine,
  unshipOrderLine,
  returnOrderLine,
  cancelOrderLineReturn,
  confirmOrderDelivery,
  changeStatus,
  addComment,
  batchAction,
  listTruncated,
} = useOrders();

const { t } = useI18n();
const { addToast } = useToast();
const { authFetchJson, currentUser } = useAuth();
const { permissions: accessPermissions } = useAccessControl();
const effectivePermissions = computed(() => {
  const merged = new Set([
    ...(Array.isArray(accessPermissions.value) ? accessPermissions.value : []),
    ...(Array.isArray(currentUser.value?.permissions) ? currentUser.value.permissions : []),
  ]);
  return [...merged];
});
const canManageOrders = computed(
  () =>
    effectivePermissions.value.includes('admin:full') ||
    effectivePermissions.value.includes('orders:manage')
);
const handleDeleteFromEdit = () => {
  if (!canManageOrders.value || !editingOrder.value) return;
  viewingOrder.value = editingOrder.value;
  showEditModal.value = false;
  showDeleteModal.value = true;
};
const route = useRoute();
const router = useRouter();
const { setContext } = useAI();

useNotifications();
const { subscribeModule, getTopicVersion, publishDomainRefresh } = useAppRefreshBus();
let stopOrdersRefreshSubscription = null;
let lastObservedOrdersVersion = getTopicVersion?.('orders') ?? 0;

// Initialize Composables
const {
  filterState,
  filterDateRange,
  exporting,
  handleFilterChange,
  handleDashboardFilter,
  exportOrders,
  refreshOrders,
  finishInitialization,
} = useOrderFilters(loadOrders);

const {
  showCreateModal,
  showEditModal,
  showDetailModal,
  showStatsModal,
  editingOrder,
  viewingOrder,
  detailHydrating,
  detailHydrationError,
  detailEditLoading,
  isEditing,
  handleCreateOrder,
  openEditModal,
  closeEditModal,
  handleEditSubmit,
  openDetailModal,
  closeDetailModal,
  refreshViewingOrder,
  handleAdminComment,
  refreshAfterComment,
  handleEditFromDetail,
  commenting,
} = useOrderModals(orders, refreshOrders, getOrder, updateOrder, addComment);

const {
  selectedIds,
  batchProcessing,
  batchExporting,
  confirmData,
  handleBatchAction,
  handleBatchChangeStatus,
  handleVoidOrder,
} = useOrderBatch(refreshOrders, batchAction, changeStatus, getOrder);

// Status changing state (local UI state)
const statusChanging = reactive({});
const showDeleteModal = ref(false);
const isDeleting = ref(false);
const lineCommandState = reactive({
  pending: false,
  lineId: null,
  action: '',
  error: '',
});
const lineCommandConfirm = reactive({
  show: false,
  lineId: null,
  action: '',
  quantity: 0,
  title: '',
  message: '',
  confirmText: '',
  type: 'primary',
});
const deliveryConfirm = reactive({
  show: false,
  pending: false,
  note: '',
  title: '',
  message: '',
  confirmText: '',
  type: 'primary',
});
const returnDialog = reactive({
  show: false,
  pending: false,
  lineId: null,
  quantity: 0,
  lineLabel: '',
});
const returnCancelState = reactive({
  pending: false,
  returnId: '',
});

const lineCommandExecutors = {
  reserve: reserveOrderLine,
  release: releaseOrderLine,
  ship: shipOrderLine,
  unship: unshipOrderLine,
  return: returnOrderLine,
};

function openDeliveryConfirm(payload = {}) {
  if (!canManageOrders.value || !viewingOrder.value?.id || deliveryConfirm.pending) return false;

  deliveryConfirm.show = true;
  deliveryConfirm.note = String(payload?.note || '').trim();
  deliveryConfirm.title = t('order.detail.deliveryConfirmTitle');
  deliveryConfirm.message = t('order.detail.deliveryConfirmMessage');
  deliveryConfirm.confirmText = t('order.detail.deliveryConfirmAction');
  deliveryConfirm.type = 'primary';
  return true;
}

function cancelDeliveryConfirm() {
  deliveryConfirm.show = false;
  deliveryConfirm.pending = false;
  deliveryConfirm.note = '';
  deliveryConfirm.title = '';
  deliveryConfirm.message = '';
  deliveryConfirm.confirmText = '';
  deliveryConfirm.type = 'primary';
}

function openLineCommandConfirm({ line, lineId, action, quantity }) {
  const lineLabel = String(line?.snapshotName || line?.id || lineId || '').trim();
  const actionConfig = {
    reserve: {
      title: t('order.detail.reserveConfirmTitle'),
      message: t('order.detail.reserveConfirmMessage', {
        quantity,
        lineLabel: lineLabel || lineId,
      }),
      confirmText: t('order.detail.reserveAction'),
      type: 'primary',
    },
    release: {
      title: t('order.detail.releaseConfirmTitle'),
      message: t('order.detail.releaseConfirmMessage', {
        quantity,
        lineLabel: lineLabel || lineId,
      }),
      confirmText: t('order.detail.releaseAction'),
      type: 'primary',
    },
    ship: {
      title: t('order.detail.shipConfirmTitle'),
      message: t('order.detail.shipConfirmMessage', {
        quantity,
        lineLabel: lineLabel || lineId,
      }),
      confirmText: t('order.detail.shipAction'),
      type: 'warning',
    },
    unship: {
      title: t('order.detail.unshipConfirmTitle'),
      message: t('order.detail.unshipConfirmMessage', {
        quantity,
        lineLabel: lineLabel || lineId,
      }),
      confirmText: t('order.detail.unshipAction'),
      type: 'warning',
    },
    return: {
      title: t('order.detail.returnConfirmTitle'),
      message: t('order.detail.returnConfirmMessage', {
        quantity,
        lineLabel: lineLabel || lineId,
      }),
      confirmText: t('order.detail.returnAction'),
      type: 'warning',
    },
  };
  const config = actionConfig[action];
  if (!config) return false;

  lineCommandConfirm.show = true;
  lineCommandConfirm.lineId = lineId;
  lineCommandConfirm.action = action;
  lineCommandConfirm.quantity = quantity;
  lineCommandConfirm.title = config.title;
  lineCommandConfirm.message = config.message;
  lineCommandConfirm.confirmText = config.confirmText;
  lineCommandConfirm.type = config.type;
  return true;
}

function cancelLineCommandConfirm() {
  lineCommandConfirm.show = false;
  lineCommandConfirm.lineId = null;
  lineCommandConfirm.action = '';
  lineCommandConfirm.quantity = 0;
  lineCommandConfirm.title = '';
  lineCommandConfirm.message = '';
  lineCommandConfirm.confirmText = '';
  lineCommandConfirm.type = 'primary';
}

function openReturnDialog({ line, lineId, quantity }) {
  returnDialog.show = true;
  returnDialog.pending = false;
  returnDialog.lineId = lineId;
  returnDialog.quantity = quantity;
  returnDialog.lineLabel = String(line?.snapshotName || line?.id || lineId || '').trim();
  return true;
}

function cancelReturnDialog() {
  returnDialog.show = false;
  returnDialog.pending = false;
  returnDialog.lineId = null;
  returnDialog.quantity = 0;
  returnDialog.lineLabel = '';
}

const handleOrderLineCommand = async ({ lineId, action, quantity }) => {
  if (!canManageOrders.value || !viewingOrder.value?.id || lineCommandState.pending) return false;

  const executor = lineCommandExecutors[action];
  if (typeof executor !== 'function') return false;
  const line = Array.isArray(viewingOrder.value?.lines)
    ? viewingOrder.value.lines.find((item) => item?.id === lineId)
    : null;

  if (line && !line.variantId) {
    lineCommandState.pending = false;
    lineCommandState.lineId = lineId;
    lineCommandState.action = action;
    lineCommandState.error = t('order.detail.lineCommandVariantRequired');
    return false;
  }

  lineCommandState.error = '';
  if (action === 'return') {
    return openReturnDialog({ line, lineId, quantity });
  }
  return openLineCommandConfirm({ line, lineId, action, quantity });
};

const confirmLineCommand = async () => {
  if (!canManageOrders.value || !viewingOrder.value?.id || lineCommandState.pending) return false;

  const { lineId, action, quantity } = lineCommandConfirm;
  const executor = lineCommandExecutors[action];
  if (!lineId || !action || typeof executor !== 'function') return false;

  cancelLineCommandConfirm();
  lineCommandState.pending = true;
  lineCommandState.lineId = lineId;
  lineCommandState.action = action;
  lineCommandState.error = '';

  let success = false;
  try {
    success = await executor(viewingOrder.value.id, lineId, quantity);
    if (!success) {
      lineCommandState.error = t('order.detail.lineCommandFailed');
      return false;
    }

    await refreshViewingOrder();
    refreshOrders(pagination.page);
    lineCommandState.lineId = null;
    lineCommandState.action = '';
    lineCommandState.error = '';
    return true;
  } finally {
    lineCommandState.pending = false;
  }
};

const confirmDelivery = async () => {
  if (!canManageOrders.value || !viewingOrder.value?.id || deliveryConfirm.pending) return false;

  const orderId = viewingOrder.value.id;
  const note = deliveryConfirm.note;
  deliveryConfirm.pending = true;

  try {
    const success = await confirmOrderDelivery(orderId, note);
    if (!success) return false;

    cancelDeliveryConfirm();
    await refreshViewingOrder();
    refreshOrders(pagination.page);
    return true;
  } finally {
    deliveryConfirm.pending = false;
  }
};

const confirmReturn = async ({ reason, note }) => {
  if (!canManageOrders.value || !viewingOrder.value?.id || !returnDialog.lineId || returnDialog.pending)
    return false;

  const orderId = viewingOrder.value.id;
  const lineId = returnDialog.lineId;
  const quantity = returnDialog.quantity;
  returnDialog.pending = true;
  lineCommandState.pending = true;
  lineCommandState.lineId = lineId;
  lineCommandState.action = 'return';
  lineCommandState.error = '';

  try {
    const success = await returnOrderLine(orderId, lineId, {
      quantity,
      reason,
      note,
    });
    if (!success) {
      lineCommandState.error = t('order.detail.lineCommandFailed');
      return false;
    }

    cancelReturnDialog();
    await refreshViewingOrder();
    refreshOrders(pagination.page);
    lineCommandState.lineId = null;
    lineCommandState.action = '';
    lineCommandState.error = '';
    return true;
  } finally {
    returnDialog.pending = false;
    lineCommandState.pending = false;
  }
};

const handleCancelOrderReturn = async ({ returnId, lineId } = {}) => {
  if (
    !canManageOrders.value ||
    !viewingOrder.value?.id ||
    !returnId ||
    !lineId ||
    returnCancelState.pending
  )
    return false;
  if (typeof cancelOrderLineReturn !== 'function') return false;

  const orderId = viewingOrder.value.id;
  returnCancelState.pending = true;
  returnCancelState.returnId = returnId;
  try {
    const success = await cancelOrderLineReturn(orderId, lineId, returnId);
    if (!success) return false;

    await refreshViewingOrder();
    refreshOrders(pagination.page);
    return true;
  } finally {
    returnCancelState.pending = false;
    returnCancelState.returnId = '';
  }
};

const executeOrderDeletion = async (order) => {
  if (!canManageOrders.value || !order || isDeleting.value) return;
  isDeleting.value = true;
  try {
    const res = await authFetchJson(API.MANAGE_ORDER_UPDATE(order.id), {
      method: 'DELETE',
    });

    if (res.success) {
      publishDomainRefresh?.('orders', { action: 'order_delete', orderId: order.id });
      addToast({ message: res.message || t('order.detail.deleteSuccess'), type: 'success' });
      showDeleteModal.value = false;
      closeDetailModal();
      refreshOrders(pagination.page);
    } else {
      addToast({ message: res.error || res.message || t('common.operationFailed'), type: 'error' });
    }
  } catch (e) {
    addToast({
      message: extractErrorMessage(e, t('common.networkError')),
      type: 'error',
    });
  } finally {
    isDeleting.value = false;
  }
};

// Mobile infinite scroll using composable（翻页时透传完整筛选与日期范围条件）
const mobileInfiniteScroll = useInfiniteScroll(async () => {
  if (loading.value) return;
  if (pagination.page >= pagination.totalPages) {
    mobileInfiniteScroll.setCanLoadMore(false);
    return;
  }
  // Pass append = true to add items instead of replacing
  await loadOrders(
    {
      salesperson: filterState.value.salesperson,
      status: filterState.value.status,
      procurementStatus: filterState.value.procurementStatus,
      deliveryStatus: filterState.value.deliveryStatus,
      search: filterState.value.search,
      startTime: filterDateRange.value.start,
      endTime: filterDateRange.value.end,
      page: pagination.page + 1,
    },
    true
  );
  // Update canLoadMore based on new pagination state
  mobileInfiniteScroll.setCanLoadMore(pagination.page < pagination.totalPages);
});

// 筛选/搜索变化重置到第 1 页后必须复位无限滚动：
// canLoadMore 一旦为 false，触发哨兵节点从 DOM 移除，
// 不复位的话移动端永远停留在第 1 页且无分页控件可补救。
// 顺带清理跨页选择，避免批量操作作用在已不可见的订单上。
watch(filterState, () => {
  mobileInfiniteScroll.reset();
  selectedIds.value = [];
}, { deep: true });

// Wrappers to inject pagination
const onEditSubmit = (payload) => handleEditSubmit(payload, pagination.page);

const routeQueryScope = useKeepAliveRouteQuery({
  routePath: '/admin/orders',
  route,
  router,
});

// SOTA: 仅在当前订单视图活跃且路径匹配时响应 salesperson 筛选参数，杜绝失活期跨页误清空与后台重拉
routeQueryScope.watchQueryParam('salesperson', (newVal) => {
  // 只更新筛选状态：filterState 的 deep watch 会统一触发
  // handleFilterChange（重置回第 1 页）。此前在这里再显式
  // refreshOrders() 会以"当前页码 + 新筛选"发出第二个请求与
  // deep watch 竞态，深链可能落在筛选后为空的旧页上
  filterState.value.salesperson = newVal || '';
});

// SOTA: 仅在当前订单视图活跃且路径匹配时消费 ?id= 深链，杜绝他页 ?id= 唤醒后台僵尸订单弹窗
routeQueryScope.watchQueryParam(
  'id',
  async (newId) => {
    if (!newId || !routeQueryScope.isScopeActive.value) return;
    await openDetailModal({ id: newId });
  },
  { immediate: true, ignoreEmpty: true }
);

// SOTA: 弹窗关闭时仅在当前路由活跃态清理 URL 中的 id 参数，杜绝跨路由误删目标页 query
routeQueryScope.bindModalQueryCleanup(showDetailModal, 'id');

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

// Lifecycle
const syncObservedOrdersVersion = () => {
  lastObservedOrdersVersion = getTopicVersion?.('orders') ?? lastObservedOrdersVersion;
};

const startOrdersRefreshSubscription = () => {
  if (stopOrdersRefreshSubscription) return;
  stopOrdersRefreshSubscription = subscribeModule('orders', () => {
    syncObservedOrdersVersion();
    if (!showEditModal.value && !showDetailModal.value && !showCreateModal.value) {
      refreshOrders(pagination.page);
    }
  });
};

const stopOrdersRefreshSubscriptionSafe = () => {
  stopOrdersRefreshSubscription?.();
  stopOrdersRefreshSubscription = null;
};

let skipFirstActivated = true;

onMounted(() => {
  startOrdersRefreshSubscription();

  // 从 URL 参数读取销售筛选 (从销售管理页面跳转过来)
  const salespersonParam = routeQueryScope.getQueryValue('salesperson');
  if (salespersonParam) {
    filterState.value.salesperson = salespersonParam;
  }

  // 使用 refreshOrders 以确保应用所有当前筛选条件
  refreshOrders();
  syncObservedOrdersVersion();
  // 初始化完成后允许 watch 监听后续变化
  finishInitialization();
});

onActivated(() => {
  startOrdersRefreshSubscription();
  if (skipFirstActivated) {
    skipFirstActivated = false;
    return;
  }
  // 仅在失活期间 orders 主题版本发生变更时才触发增量刷新，避免切回无变化页时截断移动端已加载多页
  const latestVersion = getTopicVersion?.('orders');
  if (latestVersion !== undefined && latestVersion === lastObservedOrdersVersion) {
    return;
  }
  syncObservedOrdersVersion();
  if (!showEditModal.value && !showDetailModal.value && !showCreateModal.value) {
    refreshOrders(pagination.page);
  }
});

onDeactivated(() => {
  syncObservedOrdersVersion();
  stopOrdersRefreshSubscriptionSafe();
});

// Pagination change
const changePage = (page) => {
  refreshOrders(page);
};

// Status Change Handler (Local wrapper)
const handleStatusChange = async (order, { status, note, force }) => {
  if (!canManageOrders.value) return false;
  statusChanging[order.id] = true;
  try {
    const success = await changeStatus(order.id, status, note, force);
    if (success) {
      if (filterState.value.status && filterState.value.status !== status) {
        handleFilterChange();
      } else {
        order.status = status;
      }
    }
    return success;
  } finally {
    statusChanging[order.id] = false;
  }
};
onUnmounted(() => {
  // 清理局部 UI 状态
  Object.keys(statusChanging).forEach((key) => delete statusChanging[key]);
  stopOrdersRefreshSubscriptionSafe();
});
</script>
