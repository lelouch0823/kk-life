<template>
  <div class="base-container">
    <!-- Screen View (网页模式) -->
    <div class="screen-view space-y-6">
      <!-- 主要内容区域 Grid（移动端优先展示商品图/信息/预订明细，桌面端保持左 8 右 4 双栏） -->
      <div class="grid grid-cols-1 items-start gap-4 lg:grid-cols-12">
        <!-- 左侧：图片与商品明细区域 (PC端占 8列) -->
        <div class="min-w-0 space-y-4 lg:col-span-7">
          <!-- 商品图片 -->
          <OrderFileGrid :files="order.files" @preview="handlePreview" />

          <!-- 商品信息 (PC端显示在左侧下方，放大显示) -->
          <OrderInfoCard
            :data="displayData"
            :quantity="orderQuantity"
            :has-correction="hasCorrection"
            @view-correction="showCorrectionModal = true"
          />

          <OrderLinesCard
            :lines="orderLines"
            :mode="mode"
            :can-manage="canManage"
            :order-status="order.status"
            :delivery-status="deliveryStatus"
            :line-command-state="lineCommandState"
            @line-command="$emit('line-command', $event)"
          />

          <OrderPreorderTriagePanel
            v-if="mode === 'admin' && order?.id"
            :order-id="order.id"
            :order-updated-at="order.updatedAt || null"
            :can-manage="canManage"
            @refresh-order="$emit('refresh')"
          />
        </div>

        <!-- 右侧：信息区域 (PC端占 4列) -->
        <div class="min-w-0 space-y-4 lg:col-span-5">
          <!-- 客户信息 (仅当有有效客户数据时显示) -->
          <OrderPersonCard
            v-if="hasCustomerInfo"
            :title="t('customer.detail.title')"
            :name="order.customer.name"
            :subtitle="order.customer.company"
            :phone="order.customer.phone"
            avatar-class="bg-info-bg text-info"
          />

          <!-- 销售人员信息 (仅管理员可见) -->
          <OrderPersonCard
            v-if="(mode === 'admin' || !mode) && order.salesperson"
            :title="t('order.detail.submittedBy')"
            :name="order.salesperson.name"
            :subtitle="order.storeNameSnapshot || order.salesperson.store"
            :phone="order.salesperson.phone"
            avatar-class="bg-primary-bg text-primary"
          />

          <!-- 订单头部 -->
          <OrderStatusHeader
            :order-no="order.orderNo"
            :product-name="productName"
            :status="normalizedOrderStatus"
            :procurement-status="normalizedProgressStatus"
            :delivery-status="deliveryStatus"
            :can-confirm-delivery="canConfirmDelivery"
            :delivery-confirm-pending="deliveryConfirmPending"
            :delivery-confirmed-at="order.deliveryConfirmedAt"
            :delivery-confirmed-by="order.deliveryConfirmedBy"
            :delivery-note="order.deliveryNote"
            :quantity="orderQuantity"
            @confirm-delivery="$emit('confirm-delivery')"
          />

          <!-- 右栏语义分组 Tab：降低长栈信息认知负荷，切 Tab 保留子组件状态 -->
          <SegmentedControl
            v-model="activeSidebarTab"
            :options="sidebarTabOptions"
            :aria-label="t('order.detail.sectionTabsLabel', '订单详情分组')"
            size="sm"
            block
            data-testid="order-detail-sidebar-tabs"
          />

          <!-- 分组 1：履约与物流 -->
          <div
            v-show="activeSidebarTab === 'fulfillment'"
            data-testid="order-detail-tab-fulfillment"
            class="space-y-4"
          >
            <!-- 物流跟踪 -->
            <OrderLogisticsCard
              v-if="order.id"
              :order-id="order.id"
              :mode="mode"
              :can-manage="canManage"
              :initial-tracking-no="order.currentData?.trackingNo || ''"
              :initial-carrier="order.currentData?.carrier || 'express'"
              @logistics-updated="$emit('refresh')"
            />

            <OrderShipmentHistoryCard :shipments="orderShipments" />

            <OrderReturnHistoryCard
              :returns="orderReturns"
              :mode="mode"
              :can-manage="canManage"
              :cancelling-return-id="returnCancelState?.returnId || ''"
              @cancel-return="$emit('cancel-return', $event)"
            />
          </div>

          <!-- 分组 2：资金与利润 (仅管理员可见) -->
          <div
            v-if="mode === 'admin'"
            v-show="activeSidebarTab === 'finance'"
            data-testid="order-detail-tab-finance"
            class="space-y-4"
          >
            <!-- 付款记录 -->
            <OrderPaymentCard
              v-if="order.id"
              :order-id="order.id"
              :order-status="order.status"
              :can-manage="canManage"
              :initial-payments="order.payments"
              :initial-summary="order.paymentSummary"
              @payment-changed="handlePaymentChanged"
            />

            <!-- 利润分析 -->
            <OrderProfitCard v-if="order.profit" :profit="order.profit" />
          </div>

          <!-- 分组 3：动态与留言 -->
          <div
            v-show="activeSidebarTab === 'activity'"
            data-testid="order-detail-tab-activity"
            class="space-y-4"
          >
            <!-- 时间轴 -->
            <div class="rounded-2xl border border-(--border-color) bg-(--bg-card) p-4">
              <h3 class="mb-4 text-sm font-medium text-(--text-main)">{{ t('order.detail.timeline') }}</h3>
              <OrderTimeline :timeline="order.timeline" />
            </div>

            <div
              v-if="markReadError"
              class="border-warning/30 rounded-xl border bg-(--color-warning-bg)/60 p-3"
              data-testid="mark-read-warning"
            >
              <p class="text-sm text-(--text-main)">{{ markReadError }}</p>
              <AppButton
                variant="primary"
                size="sm"
                class="mt-2"
                data-testid="mark-read-retry"
                @click="retryMarkAsRead"
              >
                {{ t('common.retry') }}
              </AppButton>
            </div>

            <!-- 留言输入（管理端只读模式下隐藏，销售端本人订单可留言） -->
            <OrderCommentInput
              v-if="mode !== 'admin' || canManage"
              ref="commentInputRef"
              :loading="commenting"
              :error="commentError"
              :pending-comment="pendingComment"
              @submit="sendComment"
              @retry="retryComment"
            />
          </div>
        </div>
      </div>

      <!-- 修正对比弹窗 -->
      <Modal
        v-model="showCorrectionModal"
        :title="t('order.detail.correctionCompare')"
        size="md"
        body-class="max-h-[60dvh] overflow-y-auto space-y-4 p-4"
      >
        <div
          v-for="correction in corrections"
          :key="correction.id"
          class="rounded-lg border border-(--border-color) p-3"
        >
          <p class="mb-2 text-xs text-(--text-secondary)">{{ formatTime(correction.createdAt) }}</p>
          <div class="flex items-start gap-2 text-sm">
            <span class="shrink-0 pt-0.5 text-(--text-secondary)">{{ correction.fieldName }}:</span>
            <span class="text-danger/60 min-w-0 flex-1 wrap-break-word line-through">
              {{ correction.oldValue }}</span
            >
            <AppIcon name="arrow-right" class="mt-0.5 size-4 shrink-0 text-(--text-secondary)" />
            <span class="text-success min-w-0 flex-1 font-medium wrap-break-word">{{
              correction.newValue
            }}</span>
          </div>
          <p class="mt-2 text-xs wrap-break-word whitespace-pre-wrap text-(--text-secondary)">
            <span class="font-medium text-(--text-main)">{{ t('order.detail.correctionReason') }}:</span>
            {{ correction.reason }}
          </p>
        </div>
      </Modal>

      <!-- 编辑弹窗 -->
      <OrderEditModal
        v-if="showEditModal"
        :order="order"
        :mode="'sales'"
        variant-select-policy="allow_out_of_stock"
        :submitting="submitting"
        @close="showEditModal = false"
        @submit="handleUpdate"
      />

      <!-- 作废确认弹窗 -->
      <ConfirmDialog
        v-model="confirmData.show"
        :title="confirmData.title"
        :message="confirmData.message"
        :type="confirmData.type"
        :loading="confirmData.loading"
        @confirm="handleConfirm"
      />
    </div>

    <!-- Print View (文档模式 - A4 SOTA) -->
    <OrderPrintView ref="printViewRef" :order="order" class="hidden" />

    <!-- Lightbox -->
    <Lightbox
      :visible="visible"
      :current-file="currentFile"
      :current-index="currentIndex"
      :total="total"
      :files="files"
      @close="close"
      @prev="prev"
      @next="next"
      @jump="handleJump"
    />
  </div>
</template>

<script setup>
import { ref, computed, onMounted, watch, defineAsyncComponent } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useToast } from '@/composables/useToast';
import { useRequestAdapters } from '@/composables/useRequestAdapters';
import { API } from '@/utils/constants';
import { useLightbox } from '@/composables/useLightbox';
import { formatTimelineTime as formatTime } from '@/utils/formatters';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import SegmentedControl from '@/components/ui/SegmentedControl.vue';
import { extractErrorMessage } from '@/utils/api-helpers';
import { normalizeOrderStatus as normalizeCanonicalOrderStatus } from '@/utils/order-state-machine';

// Sub-components
import OrderTimeline from './OrderTimeline.vue';
import OrderFileGrid from './OrderFileGrid.vue';
import OrderInfoCard from './OrderInfoCard.vue';
import OrderCommentInput from './OrderCommentInput.vue';
import OrderPersonCard from './OrderPersonCard.vue';
import OrderStatusHeader from './OrderStatusHeader.vue';
import OrderShipmentHistoryCard from './OrderShipmentHistoryCard.vue';
import OrderReturnHistoryCard from './OrderReturnHistoryCard.vue';
import OrderPaymentCard from './OrderPaymentCard.vue';
import OrderProfitCard from './OrderProfitCard.vue';
import OrderLogisticsCard from './OrderLogisticsCard.vue';
import OrderPrintView from './OrderPrintView.vue';
import { usePdfExport } from '@/composables/usePdfExport';
import OrderLinesCard from './OrderLinesCard.vue';
import OrderPreorderTriagePanel from './OrderPreorderTriagePanel.vue';
const OrderEditModal = defineAsyncComponent(() => import('../OrderEditModal.vue'));
import Modal from '@/components/ui/Modal.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
import Lightbox from '@/components/ui/Lightbox.vue';
import { useConfirmDialog } from '@/composables/useConfirmDialog';
import {
  buildOrderDetailDisplayData,
  isMultilineOrder,
  resolveOrderDeliveryStatus,
  resolveOrderProgressStatus,
  resolveOrderQuantity,
} from '@/utils/order-display';
import { PROCUREMENT_STATUS_OPTIONS } from '@/utils/procurement-status';

const props = defineProps({
  order: { type: Object, required: true },
  mode: { type: String, default: 'sales' },
  canManage: { type: Boolean, default: true },
  commentError: { type: String, default: '' },
  pendingComment: { type: String, default: '' },
  commentClearKey: { type: Number, default: 0 },
  commenting: { type: Boolean, default: false },
  lineCommandState: {
    type: Object,
    default: () => ({
      pending: false,
      lineId: null,
      action: '',
      error: '',
    }),
  },
  deliveryConfirmPending: {
    type: Boolean,
    default: false,
  },
  returnCancelState: {
    type: Object,
    default: () => ({
      pending: false,
      returnId: '',
    }),
  },
});

const emit = defineEmits([
  'back',
  'comment',
  'refresh',
  'duplicate',
  'edit',
  'delete-order',
  'line-command',
  'confirm-delivery',
  'cancel-return',
]);

const { t } = useI18n();
const { addToast } = useToast();
const { requestSales } = useRequestAdapters();

const activeSidebarTab = ref(props.mode === 'admin' ? 'fulfillment' : 'activity');
const sidebarTabOptions = computed(() => {
  if (props.mode === 'admin') {
    return [
      {
        value: 'fulfillment',
        label: t('order.detail.tabFulfillment', '履约与物流'),
        testId: 'sidebar-tab-fulfillment',
      },
      {
        value: 'finance',
        label: t('order.detail.tabFinance', '资金与利润'),
        testId: 'sidebar-tab-finance',
      },
      {
        value: 'activity',
        label: t('order.detail.tabActivity', '动态与留言'),
        testId: 'sidebar-tab-activity',
      },
    ];
  }
  return [
    {
      value: 'activity',
      label: t('order.detail.tabActivity', '动态与留言'),
      testId: 'sidebar-tab-activity',
    },
    {
      value: 'fulfillment',
      label: t('order.detail.tabFulfillment', '履约与物流'),
      testId: 'sidebar-tab-fulfillment',
    },
  ];
});

watch(
  () => props.mode,
  (nextMode) => {
    const allowed = sidebarTabOptions.value.map((item) => item.value);
    if (!allowed.includes(activeSidebarTab.value)) {
      activeSidebarTab.value = nextMode === 'admin' ? 'fulfillment' : 'activity';
    }
  }
);

const showCorrectionModal = ref(false);
const showEditModal = ref(false);
const submitting = ref(false);
const printViewRef = ref(null);
const commentInputRef = ref(null);
const markReadError = ref('');
const markedReadOrderIds = new Set();
let markReadInFlight = false;

// 确认弹窗状态
const { confirmData, askConfirm, handleConfirm } = useConfirmDialog();

// 清除红点（按 orderId 去重，避免父级刷新或缓存命中时无限重挂载死循环）
const markAsRead = async ({ force = false } = {}) => {
  const targetOrderId = props.order?.id;
  if (props.mode !== 'sales' || !props.order?.hasNewFeedback || !targetOrderId) return;
  if (!force && (markedReadOrderIds.has(targetOrderId) || markReadInFlight)) return;

  markReadInFlight = true;
  try {
    const response = await requestSales(API.SALES_ORDER_READ(targetOrderId), {
      method: 'PATCH',
    });
    if (!response.ok) {
      markReadError.value = t('common.loadFailed');
      return;
    }
    markedReadOrderIds.add(targetOrderId);
    markReadError.value = '';
    emit('refresh');
  } catch (_e) {
    markReadError.value = t('common.networkError');
  } finally {
    markReadInFlight = false;
  }
};

const retryMarkAsRead = async () => {
  await markAsRead({ force: true });
};

// 是否有有效的客户信息 (SOTA: 精确检查客户数据有效性)
const hasCustomerInfo = computed(() => {
  const customer = props.order.customer;
  return customer && typeof customer === 'object' && customer.name?.trim();
});

// 当前数据
const orderLines = computed(() => (Array.isArray(props.order.lines) ? props.order.lines : []));
const orderShipments = computed(() =>
  Array.isArray(props.order.shipments) ? props.order.shipments : []
);
const orderReturns = computed(() =>
  Array.isArray(props.order.returns) ? props.order.returns : []
);
const orderQuantity = computed(() => resolveOrderQuantity(props.order));
const normalizedOrderStatus = computed(() => {
  const canonical = normalizeCanonicalOrderStatus(props.order?.status);
  if (canonical) return canonical;
  const raw = String(props.order?.status || '')
    .trim()
    .toLowerCase();
  if (raw === 'completed') return 'fulfilled';
  return raw || 'pending';
});
const progressStatus = computed(() => resolveOrderProgressStatus(props.order));
const normalizedProgressStatus = computed(() => {
  const raw = String(progressStatus.value || '')
    .trim()
    .toLowerCase();
  return PROCUREMENT_STATUS_OPTIONS.includes(raw) ? raw : 'none';
});
const VALID_DELIVERY_STATUSES = new Set([
  'not_shipped',
  'in_transit',
  'delivered',
  'partially_returned',
  'returned',
]);
const deliveryStatus = computed(() => {
  const raw = String(resolveOrderDeliveryStatus(props.order) || '')
    .trim()
    .toLowerCase();
  return VALID_DELIVERY_STATUSES.has(raw) ? raw : 'not_shipped';
});
const multilineSummaryName = computed(() =>
  isMultilineOrder(props.order)
    ? t('order.detail.multilineSummary', { count: orderLines.value.length })
    : ''
);
const canConfirmDelivery = computed(
  () =>
    props.mode === 'admin' &&
    props.canManage &&
    normalizeCanonicalOrderStatus(props.order?.status) === 'fulfilled' &&
    deliveryStatus.value === 'in_transit'
);
const displayData = computed(() =>
  buildOrderDetailDisplayData(props.order, {
    multilineSummaryName: multilineSummaryName.value,
  })
);
const productName = computed(() => displayData.value.name);

// 是否有修正
const hasCorrection = computed(() => {
  return props.order.timeline?.some((t) => t.actionType === 'field_updated');
});

// 获取修正记录
const corrections = computed(() => {
  return props.order.timeline?.filter((t) => t.actionType === 'field_updated') || [];
});

// 发送留言
const sendComment = (text) => {
  emit('comment', text);
};

const retryComment = (text) => {
  const retryText = text || props.pendingComment || commentInputRef.value?.getText?.() || '';
  if (!retryText) return;
  emit('comment', retryText);
};

// 付款变更后刷新订单
const handlePaymentChanged = () => {
  emit('refresh');
};

// 预览图片
// 预览图片
const files = computed(() => props.order.files || []);
const {
  visible,
  currentFile,
  currentIndex,
  total,
  open,
  close,
  prev,
  next,
} = useLightbox(files);

const handlePreview = (file) => {
  const index = files.value.findIndex((f) => f.id === file.id);
  if (index !== -1) {
    open(file, index);
  }
};

const handleJump = (index) => {
  const target = files.value[index];
  if (target) {
    open(target, index);
  }
};

const handleVoid = () => {
  askConfirm({
    title: t('common.confirm'),
    message: t('common.confirmVoid'),
    type: 'danger',
    onConfirm: executeVoid,
  });
};

const executeVoid = async () => {
  if (!props.order?.id) return;

  try {
    const res = await requestSales(API.SALES_ORDER_DETAIL(props.order.id), {
      method: 'DELETE',
    });
    const result = await res.json();

    if (result.success) {
      addToast({ message: t('common.success'), type: 'success' });
      emit('refresh');
    } else {
      addToast({
        message: result.error || result.message || t('common.operationFailed'),
        type: 'error',
      });
    }
  } catch (err) {
    addToast({
      message: extractErrorMessage(err, t('common.networkError')),
      type: 'error',
    });
  }
};

// 更新订单
const handleUpdate = async (payload) => {
  if (!props.order?.id || submitting.value) return;

  const { updates, fileIds, reason, productId, variantId, expectedUpdatedAt } = payload;

  submitting.value = true;
  try {
    // 发送正确的 payload 结构：updates, reason, fileIds 都在顶层
    const requestBody = { updates, reason };
    if (fileIds) {
      requestBody.fileIds = fileIds;
    }
    if (productId !== undefined) {
      requestBody.productId = productId;
    }
    if (variantId !== undefined) {
      requestBody.variantId = variantId;
    }
    if (expectedUpdatedAt != null) {
      requestBody.expectedUpdatedAt = expectedUpdatedAt;
    }

    const res = await requestSales(API.SALES_ORDER_DETAIL(props.order.id), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(requestBody),
    });
    const result = await res.json();

    if (result.success) {
      addToast({ message: t('common.success'), type: 'success' });
      showEditModal.value = false;
      emit('refresh');
    } else {
      addToast({
        message: result.error || result.message || t('common.operationFailed'),
        type: 'error',
      });
    }
  } catch (err) {
    addToast({
      message: extractErrorMessage(err, t('common.networkError')),
      type: 'error',
    });
  } finally {
    submitting.value = false;
  }
};

const { exportToPdf } = usePdfExport();

const handleSavePdf = () => {
  const element = printViewRef.value?.$el;
  if (!element) return;
  exportToPdf(element, {
    filename: `Order_${props.order.orderNo}`,
  });
};

watch(
  () => props.commentClearKey,
  () => {
    commentInputRef.value?.clear?.();
  }
);

watch(
  () => props.order?.id,
  (nextId, prevId) => {
    if (nextId && nextId !== prevId) {
      markReadError.value = '';
      markAsRead();
    }
  }
);

onMounted(() => {
  markAsRead();
});

defineExpose({ handleSavePdf, handleVoid, retryMarkAsRead });
</script>

<style scoped>
/* Screen View Styles */
@media screen {
  .print-view {
    display: none !important;
  }
}

/* Print View Styles (组件作用域) */
@media print {
  .screen-view {
    display: none !important;
  }

  .print-view {
    display: block !important;
    width: 100%;
    color: black;
    font-family:
      ui-sans-serif,
      system-ui,
      -apple-system,
      BlinkMacSystemFont,
      'Segoe UI',
      Roboto,
      'Helvetica Neue',
      Arial,
      sans-serif;
  }

  .break-inside-avoid {
    break-inside: avoid;
  }
}
</style>

<style>
/* 全局打印外层壳元素隐藏规则必须置于非 scoped 块，否则属性选择器会令其失效 */
@media print {
  @page {
    size: A4;
    margin: 1.5cm;
  }

  body {
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
    background: white;
  }

  button,
  .flex.items-center.justify-between,
  .fixed.inset-0,
  nav,
  header {
    display: none !important;
  }
}
</style>
