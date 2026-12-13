import { computed, reactive, ref, type Ref, type ComputedRef } from 'vue';
import {
  MAX_PURCHASE_ORDER_QUANTITY,
  normalizeReceiptQty,
  validateOrderQuantity,
} from '@/utils/purchase-order-constraints';
import {
  chunkPurchaseOrderWriteItems,
  D1_PO_BATCH_LINKED_LIMIT,
  D1_PO_BATCH_STOCK_LIMIT,
  parseNonNegativeAmount,
  parseStrictPurchaseQuantity,
} from '@/utils/purchase-order-request';
import { useAppRefreshBus } from '@/composables/useAppRefreshBus';

interface DetailItemData {
  id?: string;
  pre_order_id?: string | null;
  product_name?: string;
  quantity?: number;
  unit_cost?: number;
  received_qty?: number;
  moq?: number | null;
  pack_size?: number | null;
  order_step?: number | null;
  [key: string]: unknown;
}

interface DetailData {
  id: string;
  status?: string;
  remark?: string | null;
  currency?: string;
  allocation_method?: string;
  estimated_shipping_cost?: number;
  estimated_tariff_cost?: number;
  actual_shipping_cost?: number | string | null;
  actual_tariff_cost?: number | string | null;
  received_qty?: number;
  updated_at?: number | null;
  updatedAt?: number | null;
  items?: DetailItemData[];
  [key: string]: unknown;
}

interface CostDraft {
  remark: string;
  currency: string;
  allocation_method: string;
  estimated_shipping_cost: number | string;
  estimated_tariff_cost: number | string;
  actual_shipping_cost: number | string;
  actual_tariff_cost: number | string;
}

interface NormalizedCostSnapshot {
  remark: string | null;
  currency: string;
  allocation_method: string;
  estimated_shipping_cost: number;
  estimated_tariff_cost: number;
  actual_shipping_cost: number | null;
  actual_tariff_cost: number | null;
}

interface ReceiptDraft {
  purchase_order_item_id: string;
  pre_order_id?: string | null;
  product_name?: string;
  variant_sku?: string;
  ordered_qty?: number;
  received_qty_before?: number;
  max_receivable: number;
  customer_order_no?: string;
  variant_options?: Record<string, unknown>;
  note: string;
  received_qty: number | string;
}

interface ShortageDraft {
  purchase_order_item_id: string;
  pre_order_id?: string | null;
  product_name?: string;
  variant_sku?: string;
  ordered_qty?: number;
  received_qty_before?: number;
  cancelled_qty_before?: number;
  max_closable: number;
  customer_order_no?: string;
  variant_options?: Record<string, unknown>;
  close_qty: number | string;
}

interface ReceiptForReversal {
  id: string;
  available_reversal_qty?: number;
  [key: string]: unknown;
}

interface WriteCallOptions {
  silentToast?: boolean;
  skipRefreshBus?: boolean;
}

interface UsePurchaseOrderDetailActionsOptions {
  detail: Ref<DetailData | null>;
  t: (
    key: string,
    fallbackOrParams?: string | Record<string, unknown>,
    params?: Record<string, unknown>
  ) => string;
  addToast: (options: { type: string; message: string }) => void;
  updatePO: (id: string, data: Record<string, unknown>) => Promise<unknown>;
  updateStatus?: (id: string, status: string) => Promise<boolean>;
  updateItem?: (poId: string, itemId: string, updates: Record<string, unknown>) => Promise<boolean>;
  removeItem?: (poId: string, itemId: string) => Promise<boolean>;
  allocateCosts: (id: string) => Promise<boolean>;
  recordReceipts: (
    id: string,
    data: { items: Record<string, unknown>[] },
    options?: WriteCallOptions
  ) => Promise<unknown>;
  reverseReceipt: (poId: string, receiptId: string, data: { reason?: string }) => Promise<unknown>;
  closeShortages: (
    id: string,
    data: { items: Record<string, unknown>[] },
    options?: WriteCallOptions
  ) => Promise<unknown>;
  refreshPurchaseOrderViews: (id?: string) => Promise<unknown>;
  receiptCandidates: ComputedRef<ReceiptDraft[]>;
  shortageCandidates: ComputedRef<ShortageDraft[]>;
  canRecordReceipts: ComputedRef<boolean>;
  canCloseShortages: ComputedRef<boolean>;
}

const ALLOCATION_IMPACT_FIELDS: ReadonlyArray<keyof NormalizedCostSnapshot> = [
  'allocation_method',
  'estimated_shipping_cost',
  'estimated_tariff_cost',
  'actual_shipping_cost',
  'actual_tariff_cost',
];

function extractUpdatedAt(entity: DetailData | null | undefined): number | null {
  if (!entity) return null;
  const raw = entity.updated_at ?? entity.updatedAt;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  return null;
}

function isStrictNonNegativeInt(value: unknown): { valid: boolean; value: number } {
  if (value === '' || value === null || value === undefined) {
    return { valid: true, value: 0 };
  }
  const num = typeof value === 'number' ? value : Number(value);
  if (
    !Number.isFinite(num) ||
    !Number.isInteger(num) ||
    num < 0 ||
    num > MAX_PURCHASE_ORDER_QUANTITY
  ) {
    return { valid: false, value: 0 };
  }
  return { valid: true, value: num };
}

export function usePurchaseOrderDetailActions({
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
}: UsePurchaseOrderDetailActionsOptions) {
  const { publishDomainRefresh } = useAppRefreshBus();

  // ─── 成本配置与分摊状态 ───────────────────────────────
  const showCostModal: Ref<boolean> = ref(false);
  const costSubmitting: Ref<boolean> = ref(false);
  const costSnapshotUpdatedAt: Ref<number | null> = ref(null);
  const costInitialSnapshot: Ref<NormalizedCostSnapshot | null> = ref(null);
  const costDraft: CostDraft = reactive({
    remark: '',
    currency: 'CNY',
    allocation_method: 'by_quantity',
    estimated_shipping_cost: 0,
    estimated_tariff_cost: 0,
    actual_shipping_cost: '',
    actual_tariff_cost: '',
  });

  // ─── 收货 / 缺口关闭 / 冲销状态 ───────────────────────
  const showReceiptModal: Ref<boolean> = ref(false);
  const receiptSubmitting: Ref<boolean> = ref(false);
  const receiptDrafts: Ref<ReceiptDraft[]> = ref([]);

  const showShortageClosureModal: Ref<boolean> = ref(false);
  const shortageSubmitting: Ref<boolean> = ref(false);
  const shortageDrafts: Ref<ShortageDraft[]> = ref([]);

  const showReceiptReversalModal: Ref<boolean> = ref(false);
  const receiptReversalSubmitting: Ref<boolean> = ref(false);
  const receiptReversalReason: Ref<string> = ref('');
  const activeReceiptForReversal: Ref<ReceiptForReversal | null> = ref(null);

  // ─── 状态流转与明细增删改护栏状态 ─────────────────────
  const statusUpdating: Ref<boolean> = ref(false);
  const showStatusConfirm: Ref<boolean> = ref(false);
  const pendingTargetStatus: Ref<string> = ref('');

  const updatingItemIds: Record<string, boolean> = reactive({});
  const showRemoveItemConfirm: Ref<boolean> = ref(false);
  const pendingRemoveItemIds: Ref<string[]> = ref([]);
  const removingItem: Ref<boolean> = ref(false);

  const statusConfirmTitle: ComputedRef<string> = computed(() =>
    pendingTargetStatus.value === 'cancelled'
      ? t('purchaseOrder.detail.confirmCancelTitle', '确认取消采购单')
      : t('purchaseOrder.detail.confirmCompleteTitle', '确认结算完成采购单')
  );

  const statusConfirmMessage: ComputedRef<string> = computed(() =>
    pendingTargetStatus.value === 'cancelled'
      ? t(
          'purchaseOrder.detail.confirmCancelMessage',
          '取消后采购单将进入终态不可恢复，已关联预订单的采购状态将回滚为未采购，确定继续吗？'
        )
      : t(
          'purchaseOrder.detail.confirmCompleteMessage',
          '结算完成后将锁定收货冲销并触发首次成本分摊（计入商品移动加权成本），确定继续吗？'
        )
  );

  const removeItemConfirmMessage: ComputedRef<string> = computed(() =>
    pendingRemoveItemIds.value.length > 1
      ? t(
          'purchaseOrder.detail.removeItemsBatchMessage',
          '确定要从采购单移除这 {count} 条商品明细吗？此操作无法撤销。',
          { count: pendingRemoveItemIds.value.length }
        )
      : t('purchaseOrder.detail.removeItemMessage', '确定要从采购单移除该商品吗？此操作无法撤销。')
  );

  const hasReceivedQtyForAllocation: ComputedRef<boolean> = computed(() => {
    if (!detail.value) return false;
    if (Number(detail.value.received_qty || 0) > 0) return true;
    const items = Array.isArray(detail.value.items) ? detail.value.items : [];
    return items.some((item) => Number(item?.received_qty || 0) > 0);
  });

  const canEditCostSettings: ComputedRef<boolean> = computed(
    () => Boolean(detail.value?.id) && detail.value?.status !== 'cancelled'
  );

  const canAllocateCurrentPurchaseOrder: ComputedRef<boolean> = computed(
    () =>
      detail.value?.status === 'completed' &&
      Boolean(detail.value?.id) &&
      (detail.value?.items?.length || 0) > 0 &&
      hasReceivedQtyForAllocation.value
  );

  const isAllocationBlockedByZeroReceipt: ComputedRef<boolean> = computed(
    () =>
      detail.value?.status === 'completed' &&
      Boolean(detail.value?.id) &&
      (detail.value?.items?.length || 0) > 0 &&
      !hasReceivedQtyForAllocation.value
  );

  const receiptBatchCount: ComputedRef<number> = computed(() => {
    const selected = receiptDrafts.value.filter(
      (entry) => normalizeReceiptQty(entry.received_qty) > 0
    );
    return chunkPurchaseOrderWriteItems(selected, {
      linkedLimit: D1_PO_BATCH_LINKED_LIMIT,
      stockLimit: D1_PO_BATCH_STOCK_LIMIT,
    }).length;
  });

  const shortageBatchCount: ComputedRef<number> = computed(() => {
    const selected = shortageDrafts.value.filter(
      (entry) => normalizeReceiptQty(entry.close_qty) > 0
    );
    return chunkPurchaseOrderWriteItems(selected, {
      linkedLimit: D1_PO_BATCH_LINKED_LIMIT,
      stockLimit: D1_PO_BATCH_STOCK_LIMIT,
    }).length;
  });

  // ─── 状态变更（防重锁 + 空草稿拦截 + 终态二次确认）────

  const executeStatusUpdate = async (newStatus: string): Promise<boolean> => {
    if (!detail.value || !updateStatus || statusUpdating.value) return false;
    statusUpdating.value = true;
    try {
      const targetId = detail.value.id;
      const success = await updateStatus(targetId, newStatus);
      if (success) {
        await refreshPurchaseOrderViews(targetId);
      }
      return success;
    } finally {
      statusUpdating.value = false;
    }
  };

  const handleStatusUpdate = async (newStatus: string): Promise<void> => {
    if (!detail.value || statusUpdating.value) return;
    if (
      detail.value.status === 'draft' &&
      newStatus === 'ordered' &&
      (detail.value.items?.length || 0) === 0
    ) {
      addToast({
        type: 'warning',
        message: t('purchaseOrder.detail.emptyDraftCannotOrder', '请先添加采购明细后再变更为已下单'),
      });
      return;
    }
    if (newStatus === 'cancelled' || newStatus === 'completed') {
      pendingTargetStatus.value = newStatus;
      showStatusConfirm.value = true;
      return;
    }
    await executeStatusUpdate(newStatus);
  };

  const confirmStatusUpdate = async (): Promise<void> => {
    const targetStatus = pendingTargetStatus.value;
    if (!targetStatus) return;
    await executeStatusUpdate(targetStatus);
    showStatusConfirm.value = false;
    pendingTargetStatus.value = '';
  };

  // ─── 草稿明细行内编辑与移除确认 ──────────────────────

  const handleDetailUpdateItem = async (
    itemId: string,
    field: string,
    value: unknown
  ): Promise<boolean> => {
    if (!detail.value || detail.value.status !== 'draft' || !updateItem || updatingItemIds[itemId]) {
      return false;
    }

    const targetItem = (detail.value.items || []).find((entry) => entry.id === itemId);
    if (field === 'quantity' && targetItem?.pre_order_id) {
      addToast({ type: 'warning', message: t('purchaseOrder.detail.orderLocked') });
      return false;
    }

    let normalizedValue: unknown = value;
    if (field === 'quantity') {
      const qtyCheck = parseStrictPurchaseQuantity(value, { allowEmpty: false });
      if (!qtyCheck.valid || qtyCheck.value === null) {
        addToast({
          type: 'warning',
          message: t(
            'purchaseOrder.toast.invalidQuantity',
            '{name} 数量必须为 1–99999 的正整数',
            { name: targetItem?.product_name || '-' }
          ),
        });
        return false;
      }
      const ruleResult = validateOrderQuantity(qtyCheck.value, {
        moq: targetItem?.moq || 1,
        packSize: targetItem?.pack_size || 1,
        orderStep: targetItem?.order_step || 1,
      });
      if (!ruleResult.valid) {
        addToast({
          type: 'warning',
          message: t(
            'purchaseOrder.toast.quantityRuleViolation',
            '{name} 数量不满足规则，建议数量 {suggested}',
            { name: targetItem?.product_name || '-', suggested: ruleResult.suggestedQuantity ?? '-' }
          ),
        });
        return false;
      }
      normalizedValue = qtyCheck.value;
    } else if (field === 'unit_cost') {
      const costCheck = parseNonNegativeAmount(value, { allowEmpty: false });
      if (!costCheck.valid || costCheck.value === null) {
        addToast({
          type: 'warning',
          message: t(
            'purchaseOrder.toast.invalidUnitCost',
            '{name} 单价必须为大于或等于 0 的有效数字',
            { name: targetItem?.product_name || '-' }
          ),
        });
        return false;
      }
      normalizedValue = costCheck.value;
    }

    updatingItemIds[itemId] = true;
    try {
      const targetPoId = detail.value.id;
      const success = await updateItem(targetPoId, itemId, { [field]: normalizedValue });
      if (success) {
        await refreshPurchaseOrderViews(targetPoId);
      }
      return success;
    } finally {
      delete updatingItemIds[itemId];
    }
  };

  const handleDetailRemoveItem = (itemId: string): void => {
    if (!detail.value || detail.value.status !== 'draft') return;
    pendingRemoveItemIds.value = [itemId];
    showRemoveItemConfirm.value = true;
  };

  const handleRequestRemoveDetailItems = (itemIds: string[]): void => {
    if (!detail.value || detail.value.status !== 'draft' || !itemIds?.length) return;
    pendingRemoveItemIds.value = [...itemIds];
    showRemoveItemConfirm.value = true;
  };

  const confirmDetailRemoveItem = async (): Promise<void> => {
    if (!detail.value || !removeItem || pendingRemoveItemIds.value.length === 0 || removingItem.value) {
      return;
    }
    removingItem.value = true;
    try {
      const targetPoId = detail.value.id;
      let anyRemoved = false;
      for (const itemId of pendingRemoveItemIds.value) {
        const ok = await removeItem(targetPoId, itemId);
        if (ok) anyRemoved = true;
      }
      if (anyRemoved) {
        await refreshPurchaseOrderViews(targetPoId);
      }
      showRemoveItemConfirm.value = false;
      pendingRemoveItemIds.value = [];
    } finally {
      removingItem.value = false;
    }
  };

  // ─── 成本配置（开窗快照 + 差量提交 + 防双重分摊）────────

  const resetCostModalState = (): void => {
    showCostModal.value = false;
    costSnapshotUpdatedAt.value = null;
    costInitialSnapshot.value = null;
    costDraft.remark = '';
    costDraft.currency = 'CNY';
    costDraft.allocation_method = 'by_quantity';
    costDraft.estimated_shipping_cost = 0;
    costDraft.estimated_tariff_cost = 0;
    costDraft.actual_shipping_cost = '';
    costDraft.actual_tariff_cost = '';
  };

  const openCostModal = (): void => {
    if (!detail.value || detail.value.status === 'cancelled') return;

    const initialRemark = String(detail.value.remark || '').trim() || null;
    const initialCurrency =
      String(detail.value.currency || 'CNY')
        .trim()
        .toUpperCase() || 'CNY';
    const initialAllocationMethod = detail.value.allocation_method || 'by_quantity';
    const initialEstShipping = Number(detail.value.estimated_shipping_cost ?? 0) || 0;
    const initialEstTariff = Number(detail.value.estimated_tariff_cost ?? 0) || 0;
    const initialActualShipping =
      detail.value.actual_shipping_cost === null ||
      detail.value.actual_shipping_cost === undefined ||
      detail.value.actual_shipping_cost === ''
        ? null
        : Number(detail.value.actual_shipping_cost);
    const initialActualTariff =
      detail.value.actual_tariff_cost === null ||
      detail.value.actual_tariff_cost === undefined ||
      detail.value.actual_tariff_cost === ''
        ? null
        : Number(detail.value.actual_tariff_cost);

    costSnapshotUpdatedAt.value = extractUpdatedAt(detail.value);
    costInitialSnapshot.value = {
      remark: initialRemark,
      currency: initialCurrency,
      allocation_method: initialAllocationMethod,
      estimated_shipping_cost: initialEstShipping,
      estimated_tariff_cost: initialEstTariff,
      actual_shipping_cost: Number.isFinite(initialActualShipping as number)
        ? initialActualShipping
        : null,
      actual_tariff_cost: Number.isFinite(initialActualTariff as number)
        ? initialActualTariff
        : null,
    };

    costDraft.remark = detail.value.remark || '';
    costDraft.currency = initialCurrency;
    costDraft.allocation_method = initialAllocationMethod;
    costDraft.estimated_shipping_cost = initialEstShipping;
    costDraft.estimated_tariff_cost = initialEstTariff;
    costDraft.actual_shipping_cost = costInitialSnapshot.value.actual_shipping_cost ?? '';
    costDraft.actual_tariff_cost = costInitialSnapshot.value.actual_tariff_cost ?? '';
    showCostModal.value = true;
  };

  const closeCostModal = (): void => {
    if (costSubmitting.value) return;
    resetCostModalState();
  };

  const saveCostSettings = async ({ allocateAfterSave = false } = {}): Promise<void> => {
    if (!detail.value || detail.value.status === 'cancelled' || costSubmitting.value) return;

    const estShippingCheck = parseNonNegativeAmount(costDraft.estimated_shipping_cost, {
      allowEmpty: true,
      defaultValue: 0,
    });
    const estTariffCheck = parseNonNegativeAmount(costDraft.estimated_tariff_cost, {
      allowEmpty: true,
      defaultValue: 0,
    });
    const actualShippingIsEmpty =
      costDraft.actual_shipping_cost === '' ||
      costDraft.actual_shipping_cost === null ||
      costDraft.actual_shipping_cost === undefined;
    const actualShippingCheck = actualShippingIsEmpty
      ? { valid: true, value: null }
      : parseNonNegativeAmount(costDraft.actual_shipping_cost, { allowEmpty: false });
    const actualTariffIsEmpty =
      costDraft.actual_tariff_cost === '' ||
      costDraft.actual_tariff_cost === null ||
      costDraft.actual_tariff_cost === undefined;
    const actualTariffCheck = actualTariffIsEmpty
      ? { valid: true, value: null }
      : parseNonNegativeAmount(costDraft.actual_tariff_cost, { allowEmpty: false });

    const invalidCost = [
      { check: estShippingCheck, key: 'purchaseOrder.form.estimatedShipping', fallback: '预估运费' },
      { check: estTariffCheck, key: 'purchaseOrder.form.estimatedTariff', fallback: '预估关税' },
      { check: actualShippingCheck, key: 'purchaseOrder.table.actualShipping', fallback: '实际运费' },
      { check: actualTariffCheck, key: 'purchaseOrder.table.actualTariff', fallback: '实际关税' },
    ].find((item) => !item.check.valid);

    if (invalidCost) {
      addToast({
        type: 'warning',
        message: t(
          'purchaseOrder.toast.invalidCostValue',
          '{field} 必须为大于或等于 0 的有效数字',
          { field: t(invalidCost.key, invalidCost.fallback) }
        ),
      });
      return;
    }

    const nextSnapshot: NormalizedCostSnapshot = {
      remark: String(costDraft.remark || '').trim() || null,
      currency:
        String(costDraft.currency || 'CNY')
          .trim()
          .toUpperCase() || 'CNY',
      allocation_method: costDraft.allocation_method || 'by_quantity',
      estimated_shipping_cost: estShippingCheck.value ?? 0,
      estimated_tariff_cost: estTariffCheck.value ?? 0,
      actual_shipping_cost: actualShippingCheck.value,
      actual_tariff_cost: actualTariffCheck.value,
    };

    const initial = costInitialSnapshot.value;
    const changedPayload: Record<string, unknown> = {};
    const fields: Array<keyof NormalizedCostSnapshot> = [
      'remark',
      'currency',
      'allocation_method',
      'estimated_shipping_cost',
      'estimated_tariff_cost',
      'actual_shipping_cost',
      'actual_tariff_cost',
    ];

    for (const field of fields) {
      if (!initial || initial[field] !== nextSnapshot[field]) {
        changedPayload[field] = nextSnapshot[field];
      }
    }

    const hasFieldChanges = Object.keys(changedPayload).length > 0;
    const hasAllocationImpactChange = ALLOCATION_IMPACT_FIELDS.some((field) =>
      Object.prototype.hasOwnProperty.call(changedPayload, field)
    );

    if (!hasFieldChanges && !allocateAfterSave) {
      addToast({
        type: 'info',
        message: t('purchaseOrder.toast.noCostChanges', '未检测到费用或备注变更'),
      });
      resetCostModalState();
      return;
    }

    if (allocateAfterSave && !canAllocateCurrentPurchaseOrder.value && !hasFieldChanges) {
      addToast({
        type: 'warning',
        message: t(
          'purchaseOrder.toast.allocateNoReceived',
          '当前采购单尚无已收货数量，未执行成本分摊'
        ),
      });
      return;
    }

    const targetPoId = detail.value.id;
    const isCompleted = detail.value.status === 'completed';
    const expectedUpdatedAt = costSnapshotUpdatedAt.value;

    costSubmitting.value = true;
    try {
      if (hasFieldChanges) {
        const saved = await updatePO(targetPoId, {
          ...changedPayload,
          ...(expectedUpdatedAt != null ? { expectedUpdatedAt } : {}),
        });
        if (!saved) return;
      }

      // completed 态 PUT 已携带费用变更时后端会自动重分摊，禁止再二次 POST /:id/allocate
      const backendAlreadyReallocated = isCompleted && hasAllocationImpactChange;
      if (allocateAfterSave && canAllocateCurrentPurchaseOrder.value && !backendAlreadyReallocated) {
        const allocated = await allocateCosts(targetPoId);
        if (!allocated) return;
      }

      resetCostModalState();
      await refreshPurchaseOrderViews(targetPoId);
    } finally {
      costSubmitting.value = false;
    }
  };

  // ─── 收货 / 缺口关闭（自动按 D1 100 语句上限分块提交）──

  const resetReceiptModalState = (): void => {
    showReceiptModal.value = false;
    receiptDrafts.value = [];
  };

  const openReceiptModal = (): void => {
    if (!canRecordReceipts.value) return;
    receiptDrafts.value = receiptCandidates.value.map((entry) => ({ ...entry }));
    showReceiptModal.value = true;
  };

  const closeReceiptModal = (): void => {
    if (receiptSubmitting.value) return;
    resetReceiptModalState();
  };

  const resetShortageModalState = (): void => {
    showShortageClosureModal.value = false;
    shortageDrafts.value = [];
  };

  const openShortageModal = (): void => {
    if (!canCloseShortages.value) return;
    shortageDrafts.value = shortageCandidates.value.map((entry) => ({ ...entry }));
    showShortageClosureModal.value = true;
  };

  const closeShortageModal = (): void => {
    if (shortageSubmitting.value) return;
    resetShortageModalState();
  };

  const submitReceipts = async (): Promise<void> => {
    if (!detail.value || receiptSubmitting.value) return;

    const validatedEntries: Array<{
      purchase_order_item_id: string;
      pre_order_id?: string | null;
      customer_order_no?: string;
      received_qty: number;
      note?: string;
      max_receivable: number;
    }> = [];

    for (const entry of receiptDrafts.value) {
      const qtyCheck = isStrictNonNegativeInt(entry.received_qty);
      if (!qtyCheck.valid) {
        addToast({
          type: 'warning',
          message: t('purchaseOrder.toast.invalidReceiptQty', '收货数量必须为非负整数'),
        });
        return;
      }
      if (qtyCheck.value <= 0) continue;

      validatedEntries.push({
        purchase_order_item_id: entry.purchase_order_item_id,
        pre_order_id: entry.pre_order_id,
        customer_order_no: entry.customer_order_no,
        received_qty: qtyCheck.value,
        note: String(entry.note || '').trim() || undefined,
        max_receivable: Number(entry.max_receivable || 0),
      });
    }

    if (validatedEntries.length === 0) {
      addToast({
        type: 'warning',
        message: t('purchaseOrder.toast.receiptQtyRequired', '请至少填写一条收货数量'),
      });
      return;
    }

    if (validatedEntries.some((entry) => entry.received_qty > entry.max_receivable)) {
      addToast({
        type: 'warning',
        message: t('purchaseOrder.ui.receiptQtyOverflow', '不能超过当前剩余可收数量。'),
      });
      return;
    }

    const chunks = chunkPurchaseOrderWriteItems(validatedEntries, {
      linkedLimit: D1_PO_BATCH_LINKED_LIMIT,
      stockLimit: D1_PO_BATCH_STOCK_LIMIT,
    });
    const isMultiBatch = chunks.length > 1;
    const targetPoId = detail.value.id;

    receiptSubmitting.value = true;
    try {
      let completedBatches = 0;
      const completedItemIds = new Set<string>();

      for (const chunk of chunks) {
        const batchPayload = {
          items: chunk.map(({ purchase_order_item_id, received_qty, note }) => ({
            purchase_order_item_id,
            received_qty,
            ...(note ? { note } : {}),
          })),
        };
        const result = isMultiBatch
          ? await recordReceipts(targetPoId, batchPayload, {
              silentToast: true,
              skipRefreshBus: true,
            })
          : await recordReceipts(targetPoId, batchPayload);

        if (!result) {
          if (completedBatches > 0) {
            receiptDrafts.value = receiptDrafts.value.filter(
              (draft) => !completedItemIds.has(draft.purchase_order_item_id)
            );
            publishDomainRefresh('purchaseOrders', { action: 'recordReceipts', poId: targetPoId });
            addToast({
              type: 'warning',
              message: t(
                'purchaseOrder.toast.batchPartialCompleted',
                '已完成 {done}/{total} 批提交，剩余条目已保留，请重试。',
                { done: completedBatches, total: chunks.length }
              ),
            });
            await refreshPurchaseOrderViews(targetPoId);
          }
          return;
        }

        completedBatches += 1;
        for (const item of chunk) {
          completedItemIds.add(item.purchase_order_item_id);
        }
      }

      if (isMultiBatch) {
        publishDomainRefresh('purchaseOrders', { action: 'recordReceipts', poId: targetPoId });
        addToast({
          type: 'success',
          message: t('purchaseOrder.toast.receiptsRecorded', '收货已登记'),
        });
      }

      resetReceiptModalState();
      await refreshPurchaseOrderViews(targetPoId);
    } finally {
      receiptSubmitting.value = false;
    }
  };

  const submitShortageClosures = async (): Promise<void> => {
    if (!detail.value || shortageSubmitting.value) return;

    const validatedEntries: Array<{
      purchase_order_item_id: string;
      pre_order_id?: string | null;
      customer_order_no?: string;
      close_qty: number;
      max_closable: number;
    }> = [];

    for (const entry of shortageDrafts.value) {
      const qtyCheck = isStrictNonNegativeInt(entry.close_qty);
      if (!qtyCheck.valid) {
        addToast({
          type: 'warning',
          message: t('purchaseOrder.toast.invalidShortageQty', '关闭数量必须为非负整数'),
        });
        return;
      }
      if (qtyCheck.value <= 0) continue;

      validatedEntries.push({
        purchase_order_item_id: entry.purchase_order_item_id,
        pre_order_id: entry.pre_order_id,
        customer_order_no: entry.customer_order_no,
        close_qty: qtyCheck.value,
        max_closable: Number(entry.max_closable || 0),
      });
    }

    if (validatedEntries.length === 0) {
      addToast({
        type: 'warning',
        message: t('purchaseOrder.toast.shortageQtyRequired', '请至少填写一条关闭数量'),
      });
      return;
    }

    if (validatedEntries.some((entry) => entry.close_qty > entry.max_closable)) {
      addToast({
        type: 'warning',
        message: t('purchaseOrder.ui.shortageQtyOverflow', '不能超过当前剩余待收数量。'),
      });
      return;
    }

    const chunks = chunkPurchaseOrderWriteItems(validatedEntries, {
      linkedLimit: D1_PO_BATCH_LINKED_LIMIT,
      stockLimit: D1_PO_BATCH_STOCK_LIMIT,
    });
    const isMultiBatch = chunks.length > 1;
    const targetPoId = detail.value.id;

    shortageSubmitting.value = true;
    try {
      let completedBatches = 0;
      const completedItemIds = new Set<string>();

      for (const chunk of chunks) {
        const batchPayload = {
          items: chunk.map(({ purchase_order_item_id, close_qty }) => ({
            purchase_order_item_id,
            close_qty,
          })),
        };
        const result = isMultiBatch
          ? await closeShortages(targetPoId, batchPayload, {
              silentToast: true,
              skipRefreshBus: true,
            })
          : await closeShortages(targetPoId, batchPayload);

        if (!result) {
          if (completedBatches > 0) {
            shortageDrafts.value = shortageDrafts.value.filter(
              (draft) => !completedItemIds.has(draft.purchase_order_item_id)
            );
            publishDomainRefresh('purchaseOrders', { action: 'closeShortages', poId: targetPoId });
            addToast({
              type: 'warning',
              message: t(
                'purchaseOrder.toast.batchPartialCompleted',
                '已完成 {done}/{total} 批提交，剩余条目已保留，请重试。',
                { done: completedBatches, total: chunks.length }
              ),
            });
            await refreshPurchaseOrderViews(targetPoId);
          }
          return;
        }

        completedBatches += 1;
        for (const item of chunk) {
          completedItemIds.add(item.purchase_order_item_id);
        }
      }

      if (isMultiBatch) {
        publishDomainRefresh('purchaseOrders', { action: 'closeShortages', poId: targetPoId });
        addToast({
          type: 'success',
          message: t('purchaseOrder.toast.shortageClosed', '待收数量已关闭'),
        });
      }

      resetShortageModalState();
      await refreshPurchaseOrderViews(targetPoId);
    } finally {
      shortageSubmitting.value = false;
    }
  };

  // ─── 收货冲销 ─────────────────────────────────────────

  const canReverseReceipt = (receipt: ReceiptForReversal = {} as ReceiptForReversal): boolean =>
    ['ordered', 'shipping', 'arrived'].includes(String(detail.value?.status || '')) &&
    normalizeReceiptQty(receipt.available_reversal_qty) > 0;

  const resetReceiptReversalState = (): void => {
    showReceiptReversalModal.value = false;
    activeReceiptForReversal.value = null;
    receiptReversalReason.value = '';
  };

  const openReceiptReversalModal = (receipt: ReceiptForReversal): void => {
    if (!receipt || !canReverseReceipt(receipt)) return;
    activeReceiptForReversal.value = receipt;
    receiptReversalReason.value = '';
    showReceiptReversalModal.value = true;
  };

  const closeReceiptReversalModal = (): void => {
    if (receiptReversalSubmitting.value) return;
    resetReceiptReversalState();
  };

  const submitReceiptReversal = async (): Promise<void> => {
    if (!detail.value || !activeReceiptForReversal.value || receiptReversalSubmitting.value) return;

    const targetPoId = detail.value.id;
    receiptReversalSubmitting.value = true;
    try {
      const result = await reverseReceipt(targetPoId, activeReceiptForReversal.value.id, {
        reason: String(receiptReversalReason.value || '').trim() || undefined,
      });

      if (!result) return;

      resetReceiptReversalState();
      await refreshPurchaseOrderViews(targetPoId);
    } finally {
      receiptReversalSubmitting.value = false;
    }
  };

  return {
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
    pendingRemoveItemIds,
    removingItem,
    removeItemConfirmMessage,
    canEditCostSettings,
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
  };
}
