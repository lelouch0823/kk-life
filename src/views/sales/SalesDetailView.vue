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
          class="flex flex-col gap-3 rounded-xl border border-(--border-color) bg-(--bg-card) p-3.5 sm:flex-row sm:items-center sm:justify-between sm:p-4"
          style="box-shadow: var(--shadow-card)"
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
                class="sales-spring-press !min-h-11 !rounded-full px-2.5 text-xs text-(--text-secondary) hover:text-(--text-main)"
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
              variant="primary"
              size="sm"
              class="sales-spring-press !min-h-11 flex-1 !rounded-lg px-3.5 sm:flex-none"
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
              class="sales-spring-press !min-h-11 !rounded-lg px-3"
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
              class="sales-spring-press !min-h-11 !rounded-lg px-3 text-(--color-danger-text) hover:!bg-(--color-danger-bg)"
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

    <!-- 多款再建一单时，若预订袋已有商品则二次确认防止静默覆写 -->
    <ConfirmDialog
      v-model="duplicateBagConfirmOpen"
      theme-class="sales-editorial-theme"
      type="warning"
      :title="t('sales.orders.duplicateBagConflictTitle', '预订袋中已有商品')"
      :message="duplicateBagConflictMessage"
      :confirm-text="t('sales.orders.replaceBagConfirm', '替换并前往建单')"
      @confirm="handleConfirmReplaceBag"
    />
  </div>
</template>

<script setup>
import { ref, computed, inject, watch, onBeforeUnmount } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useOrders } from '@/composables/useOrders';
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

const MAX_BAG_DUPLICATE_ITEMS = 50;

const route = useRoute();
const router = useRouter();
const { t } = useI18n();
const { addToast } = useToast();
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
const duplicateBagConfirmOpen = ref(false);
const pendingDuplicateLines = ref([]);
let pendingDuplicateSource = null;
let detailRequestId = 0;
let copyResetTimer = null;

const salesContext = inject('salesContext', {});
const {
  loadOrders = async () => {},
  loadDetail: contextLoadDetail = null,
  addComment: contextAddComment = null,
  setPrefillData = () => {},
  salesOrderMode = ref('legacy'),
} = salesContext;
const salesOrderEntry = computed(() => salesOrderMode.value || 'legacy');

const resolvedHeaderTitle = computed(() => {
  if (!order.value) return '';
  const lineCount = Array.isArray(order.value.lines) ? order.value.lines.length : 0;
  if (lineCount > 1) {
    return t('order.detail.multilineSummary', { count: lineCount });
  }
  return resolveOrderProductName(order.value) || t('order.detail.title');
});

const canVoidOrder = computed(
  () =>
    String(order.value?.status || '')
      .trim()
      .toLowerCase() === 'pending'
);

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
  try {
    let data = null;
    let errMsg = '';
    if (typeof contextLoadDetail === 'function') {
      const res = await contextLoadDetail(orderId.value);
      if (res?.aborted) return false;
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
    if (requestId === detailRequestId) {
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

const applyDuplicateLinesToBag = (boundLines, sourceOrder) => {
  clearBag();
  let addedCount = 0;
  let skippedCount = 0;

  for (const line of boundLines) {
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
      },
      'replace'
    );
    if (res.ok) {
      addedCount += 1;
    } else {
      skippedCount += 1;
    }
  }

  if (skippedCount > 0) {
    addToast({
      message: t('sales.orders.duplicatedTruncatedToast', {
        added: addedCount,
        skipped: skippedCount,
        max: MAX_BAG_DUPLICATE_ITEMS,
      }),
      type: 'warning',
    });
  } else {
    addToast({
      message: t('sales.orders.duplicatedToBagToast', { count: addedCount }),
      type: 'success',
    });
  }
  navigateSalesWithMotion(router, { name: 'SalesCreate', query: { source: 'bag' } }, 'forward');
};

const handleConfirmReplaceBag = () => {
  const lines = pendingDuplicateLines.value;
  const sourceOrder = pendingDuplicateSource;
  duplicateBagConfirmOpen.value = false;
  pendingDuplicateLines.value = [];
  pendingDuplicateSource = null;
  if (lines.length > 0 && sourceOrder) {
    applyDuplicateLinesToBag(lines, sourceOrder);
  }
};

const handleDuplicate = (sourceOrder) => {
  if (!sourceOrder) return;
  const boundLines = Array.isArray(sourceOrder?.lines)
    ? sourceOrder.lines.filter((line) => line?.productId && line?.variantId)
    : [];

  if (boundLines.length > 1) {
    if (bagItemCount.value > 0) {
      pendingDuplicateLines.value = boundLines;
      pendingDuplicateSource = sourceOrder;
      duplicateBagConfirmOpen.value = true;
      return;
    }
    applyDuplicateLinesToBag(boundLines, sourceOrder);
    return;
  }

  if (boundLines.length === 1) {
    const [singleLine] = boundLines;
    const qty = Math.max(
      1,
      Math.trunc(Number(singleLine.orderedQuantity || resolveOrderQuantity(sourceOrder) || 1))
    );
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

  const prefillFiles = (sourceOrder.files || []).map((f) => ({
    id: f.id,
    name: f.name,
    url: f.url,
    mimeType: f.mimeType,
    size: f.size,
    isLocal: false,
  }));

  const prefill = {
    name: resolveOrderProductName(sourceOrder),
    brand: resolveOrderSnapshotField(sourceOrder, 'brand'),
    series: resolveOrderSnapshotField(sourceOrder, 'series'),
    size: resolveOrderSnapshotField(sourceOrder, 'size'),
    color: resolveOrderSnapshotField(sourceOrder, 'color'),
    material: resolveOrderSnapshotField(sourceOrder, 'material'),
    quantity: resolveOrderQuantity(sourceOrder),
    remark: resolveOrderSnapshotField(sourceOrder, 'remark'),
    deadline: '',
    files: prefillFiles,
  };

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
    duplicateBagConfirmOpen.value = false;
    pendingDuplicateLines.value = [];
    pendingDuplicateSource = null;
    order.value = null;
    void fetchOrder({ silent: false });
  },
  { immediate: true }
);

onBeforeUnmount(() => {
  if (copyResetTimer) clearTimeout(copyResetTimer);
});
</script>
