<template>
  <div class="space-y-4" :data-sales-order-mode="salesOrderEntry">
    <Transition name="sales-panel-fade" mode="out-in">
      <!-- 结构化 Editorial 骨架屏 -->
      <div v-if="loading" key="loading" class="space-y-4" aria-busy="true">
        <div
          class="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-(--border-color) bg-(--bg-card) p-3.5 sm:p-4"
        >
          <div class="space-y-2">
            <div class="sales-skeleton-shimmer h-3.5 w-28 rounded" />
            <div class="sales-skeleton-shimmer h-5 w-44 rounded" />
          </div>
          <div class="flex items-center gap-2">
            <div class="sales-skeleton-shimmer h-11 w-24 rounded-lg" />
            <div class="sales-skeleton-shimmer h-11 w-24 rounded-lg" />
          </div>
        </div>

        <div class="grid grid-cols-1 items-start gap-4 lg:grid-cols-12">
          <div class="space-y-4 lg:col-span-8">
            <div class="rounded-2xl border border-(--border-color) bg-(--bg-card) p-4">
              <div class="grid grid-cols-2 gap-3 sm:grid-cols-3">
                <div class="sales-skeleton-shimmer aspect-square rounded-xl" />
                <div class="sales-skeleton-shimmer aspect-square rounded-xl" />
                <div class="sales-skeleton-shimmer hidden aspect-square rounded-xl sm:block" />
              </div>
            </div>
            <div class="space-y-3 rounded-2xl border border-(--border-color) bg-(--bg-card) p-4">
              <div class="sales-skeleton-shimmer h-4 w-32 rounded" />
              <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div class="sales-skeleton-shimmer h-5 w-full rounded" />
                <div class="sales-skeleton-shimmer h-5 w-full rounded" />
                <div class="sales-skeleton-shimmer h-5 w-3/4 rounded" />
                <div class="sales-skeleton-shimmer h-5 w-2/3 rounded" />
              </div>
            </div>
          </div>

          <div class="space-y-4 lg:col-span-4">
            <div class="space-y-4 rounded-2xl border border-(--border-color) bg-(--bg-card) p-4">
              <div class="flex items-center justify-between gap-2">
                <div class="space-y-2">
                  <div class="sales-skeleton-shimmer h-3.5 w-24 rounded" />
                  <div class="sales-skeleton-shimmer h-5 w-36 rounded" />
                </div>
                <div class="sales-skeleton-shimmer h-6 w-16 rounded-full" />
              </div>
              <div class="sales-skeleton-shimmer h-10 w-full rounded-lg" />
            </div>
            <div class="space-y-3 rounded-2xl border border-(--border-color) bg-(--bg-card) p-4">
              <div class="sales-skeleton-shimmer h-4 w-24 rounded" />
              <div class="sales-skeleton-shimmer h-16 w-full rounded-lg" />
              <div class="sales-skeleton-shimmer h-16 w-full rounded-lg" />
            </div>
          </div>
        </div>
      </div>

      <!-- 订单详情正文 + 顶部 Editorial 快捷操作条 -->
      <div v-else-if="order" :key="`order-${order.id}`" class="space-y-4">
        <section
          class="flex flex-col gap-3 rounded-xl border border-(--border-color) bg-(--bg-card) p-3.5 shadow-card sm:flex-row sm:items-center sm:justify-between sm:p-4"
          data-testid="sales-detail-actions"
        >
          <div class="min-w-0 flex-1">
            <div class="flex flex-wrap items-center gap-2">
              <span class="sales-editorial-mono truncate text-xs font-medium text-(--text-secondary)">
                {{ order.orderNo || `#${order.id}` }}
              </span>
              <AppButton
                v-if="order.orderNo"
                variant="ghost"
                size="sm"
                shape="pill"
                class="sales-spring-press min-h-11 px-2.5 text-xs text-(--text-secondary) hover:text-(--text-main)"
                data-testid="sales-detail-copy-order-no"
                @click="handleCopyOrderNo"
              >
                <template #icon-left>
                  <AppIcon
                    :name="copiedOrderNo ? 'check' : 'clipboard'"
                    class="size-4"
                    :class="copiedOrderNo ? 'sales-chip-check text-(--color-success-text)' : ''"
                  />
                </template>
                {{
                  copiedOrderNo
                    ? t('sales.upstreamCodes.copied', '已复制')
                    : t('sales.orders.copyOrderNo', '复制单号')
                }}
              </AppButton>
            </div>
            <p class="sales-editorial-serif mt-0.5 truncate text-base font-medium text-(--text-main)">
              {{ resolvedHeaderTitle }}
            </p>
          </div>

          <div class="flex flex-wrap items-center gap-2">
            <AppButton
              v-if="canEditOrder"
              variant="surface"
              size="sm"
              class="sales-spring-press min-h-11 flex-1 border-(--sales-gold-border) bg-(--sales-gold-soft)/70 px-3.5 text-(--sales-gold-deep) sm:flex-none"
              data-testid="sales-detail-edit"
              @click="showSalesEditModal = true"
            >
              <template #icon-left>
                <AppIcon name="pencil" class="size-4" />
              </template>
              {{ editActionLabel }}
            </AppButton>

            <AppButton
              variant="primary"
              size="sm"
              class="sales-spring-press min-h-11 flex-1 px-3.5 sm:flex-none"
              data-testid="sales-detail-reorder"
              @click="handleDuplicate(order)"
            >
              <template #icon-left>
                <AppIcon name="arrow-path" class="size-4" />
              </template>
              {{ t('sales.orders.reorderBtn', '再建一单') }}
            </AppButton>

            <AppButton
              variant="surface"
              size="sm"
              class="sales-spring-press min-h-11 px-3"
              data-testid="sales-detail-export-pdf"
              @click="handleExportPdf"
            >
              <template #icon-left>
                <AppIcon name="arrow-down-tray" class="size-4" />
              </template>
              {{ t('sales.orders.exportPdf', '导出 PDF') }}
            </AppButton>

            <AppButton
              v-if="canVoidOrder"
              variant="ghost"
              size="sm"
              class="sales-spring-press min-h-11 px-3 text-(--color-danger-text) hover:bg-(--color-danger-bg)"
              data-testid="sales-detail-void"
              @click="handleVoidOrder"
            >
              <template #icon-left>
                <AppIcon name="trash" class="size-4" />
              </template>
              {{ t('sales.orders.voidOrder', '作废订单') }}
            </AppButton>
          </div>
        </section>

        <OrderDetail
          ref="orderDetailRef"
          :order="order"
          mode="sales"
          :comment-error="commentError"
          :pending-comment="pendingComment"
          :comment-clear-key="commentClearKey"
          :commenting="commenting"
          @back="handleBack"
          @comment="handleComment"
          @refresh="handleRefresh"
          @duplicate="handleDuplicate"
        />
      </div>

      <!-- 错误态 -->
      <div v-else-if="detailError" key="error" class="py-8">
        <AsyncStatePanel state="error" :description="detailError" @retry="() => fetchOrder()" />
      </div>

      <!-- 订单不存在 -->
      <div v-else key="empty" class="flex min-h-[60dvh] items-center justify-center px-4">
        <EmptyState
          icon="search"
          :title="t('common.orderNotFound')"
          :description="t('common.orderNotFoundDesc')"
        >
          <template #action>
            <AppButton
              variant="primary"
              size="md"
              class="sales-spring-press !min-h-11 !rounded-lg px-5"
              @click="handleBack"
            >
              {{ t('order.detail.backToList') }}
            </AppButton>
          </template>
        </EmptyState>
      </div>
    </Transition>

    <!-- 销售端预订单修改 / 驳回重提弹窗 -->
    <OrderEditModal
      v-if="showSalesEditModal && order"
      :order="order"
      mode="sales"
      variant-select-policy="allow_out_of_stock"
      :submitting="updatingOrder"
      @close="showSalesEditModal = false"
      @submit="handleSalesOrderUpdate"
    />

    <!-- 多款再建一单时，若预订袋已有商品则支持「替换原袋」或「保留现有商品合并追加」 -->
    <ConfirmDialog
      v-model="duplicateBagConfirmOpen"
      theme-class="sales-editorial-theme"
      type="warning"
      :title="t('sales.orders.duplicateBagConflictTitle', '预订袋中已有商品')"
      :message="duplicateBagConflictMessage"
      :confirm-text="t('sales.orders.replaceBagConfirm', '替换并前往建单')"
      @confirm="handleConfirmReplaceBag"
    >
      <span>{{ duplicateBagConflictMessage }}</span>
      <span class="mt-2 block">
        <AppButton
          variant="link"
          size="sm"
          data-testid="dup-append-bag"
          class="min-h-9 text-xs font-semibold text-(--sales-gold-deep)"
          @click="handleConfirmAppendBag"
        >
          {{ t('sales.orders.appendBagAction', '保留现有商品并合并追加') }} ›
        </AppButton>
      </span>
    </ConfirmDialog>
  </div>
</template>

<script setup>
import { ref, computed, inject, watch, onBeforeUnmount, defineAsyncComponent } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useOrders } from '@/composables/useOrders';
import { useSalesOrderApi } from '@/composables/sales/useSalesOrderApi';
import { useI18n } from '@/composables/useI18n';
import { useToast } from '@/composables/useToast';
import { useSalesPreorderBag } from '@/composables/sales/useSalesPreorderBag';
import { navigateSalesWithMotion } from '@/composables/sales/useSalesTransition';
import { copyTextToClipboard } from '@/utils/clipboard';
import {
  resolveOrderProductName,
  resolveOrderQuantity,
  resolveOrderSnapshotField,
} from '@/utils/order-display';
import OrderDetail from '@/components/order/OrderDetail.vue';
import EmptyState from '@/components/ui/EmptyState.vue';
import AsyncStatePanel from '@/components/common/AsyncStatePanel.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import { extractErrorMessage } from '@/utils/api-helpers';

const OrderEditModal = defineAsyncComponent(() => import('@/components/OrderEditModal.vue'));

const MAX_BAG_DUPLICATE_ITEMS = 50;
const SALES_EDITABLE_ORDER_STATUSES = new Set(['pending', 'rejected', 'void']);

const route = useRoute();
const router = useRouter();
const { t } = useI18n();
const { addToast } = useToast();
const salesApi = useSalesOrderApi();
const { itemCount: bagItemCount, addItem: addBagItem, clearBag } = useSalesPreorderBag();

const orderId = computed(() => route.params.id);

// 独立挂载测试兼容降级（正式运行时优先走 salesContext.loadDetail / addComment）
const { getSalesOrder: fallbackGetSalesOrder, addSalesComment: fallbackAddSalesComment } =
  useOrders();

const orderDetailRef = ref(null);
const order = ref(null);
const loading = ref(true);
const detailError = ref('');
const commentError = ref('');
const pendingComment = ref('');
const commentClearKey = ref(0);
const commenting = ref(false);
const copiedOrderNo = ref(false);
const showSalesEditModal = ref(false);
const updatingOrder = ref(false);
const duplicateBagConfirmOpen = ref(false);
const pendingDuplicateLines = ref([]);
const pendingSkippedUnboundCount = ref(0);
let pendingDuplicateSource = null;
let detailRequestId = 0;
let copyResetTimer = null;

const salesContext = inject('salesContext', {});
const {
  loadOrders = async () => {},
  loadDetail: contextLoadDetail = null,
  updateOrder: contextUpdateOrder = null,
  addComment: contextAddComment = null,
  setPrefillData = () => {},
  salesOrderMode = ref('legacy'),
} = salesContext;
const salesOrderEntry = computed(() => salesOrderMode.value || 'legacy');

const normalizedStatus = computed(() =>
  String(order.value?.status || '')
    .trim()
    .toLowerCase()
);

const resolvedHeaderTitle = computed(() => {
  if (!order.value) return '';
  const lineCount = Array.isArray(order.value.lines) ? order.value.lines.length : 0;
  if (lineCount > 1) {
    return t('order.detail.multilineSummary', { count: lineCount });
  }
  return resolveOrderProductName(order.value) || t('order.detail.title');
});

const canEditOrder = computed(() => SALES_EDITABLE_ORDER_STATUSES.has(normalizedStatus.value));

const editActionLabel = computed(() =>
  normalizedStatus.value === 'rejected' || normalizedStatus.value === 'void'
    ? t('sales.orders.reopenAndEdit', '修正并重提')
    : t('sales.orders.editOrder', '修改预订单')
);

const canVoidOrder = computed(() => normalizedStatus.value === 'pending');

const duplicateBagConflictMessage = computed(() => {
  const translated = t('sales.orders.duplicateBagConflictDesc', {
    existing: bagItemCount.value,
    incoming: pendingDuplicateLines.value.length,
  });
  return typeof translated === 'string'
    ? translated
    : `预订袋内已有 ${bagItemCount.value} 款商品，是否替换为该订单的 ${pendingDuplicateLines.value.length} 款商品？`;
});

const fetchOrder = async ({ silent = false } = {}) => {
  const requestId = ++detailRequestId;
  if (!orderId.value) {
    order.value = null;
    detailError.value = '';
    loading.value = false;
    return false;
  }

  const shouldShowLoading = !silent || !order.value;
  if (shouldShowLoading) {
    loading.value = true;
  }
  detailError.value = '';
  let wasAborted = false;
  try {
    let data = null;
    let errMsg = '';
    if (typeof contextLoadDetail === 'function') {
      const res = await contextLoadDetail(orderId.value);
      if (res?.aborted) {
        wasAborted = true;
        return false;
      }
      data = res?.ok ? res.data : null;
      errMsg = res?.error || '';
    } else {
      data = await fallbackGetSalesOrder(orderId.value);
    }

    if (requestId !== detailRequestId) return false;
    if (data) {
      order.value = data;
      return true;
    }
    if (!silent) {
      order.value = null;
      detailError.value = errMsg || t('common.loadFailed');
    }
    return false;
  } catch (e) {
    if (requestId !== detailRequestId) return false;
    if (!silent) {
      order.value = null;
      detailError.value = extractErrorMessage(e, t('common.loadFailed'));
    }
    return false;
  } finally {
    if (requestId === detailRequestId && !wasAborted) {
      loading.value = false;
    }
  }
};

const handleBack = () => {
  navigateSalesWithMotion(router, '/sales/orders', 'backward');
};

const handleCopyOrderNo = async () => {
  const code = String(order.value?.orderNo || '').trim();
  if (!code) return;
  const ok = await copyTextToClipboard(code);
  if (ok) {
    copiedOrderNo.value = true;
    if (copyResetTimer) clearTimeout(copyResetTimer);
    copyResetTimer = setTimeout(() => {
      copiedOrderNo.value = false;
    }, 2000);
    addToast({
      message: t('sales.orders.orderNoCopied', { orderNo: code }),
      type: 'success',
    });
  } else {
    addToast({
      message: t('sales.upstreamCodes.copyFailed', '复制失败，请重试'),
      type: 'warning',
    });
  }
};

const handleExportPdf = () => {
  orderDetailRef.value?.handleSavePdf?.();
};

const handleVoidOrder = () => {
  orderDetailRef.value?.handleVoid?.();
};

// 销售端修改预订单 / 驳回或作废单修正重提（严格白名单字段兼容 UpdateSalesOrderSchema.strict()）
const handleSalesOrderUpdate = async (payload) => {
  if (!order.value?.id || updatingOrder.value) return;
  const reason = String(payload?.reason || '').trim();
  if (!reason) return;

  const wasReopening =
    normalizedStatus.value === 'rejected' || normalizedStatus.value === 'void';

  const requestBody = {
    reason,
    updates: payload?.updates && typeof payload.updates === 'object' ? payload.updates : {},
  };
  if (Array.isArray(payload?.fileIds)) {
    requestBody.fileIds = payload.fileIds;
  }
  if (payload?.productId !== undefined) {
    requestBody.productId = payload.productId;
  }
  if (payload?.variantId !== undefined) {
    requestBody.variantId = payload.variantId;
  }

  updatingOrder.value = true;
  try {
    const res =
      typeof contextUpdateOrder === 'function'
        ? await contextUpdateOrder(order.value.id, requestBody)
        : await salesApi.update(String(order.value.id), requestBody);

    if (res?.ok) {
      showSalesEditModal.value = false;
      addToast({
        message: wasReopening
          ? t('sales.orders.orderReopenedToast', '已修正并重新提交审核')
          : t('sales.orders.orderUpdatedToast', '预订单已更新'),
        type: 'success',
      });
      await handleRefresh();
      return;
    }

    addToast({
      message: res?.error || t('common.operationFailed'),
      type: 'error',
    });
  } catch (err) {
    addToast({
      message: extractErrorMessage(err, t('common.networkError')),
      type: 'error',
    });
  } finally {
    updatingOrder.value = false;
  }
};

const handleComment = async (comment) => {
  if (!order.value || commenting.value) return;
  commenting.value = true;
  pendingComment.value = comment;

  try {
    let success = false;
    let errMsg = '';
    if (typeof contextAddComment === 'function') {
      const res = await contextAddComment(order.value.id, comment);
      success = Boolean(res?.ok);
      errMsg = res?.error || '';
    } else {
      success = Boolean(await fallbackAddSalesComment(order.value.id, comment));
    }

    if (success) {
      commentError.value = '';
      pendingComment.value = '';
      commentClearKey.value += 1;
      await fetchOrder({ silent: true });
    } else {
      commentError.value = errMsg || t('common.loadFailed');
    }
  } finally {
    commenting.value = false;
  }
};

const handleRefresh = async () => {
  await fetchOrder({ silent: true });
  if (loadOrders) loadOrders();
};

const buildPrefillFromOrder = (sourceOrder, singleLine = null) => {
  const prefillFiles = (sourceOrder?.files || []).map((f) => ({
    id: f.id,
    name: f.name,
    url: f.url,
    mimeType: f.mimeType,
    size: f.size,
    isLocal: false,
  }));

  return {
    name: singleLine?.snapshotName || resolveOrderProductName(sourceOrder),
    brand: singleLine?.brand || singleLine?.specs?.brand || resolveOrderSnapshotField(sourceOrder, 'brand'),
    series: singleLine?.specs?.series || resolveOrderSnapshotField(sourceOrder, 'series'),
    size: singleLine?.specs?.size || resolveOrderSnapshotField(sourceOrder, 'size'),
    color: singleLine?.specs?.color || resolveOrderSnapshotField(sourceOrder, 'color'),
    material: singleLine?.specs?.material || resolveOrderSnapshotField(sourceOrder, 'material'),
    quantity: singleLine?.orderedQuantity
      ? Math.max(1, Math.trunc(Number(singleLine.orderedQuantity)))
      : resolveOrderQuantity(sourceOrder),
    remark: singleLine?.specs?.remark || resolveOrderSnapshotField(sourceOrder, 'remark'),
    deadline: '',
    files: prefillFiles,
  };
};

const applyDuplicateLinesToBag = (
  boundLines,
  sourceOrder,
  { bagMode = 'replace', skippedUnboundCount = 0 } = {}
) => {
  if (bagMode === 'replace') {
    clearBag();
  }
  let addedCount = 0;
  let skippedCount = 0;
  const distinctKeys = new Set();

  for (const line of boundLines) {
    const rawVariantStatus = line.variantStatus ? String(line.variantStatus).trim().toLowerCase() : '';
    const knownUnavailable = Boolean(rawVariantStatus && rawVariantStatus !== 'active');

    const res = addBagItem(
      {
        productId: line.productId,
        variantId: line.variantId,
        productName: line.snapshotName || resolveOrderProductName(sourceOrder),
        brand: line.brand || line.specs?.brand || '',
        series: line.specs?.series || '',
        category: line.specs?.category || '',
        sku: line.sku || '',
        specLabel: line.specSummary || '',
        color: line.specs?.color || '',
        size: line.specs?.size || '',
        material: line.specs?.material || '',
        imageUrl: line.snapshotImageUrl || null,
        availableStock: Number(line.currentAvailableStock ?? line.stockSnapshot ?? 0),
        replenishmentQuantity: Number(line.replenishmentQuantity ?? 0),
        preorderQty: Math.max(1, Number(line.orderedQuantity || 1)),
        remark: line.specs?.remark || '',
        unitPrice:
          line.unitPrice !== undefined && line.unitPrice !== null
            ? Number(line.unitPrice)
            : null,
        currency: line.currency || sourceOrder?.currency || 'CNY',
        unavailable: knownUnavailable,
      },
      'increment'
    );
    if (res.ok) {
      if (res.item?.key) {
        distinctKeys.add(res.item.key);
      } else {
        addedCount += 1;
      }
    } else {
      skippedCount += 1;
    }
  }

  const effectiveAdded = distinctKeys.size || addedCount;

  if (skippedCount > 0) {
    addToast({
      message: t('sales.orders.duplicatedTruncatedToast', {
        added: effectiveAdded,
        skipped: skippedCount,
        max: MAX_BAG_DUPLICATE_ITEMS,
      }),
      type: 'warning',
    });
  } else if (skippedUnboundCount > 0) {
    addToast({
      message: t('sales.orders.duplicatedSkippedUnboundToast', {
        added: effectiveAdded,
        skipped: skippedUnboundCount,
      }),
      type: 'warning',
    });
  } else if (bagMode === 'append') {
    addToast({
      message: t('sales.orders.appendedToBagToast', { count: effectiveAdded }),
      type: 'success',
    });
  } else {
    addToast({
      message: t('sales.orders.duplicatedToBagToast', { count: effectiveAdded }),
      type: 'success',
    });
  }
  navigateSalesWithMotion(router, { name: 'SalesCreate', query: { source: 'bag' } }, 'forward');
};

const consumePendingDuplicateState = () => {
  const lines = pendingDuplicateLines.value;
  const sourceOrder = pendingDuplicateSource;
  const skippedUnboundCount = pendingSkippedUnboundCount.value;
  duplicateBagConfirmOpen.value = false;
  pendingDuplicateLines.value = [];
  pendingSkippedUnboundCount.value = 0;
  pendingDuplicateSource = null;
  return { lines, sourceOrder, skippedUnboundCount };
};

const handleConfirmReplaceBag = () => {
  const { lines, sourceOrder, skippedUnboundCount } = consumePendingDuplicateState();
  if (lines.length > 0 && sourceOrder) {
    applyDuplicateLinesToBag(lines, sourceOrder, {
      bagMode: 'replace',
      skippedUnboundCount,
    });
  }
};

const handleConfirmAppendBag = () => {
  const { lines, sourceOrder, skippedUnboundCount } = consumePendingDuplicateState();
  if (lines.length > 0 && sourceOrder) {
    applyDuplicateLinesToBag(lines, sourceOrder, {
      bagMode: 'append',
      skippedUnboundCount,
    });
  }
};

const handleDuplicate = (sourceOrder) => {
  if (!sourceOrder) return;
  const rawLines = Array.isArray(sourceOrder?.lines) ? sourceOrder.lines.filter(Boolean) : [];
  const boundLines = rawLines.filter((line) => line?.productId && line?.variantId);
  const skippedUnboundCount = Math.max(0, rawLines.length - boundLines.length);

  if (boundLines.length > 1) {
    if (bagItemCount.value > 0) {
      pendingDuplicateLines.value = boundLines;
      pendingSkippedUnboundCount.value = skippedUnboundCount;
      pendingDuplicateSource = sourceOrder;
      duplicateBagConfirmOpen.value = true;
      return;
    }
    applyDuplicateLinesToBag(boundLines, sourceOrder, {
      bagMode: 'replace',
      skippedUnboundCount,
    });
    return;
  }

  if (boundLines.length === 1) {
    const [singleLine] = boundLines;
    const qty = Math.max(
      1,
      Math.trunc(Number(singleLine.orderedQuantity || resolveOrderQuantity(sourceOrder) || 1))
    );
    // 预先保存历史快照兜底：若目标商品已 404 下架，建单页仍保留原品名/规格/数量供自由填报
    if (setPrefillData) {
      setPrefillData(buildPrefillFromOrder(sourceOrder, singleLine));
    }
    navigateSalesWithMotion(
      router,
      {
        name: 'SalesCreate',
        query: {
          productId: String(singleLine.productId),
          variantId: String(singleLine.variantId),
          qty: String(qty),
        },
      },
      'forward'
    );
    return;
  }

  const prefill = buildPrefillFromOrder(sourceOrder);

  if (setPrefillData) {
    setPrefillData(prefill);
    navigateSalesWithMotion(router, '/sales/create', 'forward');
  }
};

watch(
  orderId,
  () => {
    commentError.value = '';
    pendingComment.value = '';
    copiedOrderNo.value = false;
    showSalesEditModal.value = false;
    duplicateBagConfirmOpen.value = false;
    pendingDuplicateLines.value = [];
    pendingSkippedUnboundCount.value = 0;
    pendingDuplicateSource = null;
    order.value = null;
    void fetchOrder({ silent: false });
  },
  { immediate: true }
);

onBeforeUnmount(() => {
  detailRequestId += 1;
  if (copyResetTimer) clearTimeout(copyResetTimer);
});
</script>
