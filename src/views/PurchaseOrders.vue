<template>
  <div class="space-y-6">
    <!-- 无采购单读取权限时，直接展示权限说明并提供重试入口。 -->
    <PermissionDeniedState
      v-if="errorCode === ErrorCode.FORBIDDEN"
      :title="t('purchaseOrder.permissionDenied')"
      :description="error || t('purchaseOrder.permissionDeniedDesc')"
      home-to="/admin/forbidden"
      :home-text="t('common.viewDetails')"
      @retry="loadList"
    />
    <template v-else>
      <ManagementListShell
        :title="t('purchaseOrder.title')"
        :description="t('purchaseOrder.subtitle')"
      >
        <template #actions>
          <AppButton
            variant="secondary"
            :text="t('purchaseOrder.action.viewSuggestions')"
            @click="showSuggestions = true"
          >
            <template #icon-left>
              <AppIcon name="light-bulb" class="size-4" />
            </template>
          </AppButton>
          <AppButton
            variant="primary"
            data-testid="purchase-order-open-create"
            :text="t('purchaseOrder.action.create')"
            @click="showCreateModal = true"
          >
            <template #icon-left>
              <AppIcon name="plus" class="size-4" />
            </template>
          </AppButton>
        </template>

        <template #content>
          <!-- 草稿恢复提示 -->
          <div
            v-if="hasPoDraft"
            class="flex items-center justify-between gap-3 rounded-xl border border-(--color-info-text)/20 bg-(--color-info-bg)/40 px-3 py-2"
            data-testid="po-draft-banner"
          >
            <p class="text-sm text-(--text-main)">
              {{ t('formDraft.poFound', '发现未保存的采购单草稿') }}
              <span v-if="getPoDraftAgeText()" class="text-(--text-secondary)">
                ({{ getPoDraftAgeText() }})
              </span>
            </p>
            <div class="flex items-center gap-2">
              <AppButton variant="ghost" size="sm" data-testid="po-draft-restore" @click="handleRestorePoDraft">
                {{ t('formDraft.restore', '恢复') }}
              </AppButton>
              <AppButton variant="ghost" size="sm" data-testid="po-draft-discard" @click="showDiscardDraftConfirm = true">
                {{ t('formDraft.discard', '丢弃') }}
              </AppButton>
            </div>
          </div>

          <PurchaseOrderOverviewBanner
            :title="t('purchaseOrder.overviewTitle', '采购概览')"
            :description="t('purchaseOrder.overviewSubtitle', '查看采购单状态分布、在途链路与关键运营信号')"
            :total="total"
            :loading="loading"
            :stats="stats"
            :stat-cards="statCards"
            :console-signals="consoleSignals"
            :active-status="filters.status"
            @toggle-status-filter="toggleStatusFilter"
          />

          <!-- 视觉归并队列：页面已要求 products:manage，buyer 可直接处理无需 orders:read -->
          <div
            class="rounded-2xl border border-(--border-color) bg-(--bg-card) p-4 space-y-3"
            data-testid="po-preorder-triage-queue-card"
          >
            <div class="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 class="text-sm font-semibold text-(--text-main)">
                  {{ t('purchaseOrder.triageQueue.title') }}
                </h3>
                <p class="mt-0.5 text-xs text-(--text-secondary)">
                  {{ t('purchaseOrder.triageQueue.subtitle') }}
                </p>
              </div>
              <AppButton
                type="button"
                variant="surface"
                size="sm"
                data-testid="po-preorder-triage-toggle"
                :aria-expanded="String(showPreorderTriageQueue)"
                @click="showPreorderTriageQueue = !showPreorderTriageQueue"
              >
                {{
                  showPreorderTriageQueue
                    ? t('purchaseOrder.triageQueue.toggleHide')
                    : t('purchaseOrder.triageQueue.toggleShow')
                }}
              </AppButton>
            </div>
            <OrderPreorderTriagePanel v-if="showPreorderTriageQueue" order-id="" />
          </div>

          <PurchaseOrderListTable
            :columns="columns"
            :list="displayedList"
            :loading="loading"
            :empty-text="t('purchaseOrder.empty')"
            :search-query="filters.search"
            :status-config="statusConfig"
            :format-date="formatDate"
            :format-purchase-currency="formatPurchaseCurrency"
            :build-receipt-progress-summary="buildReceiptProgressSummary"
            :get-progress-status-label="getProgressStatusLabel"
            :get-progress-status-variant="getProgressStatusVariant"
            :get-list-status-variant="getListStatusVariant"
            @update:search-query="handleSearchQueryUpdate"
            @search="handleListSearch"
            @row-click="(row) => openDetail(row.id)"
          />

          <div
            v-if="totalPages > 1"
            class="flex flex-wrap items-center justify-between gap-2 border-t border-(--border-color)/70 bg-(--bg-muted)/35 px-4 py-3"
          >
            <p class="text-sm text-(--text-secondary)">
              {{ t('purchaseOrder.pagination.total', { count: total }) }}
            </p>
            <Pagination
              :current-page="filters.page"
              :total-pages="totalPages"
              @change="goToPage"
            />
          </div>

          <PurchaseOrderDetailDrawer
            v-if="mountedOverlays.detail || showDetail"
            :show="showDetail"
            :detail-loading="_detailLoading"
            :detail-error="detailError || ''"
            :detail="detail"
            :status-config="statusConfig"
            :summary-cards="detailSummaryCards"
            :next-statuses="nextStatuses"
            :status-updating="statusUpdating"
            :updating-item-ids="updatingItemIds"
            :on-update-item="handleDetailUpdateItem"
            :steps-list="stepsList"
            :receipt-timeline="receiptTimeline"
            :receipt-receivable-count="receiptReceivableCount"
            :can-record-receipts="canRecordReceipts"
            :can-close-shortages="canCloseShortages"
            :t="t"
            :helpers="detailHelpers"
            :get-file-url="getFileUrl"
            @close="showDetail = false"
            @retry-detail="retryDetail"
            @status-update="handleStatusUpdate"
            @open-cost-modal="openCostModal"
            @open-order-picker="openOrderPicker"
            @open-product-picker="openProductPicker"
            @view-product-detail="handleViewProductDetail"
            @update-item="handleDetailUpdateItem"
            @remove-item="handleDetailRemoveItem"
            @open-receipt-modal="openReceiptModal"
            @open-shortage-modal="openShortageModal"
            @open-reversal-modal="openReceiptReversalModal"
          />

          <PurchaseOrderCreateDrawer
            v-if="mountedOverlays.create || showCreateModal"
            :show="showCreateModal"
            :t="t"
            :create-form="createForm"
            :currency-options="currencyOptions"
            :allocation-method-options="allocationMethodOptions"
            :po-items="poItems"
            :total-create-qty="totalCreateQty"
            :creating="creating"
            :get-file-url="getFileUrl"
            @close="showCreateModal = false"
            @update:create-form="Object.assign(createForm, $event)"
            @open-order-picker="openOrderPicker"
            @open-product-picker="openProductPicker"
            @remove-item="removePoItem"
            @submit="handleCreate"
          />

          <PurchaseOrderShortageModal
            v-if="mountedOverlays.shortage || showShortageClosureModal"
            :show="showShortageClosureModal"
            :t="t"
            :shortage-drafts="shortageDrafts"
            :shortage-draft-selected-count="shortageDraftSelectedCount"
            :shortage-draft-selected-qty="shortageDraftSelectedQty"
            :shortage-batch-count="shortageBatchCount"
            :shortage-submit-disabled="shortageSubmitDisabled"
            :shortage-submitting="shortageSubmitting"
            :format-integer="formatInteger"
            :is-shortage-draft-invalid="isShortageDraftInvalid"
            @close="closeShortageModal"
            @submit="submitShortageClosures"
          />

          <PurchaseOrderReceiptModal
            v-if="mountedOverlays.receipt || showReceiptModal"
            :show="showReceiptModal"
            :t="t"
            :receipt-drafts="receiptDrafts"
            :receipt-draft-selected-count="receiptDraftSelectedCount"
            :receipt-draft-selected-qty="receiptDraftSelectedQty"
            :receipt-batch-count="receiptBatchCount"
            :receipt-submit-disabled="receiptSubmitDisabled"
            :receipt-submitting="receiptSubmitting"
            :format-integer="formatInteger"
            :is-receipt-draft-invalid="isReceiptDraftInvalid"
            @close="closeReceiptModal"
            @submit="submitReceipts"
          />

          <PurchaseOrderCostModal
            v-if="mountedOverlays.cost || showCostModal"
            :show="showCostModal"
            :t="t"
            :cost-draft="costDraft"
            :currency-options="currencyOptions"
            :allocation-method-options="allocationMethodOptions"
            :cost-submitting="costSubmitting"
            :can-allocate-current-purchase-order="canAllocateCurrentPurchaseOrder"
            :is-allocation-blocked-by-zero-receipt="isAllocationBlockedByZeroReceipt"
            @close="closeCostModal"
            @update:cost-draft="Object.assign(costDraft, $event)"
            @save="saveCostSettings()"
            @allocate="saveCostSettings({ allocateAfterSave: true })"
          />

          <PurchaseOrderReceiptReversalModal
            v-if="mountedOverlays.reversal || showReceiptReversalModal"
            :show="showReceiptReversalModal"
            :t="t"
            :active-receipt-for-reversal="activeReceiptForReversal"
            :reason="receiptReversalReason"
            :receipt-reversal-submitting="receiptReversalSubmitting"
            :format-integer="formatInteger"
            :format-date-time="formatDate"
            @close="closeReceiptReversalModal"
            @update:reason="receiptReversalReason = $event"
            @submit="submitReceiptReversal"
          />

          <PurchaseOrderSupportOverlays
            v-if="mountedOverlays.support || Boolean(viewProductId) || showOrderPicker || showProductPicker"
            :view-product-id="viewProductId"
            :show-order-picker="showOrderPicker"
            :exclude-order-ids="excludeOrderIds"
            :show-product-picker="showProductPicker"
            :existing-brands="existingBrands"
            :selected-variant-ids-for-picker="selectedVariantIdsForPicker"
            :picker-submitting="pickerSubmitting"
            @close-product-detail="viewProductId = null"
            @close-order-picker="showOrderPicker = false"
            @orders-selected="handleOrdersSelected"
            @close-product-picker="showProductPicker = false"
            @products-selected="handleProductsSelected"
          />

          <PurchaseOrderSuggestionsDrawer
            v-if="mountedOverlays.suggestions || showSuggestions"
            :show="showSuggestions"
            :t="t"
            :suggestions-loading="suggestionsLoading"
            :submitting="creatingFromSuggestions"
            :suggestions="suggestions"
            :suggestion-summary-cards="suggestionSummaryCards"
            :selected-suggestions="selectedSuggestions"
            :selected-suggestion-order-ids="selectedSuggestionOrderIds"
            :build-suggestion-meta="buildSuggestionMeta"
            :build-suggestion-variant-label="buildSuggestionVariantLabel"
            :get-suggestion-order-ids="getSuggestionOrderIds"
            @close="showSuggestions = false"
            @submit="handleCreateFromSuggestions"
            @update:selected-suggestions="selectedSuggestions = $event"
          />
        </template>
      </ManagementListShell>
    </template>

    <ConfirmDialog
      v-model="showDiscardDraftConfirm"
      type="warning"
      :title="t('formDraft.discard', '丢弃')"
      :message="t('purchaseOrder.ui.discardDraftConfirm', '确定要丢弃当前采购单草稿吗？此操作无法撤销。')"
      :confirm-text="t('formDraft.discard', '丢弃')"
      :cancel-text="t('common.cancel')"
      @confirm="handleDiscardPoDraft"
    />

    <ConfirmDialog
      v-model="showRemoveItemConfirm"
      type="warning"
      :title="t('purchaseOrder.detail.removeItemTitle', '移除商品')"
      :message="removeItemConfirmMessage"
      :confirm-text="t('common.confirm')"
      :cancel-text="t('common.cancel')"
      :loading="removingItem"
      @confirm="confirmDetailRemoveItem"
    />

    <ConfirmDialog
      v-model="showStatusConfirm"
      :type="pendingTargetStatus === 'cancelled' ? 'danger' : 'warning'"
      :title="statusConfirmTitle"
      :message="statusConfirmMessage"
      :confirm-text="t('common.confirm')"
      :cancel-text="t('common.cancel')"
      :loading="statusUpdating"
      @confirm="confirmStatusUpdate"
    />
  </div>
</template>

<script setup>
import { ref, reactive, computed, watch, defineAsyncComponent } from 'vue';
import { useRoute } from 'vue-router';
import { useI18n } from '@/composables/useI18n';
import { usePurchaseOrders } from '@/composables/usePurchaseOrders';
import { usePurchaseOrderModals } from '@/composables/usePurchaseOrderModals';
import { usePurchaseOrderCreateFlow } from '@/composables/usePurchaseOrderCreateFlow';
import { usePurchaseOrderDetailActions } from '@/composables/usePurchaseOrderDetailActions';
import { usePurchaseOrderListPresentation } from '@/composables/usePurchaseOrderListPresentation';
import { usePurchaseOrderDetailPresentation } from '@/composables/usePurchaseOrderDetailPresentation';
import { usePurchaseOrderSuggestionPresentation } from '@/composables/usePurchaseOrderSuggestionPresentation';
import { useToast } from '@/composables/useToast';
import { useFormDraft } from '@/composables/useFormDraft';
import { useAppRefreshBus } from '@/composables/useAppRefreshBus';
import { CURRENCY_OPTIONS, getCurrencyLabel } from '@/constants/currency';
import { validateOrderQuantity } from '@/utils/purchase-order-constraints';
import {
  getPurchaseOrderOutstandingQty,
  getPurchaseOrderReceivedQty,
} from '@/utils/purchase-order-progress';
import { resolvePurchaseOrderMediaUrl } from '@/utils/purchase-order-request';
import { formatCurrency as formatMoney, formatAmount, formatDate } from '@/utils/formatters';
import { createReceiptMetaBuilder } from '@/views/purchase-orders/progress';
import { createPurchaseOrderSteps } from '@/views/purchase-orders/stepper';
import {
  buildSuggestionMeta,
  buildSuggestionVariantLabel,
  getSuggestionOrderIds,
  isReceiptDraftInvalid,
  isShortageDraftInvalid,
  normalizeReceiptQty,
} from '@/views/purchase-orders/drafts';
// 低频重型抽屉与弹窗按需异步代码分割，大幅压缩 PurchaseOrders 主视图首屏 chunk
const PurchaseOrderCostModal = defineAsyncComponent(
  () => import('@/components/purchase-order/PurchaseOrderCostModal.vue')
);
const PurchaseOrderCreateDrawer = defineAsyncComponent(
  () => import('@/components/purchase-order/PurchaseOrderCreateDrawer.vue')
);
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
const PurchaseOrderDetailDrawer = defineAsyncComponent(
  () => import('@/components/purchase-order/PurchaseOrderDetailDrawer.vue')
);
import PurchaseOrderOverviewBanner from '@/components/purchase-order/PurchaseOrderOverviewBanner.vue';
const PurchaseOrderReceiptModal = defineAsyncComponent(
  () => import('@/components/purchase-order/PurchaseOrderReceiptModal.vue')
);
const PurchaseOrderReceiptReversalModal = defineAsyncComponent(
  () => import('@/components/purchase-order/PurchaseOrderReceiptReversalModal.vue')
);
const PurchaseOrderShortageModal = defineAsyncComponent(
  () => import('@/components/purchase-order/PurchaseOrderShortageModal.vue')
);
import PurchaseOrderListTable from '@/components/purchase-order/PurchaseOrderListTable.vue';
import OrderPreorderTriagePanel from '@/components/order/OrderPreorderTriagePanel.vue';
const PurchaseOrderSuggestionsDrawer = defineAsyncComponent(
  () => import('@/components/purchase-order/PurchaseOrderSuggestionsDrawer.vue')
);
const PurchaseOrderSupportOverlays = defineAsyncComponent(
  () => import('@/components/purchase-order/PurchaseOrderSupportOverlays.vue')
);
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import Pagination from '@/components/ui/Pagination.vue';
import PermissionDeniedState from '@/components/ui/PermissionDeniedState.vue';
import ManagementListShell from '@/design-system/patterns/ManagementListShell.vue';
import { ErrorCode } from '@/utils/error-codes';
import { usePurchaseOrderPageLifecycle } from '@/views/purchase-orders/usePurchaseOrderPageLifecycle';
import { createDetailHelpers } from '@/views/purchase-orders/detailHelpers';

const getFileUrl = (id) => resolvePurchaseOrderMediaUrl(id);

const { t } = useI18n();
const {
  list,
  total,
  loading,
  error,
  errorCode,
  detail,
  detailLoading: _detailLoading,
  detailError,
  suggestions,
  suggestionsLoading,
  stats,
  filters,
  statusConfig,
  loadList,
  loadDetail,
  clearDetail,
  loadPurchaseOrderOverview,
  refreshPurchaseOrderViews,
  createPO,
  createFromOrders,
  updatePO,
  updateStatus,
  loadSuggestions,
  addItems,
  removeItem,
  updateItem,
  recordReceipts,
  reverseReceipt,
  closeShortages,
  allocateCosts,
  resetCreateIdempotency,
  resetCreateFromOrdersIdempotency,
} = usePurchaseOrders();

const route = useRoute();
const { addToast } = useToast();
const { subscribeModule, getTopicVersion } = useAppRefreshBus();

const {
  showDetail,
  showCreateModal,
  showSuggestions,
  showOrderPicker,
  showProductPicker,
  pickerTarget,
  viewProductId,
  detailFocusedVariantId: getDetailFocusedVariantId,
  openOrderPicker,
  openProductPicker,
} = usePurchaseOrderModals();

const handleViewProductDetail = (id) => {
  viewProductId.value = id;
};

const createForm = reactive({
  remark: '',
  currency: 'CNY',
  estimated_shipping_cost: 0,
  estimated_tariff_cost: 0,
  allocation_method: 'by_quantity',
});

const poItems = reactive([]);
const selectedSuggestions = ref([]);
const detailRequestId = ref('');
const showDiscardDraftConfirm = ref(false);
const showPreorderTriageQueue = ref(false);

const poDraftDataSource = computed(() => ({ createForm, items: poItems }));

const {
  hasDraft: hasPoDraft,
  restoreDraft: restorePoDraft,
  clearDraft: clearPoDraft,
  getDraftAgeText: getPoDraftAgeText,
} = useFormDraft({
  key: 'purchase-order-create',
  data: poDraftDataSource,
  debounce: 2000,
  exclude: [
    'image', 'images', 'file', 'files', 'uploadedFiles',
    'customer', 'customerId', 'customerName', 'customerPhone',
    'customerEmail', 'customerAddress', 'phone', 'email', 'address',
  ],
  isMeaningful: (snapshot) => {
    const f = snapshot?.createForm || {};
    const items = Array.isArray(snapshot?.items) ? snapshot.items : [];
    return (
      items.length > 0 ||
      Boolean(String(f.remark || '').trim()) ||
      (Boolean(f.currency) && f.currency !== 'CNY') ||
      (Boolean(f.allocation_method) && f.allocation_method !== 'by_quantity') ||
      Number(f.estimated_shipping_cost || 0) > 0 ||
      Number(f.estimated_tariff_cost || 0) > 0
    );
  },
  onRestore: (snapshot) => {
    if (snapshot?.createForm && typeof snapshot.createForm === 'object') {
      for (const key of Object.keys(createForm)) {
        if (Object.prototype.hasOwnProperty.call(snapshot.createForm, key)) {
          createForm[key] = snapshot.createForm[key];
        }
      }
    }
    if (Array.isArray(snapshot?.items)) {
      poItems.splice(0, poItems.length, ...snapshot.items);
    }
  },
});

const { statCards, columns, consoleSignals, buildReceiptProgressSummary, getListStatusVariant } =
  usePurchaseOrderListPresentation({ stats, t });

// 兼容后端暂未透传 search 参数时，同时在当前页结果按单号与备注过滤
const displayedList = computed(() => {
  const q = String(filters.search || '').trim().toLowerCase();
  if (!q) return list.value || [];
  return (list.value || []).filter(
    (po) =>
      String(po.po_no || '').toLowerCase().includes(q) ||
      String(po.remark || '').toLowerCase().includes(q)
  );
});

const handleSearchQueryUpdate = (nextQuery) => {
  filters.search = nextQuery;
};

const handleListSearch = async (nextQuery) => {
  filters.search = typeof nextQuery === 'string' ? nextQuery : filters.search;
  filters.page = 1;
  await loadList();
};

const stepsList = createPurchaseOrderSteps(t);

// 下一可用状态：空草稿（0 明细）禁止推进到 ordered
const nextStatuses = computed(() => {
  if (!detail.value) return [];
  if (detail.value.status === 'draft') {
    return (detail.value.items?.length || 0) > 0 ? ['ordered', 'cancelled'] : ['cancelled'];
  }
  if (detail.value.status === 'shipping') {
    return getPurchaseOrderOutstandingQty(detail.value) <= 0 ? ['arrived'] : [];
  }
  if (detail.value.status === 'ordered') {
    return getPurchaseOrderReceivedQty(detail.value) > 0 ? ['shipping'] : ['shipping', 'cancelled'];
  }
  return detail.value.status === 'arrived' ? ['completed'] : [];
});

const allocationMethodOptions = computed(() => [
  { value: 'by_quantity', label: t('purchaseOrder.form.byQuantity') },
  { value: 'by_value', label: t('purchaseOrder.form.byValue') },
]);

const currencyOptions = computed(() =>
  CURRENCY_OPTIONS.map((currency) => ({
    value: currency.code,
    label: `${currency.code} · ${getCurrencyLabel(currency.code)}`,
  }))
);

const formatInteger = (value) => formatAmount(value || 0);
const formatPurchaseCurrency = (value, currency = 'CNY') =>
  value === undefined || value === null || value === '' ? '-' : formatMoney(value, currency || 'CNY');

const buildReceiptMeta = createReceiptMetaBuilder({ t, formatDate });
const {
  detailSummaryCards,
  receiptTimeline,
  receiptCandidates,
  receiptReceivableCount,
  canRecordReceipts,
  shortageCandidates,
  canCloseShortages,
  getProgressStatusLabel,
  getProgressStatusVariant,
} = usePurchaseOrderDetailPresentation({
  detail,
  t,
  formatInteger,
  formatPurchaseCurrency,
  buildReceiptProgressSummary,
  buildReceiptMeta,
});

const { suggestionSummaryCards } = usePurchaseOrderSuggestionPresentation({
  suggestions,
  selectedSuggestions,
  t,
  formatInteger,
});

const {
  showCostModal,
  costSubmitting,
  costDraft,
  showReceiptModal,
  receiptSubmitting,
  receiptDrafts,
  receiptBatchCount,
  showShortageClosureModal,
  shortageSubmitting,
  shortageDrafts,
  shortageBatchCount,
  showReceiptReversalModal,
  receiptReversalSubmitting,
  receiptReversalReason,
  activeReceiptForReversal,
  statusUpdating,
  showStatusConfirm,
  pendingTargetStatus,
  statusConfirmTitle,
  statusConfirmMessage,
  updatingItemIds,
  showRemoveItemConfirm,
  removingItem,
  removeItemConfirmMessage,
  canAllocateCurrentPurchaseOrder,
  isAllocationBlockedByZeroReceipt,
  handleStatusUpdate,
  confirmStatusUpdate,
  handleDetailUpdateItem,
  handleDetailRemoveItem,
  handleRequestRemoveDetailItems,
  confirmDetailRemoveItem,
  resetCostModalState,
  openCostModal,
  closeCostModal,
  saveCostSettings,
  resetReceiptModalState,
  openReceiptModal,
  closeReceiptModal,
  resetShortageModalState,
  openShortageModal,
  closeShortageModal,
  submitReceipts,
  submitShortageClosures,
  canReverseReceipt,
  resetReceiptReversalState,
  openReceiptReversalModal,
  closeReceiptReversalModal,
  submitReceiptReversal,
} = usePurchaseOrderDetailActions({
  detail,
  t,
  addToast,
  updatePO,
  updateStatus,
  updateItem,
  removeItem,
  allocateCosts,
  recordReceipts,
  reverseReceipt,
  closeShortages,
  refreshPurchaseOrderViews,
  receiptCandidates,
  shortageCandidates,
  canRecordReceipts,
  canCloseShortages,
});

const receiptDraftSelectedCount = computed(
  () => receiptDrafts.value.filter((entry) => normalizeReceiptQty(entry.received_qty) > 0).length
);
const receiptDraftSelectedQty = computed(() =>
  receiptDrafts.value.reduce((sum, entry) => sum + normalizeReceiptQty(entry.received_qty), 0)
);
const receiptSubmitDisabled = computed(
  () =>
    receiptDraftSelectedCount.value === 0 ||
    receiptDrafts.value.some((entry) => isReceiptDraftInvalid(entry))
);

const shortageDraftSelectedCount = computed(
  () => shortageDrafts.value.filter((entry) => normalizeReceiptQty(entry.close_qty) > 0).length
);
const shortageDraftSelectedQty = computed(() =>
  shortageDrafts.value.reduce((sum, entry) => sum + normalizeReceiptQty(entry.close_qty), 0)
);
const shortageSubmitDisabled = computed(
  () =>
    shortageDraftSelectedCount.value === 0 ||
    shortageDrafts.value.some((entry) => isShortageDraftInvalid(entry))
);

// 切换不同 PO 时先清空旧详情与全部子弹窗，彻底杜绝串单闪现
const openDetail = async (id) => {
  const targetId = String(id || '').trim();
  if (!targetId) return;

  if (detail.value?.id && String(detail.value.id) !== targetId) {
    clearDetail?.();
    resetCostModalState();
    resetReceiptModalState();
    resetShortageModalState();
    resetReceiptReversalState();
    showOrderPicker.value = false;
    showProductPicker.value = false;
  }

  detailRequestId.value = targetId;
  showDetail.value = true;
  await loadDetail(targetId, { forceRefresh: true });
};

const totalPages = computed(() =>
  Math.max(1, Math.ceil(Number(total.value || 0) / Math.max(1, Number(filters.limit || 20))))
);

const goToPage = async (page) => {
  const nextPage = Math.max(1, Math.min(totalPages.value, Number(page || 1)));
  if (nextPage === filters.page) return;
  filters.page = nextPage;
  await loadList();
};

const toggleStatusFilter = async (status) => {
  filters.status = filters.status === status ? '' : status;
  filters.page = 1;
  await loadList();
};

const retryDetail = async () => {
  const id = detailRequestId.value || String(route.query.id || '').trim();
  if (!id) return;
  await openDetail(id);
};

const {
  totalCreateQty,
  excludeOrderIds,
  selectedVariantIdsForPicker,
  existingBrands,
  selectedSuggestionOrderIds,
  resetCreateDraftState,
  handleOrdersSelected,
  handleProductsSelected,
  removePoItem,
  creating,
  creatingFromSuggestions,
  pickerSubmitting,
  handleCreate,
  handleCreateFromSuggestions,
} = usePurchaseOrderCreateFlow({
  t,
  addToast,
  createForm,
  poItems,
  pickerTarget,
  detail,
  showCreateModal,
  showSuggestions,
  showOrderPicker,
  showProductPicker,
  selectedSuggestions,
  createPO,
  createFromOrders,
  addItems,
  refreshPurchaseOrderViews,
  validateOrderQuantity,
  clearPoDraft,
  resetCreateIdempotency,
  resetCreateFromOrdersIdempotency,
  onRequestRemoveDetailItems: handleRequestRemoveDetailItems,
});

// 恢复草稿并立即打开建单抽屉
const handleRestorePoDraft = () => {
  restorePoDraft();
  showCreateModal.value = true;
  addToast({ message: t('formDraft.restored', '草稿已恢复'), type: 'success' });
};

// 丢弃草稿同步清空内存表单、明细与本地存储
const handleDiscardPoDraft = () => {
  resetCreateDraftState();
  showDiscardDraftConfirm.value = false;
};

const detailHelpers = createDetailHelpers({
  formatInteger,
  formatPurchaseCurrency,
  formatDate,
  getProgressStatusLabel,
  getProgressStatusVariant,
  buildReceiptProgressSummary,
  buildReceiptMeta,
  canReverseReceipt,
});

usePurchaseOrderPageLifecycle({
  subscribeModule,
  getTopicVersion,
  loadPurchaseOrderOverview,
  loadDetail,
  loadSuggestions,
  openDetail,
  showDetail,
  showCreateModal,
  showSuggestions,
  showOrderPicker,
  showProductPicker,
  viewProductId,
  selectedVariantIdsForPicker,
  selectedSuggestions,
  detail,
  getDetailFocusedVariantId,
  resetCostModalState,
  resetReceiptModalState,
  resetShortageModalState,
  resetReceiptReversalState,
  resetCreateIdempotency,
  resetCreateFromOrdersIdempotency,
});
const mountedOverlays = reactive({
  detail: false,
  create: false,
  shortage: false,
  receipt: false,
  cost: false,
  reversal: false,
  support: false,
  suggestions: false,
});

watch(
  [
    showDetail,
    showCreateModal,
    showShortageClosureModal,
    showReceiptModal,
    showCostModal,
    showReceiptReversalModal,
    () => Boolean(viewProductId.value) || showOrderPicker.value || showProductPicker.value,
    showSuggestions,
  ],
  ([detailOpen, createOpen, shortageOpen, receiptOpen, costOpen, reversalOpen, supportOpen, suggestionsOpen]) => {
    if (detailOpen) mountedOverlays.detail = true;
    if (createOpen) mountedOverlays.create = true;
    if (shortageOpen) mountedOverlays.shortage = true;
    if (receiptOpen) mountedOverlays.receipt = true;
    if (costOpen) mountedOverlays.cost = true;
    if (reversalOpen) mountedOverlays.reversal = true;
    if (supportOpen) mountedOverlays.support = true;
    if (suggestionsOpen) mountedOverlays.suggestions = true;
  },
  { immediate: true }
);
</script>
