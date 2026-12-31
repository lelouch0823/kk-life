import { computed, ref, type ComputedRef, type Ref } from 'vue';
import { reconcileVariantSelection } from '@/utils/purchase-order-variant-selection';
import {
  getSuggestionOrderIds,
  buildCreatePurchaseItemsPayload,
  getCreateFlowSourceItems,
  getExistingBrands,
  getExcludeOrderIds,
  getSelectedVariantIdsForPicker,
  getTotalCreateQty,
  parseNonNegativeAmount,
  parseStrictPurchaseQuantity,
  resolvePurchaseOrderMediaUrl,
} from '@/utils/purchase-order-request';

export interface OrderDraft {
  product_id: string | null;
  variant_id: string | null;
  order_line_id?: string | null;
  product_name: string;
  sku: string;
  brand: string;
  image: string | null;
  quantity: number | string;
  unit_cost: number | string;
  moq: number | null;
  pack_size: number | null;
  order_step: number | null;
  pre_order_id: string | null;
  order_no: string;
  required_quantity: number | null;
}

interface OrderData {
  id: string;
  productId?: string;
  variantId?: string;
  orderLineId?: string;
  order_line_id?: string;
  productName?: string;
  sku?: string;
  brand?: string;
  mainImage?: string;
  quantity?: number;
  moq?: number;
  pack_size?: number;
  order_step?: number;
  orderNo?: string;
  currentData?: Record<string, unknown>;
}

interface CreateFormData {
  remark: string;
  currency: string;
  estimated_shipping_cost: number | string;
  estimated_tariff_cost: number | string;
  allocation_method: string;
  [key: string]: unknown;
}

type POItem = OrderDraft;

interface DetailData {
  id: string;
  items?: Array<{ id?: string; pre_order_id?: string | null; variant_id?: string | null; [key: string]: unknown }>;
  [key: string]: unknown;
}

interface Suggestion {
  [key: string]: unknown;
}

interface UsePurchaseOrderCreateFlowOptions {
  t: (
    key: string,
    fallbackOrParams?: string | Record<string, unknown>,
    params?: Record<string, unknown>
  ) => string;
  addToast: (options: { type: string; message: string }) => void;
  createForm: CreateFormData;
  poItems: POItem[];
  pickerTarget: Ref<string>;
  detail: Ref<DetailData | null>;
  showCreateModal: Ref<boolean>;
  showSuggestions: Ref<boolean>;
  showOrderPicker?: Ref<boolean>;
  showProductPicker?: Ref<boolean>;
  selectedSuggestions: Ref<Suggestion[]>;
  createPO: (payload: Record<string, unknown>) => Promise<DetailData | null>;
  createFromOrders: (orderIds: string[], options: Record<string, unknown>) => Promise<unknown>;
  addItems: (poId: string, items: Record<string, unknown>[]) => Promise<boolean>;
  refreshPurchaseOrderViews: (poId?: string) => Promise<unknown>;
  validateOrderQuantity: (
    qty: unknown,
    rules: { moq: number; packSize: number; orderStep: number }
  ) => { valid: boolean; reason?: string; suggestedQuantity?: number | null };
  clearPoDraft?: () => void;
  resetCreateIdempotency?: () => void;
  resetCreateFromOrdersIdempotency?: () => void;
  onRequestRemoveDetailItems?: (itemIds: string[]) => void;
}

function resolveOrderRequiredQuantity(order: OrderData): number {
  const parsed = Number(order.quantity ?? 1);
  if (!Number.isFinite(parsed) || parsed < 1) return 1;
  return Math.trunc(parsed);
}

function buildOrderSelectionDraft(order: OrderData): OrderDraft {
  const data =
    order.currentData && typeof order.currentData === 'object' ? order.currentData : {};
  const rawImage = order.mainImage || (data.images as string[])?.[0] || null;
  const normalizedImage = rawImage ? resolvePurchaseOrderMediaUrl(rawImage) : null;
  const requiredQty = resolveOrderRequiredQuantity(order);

  return {
    product_id: order.productId || null,
    variant_id: order.variantId || null,
    order_line_id: order.orderLineId || order.order_line_id || null,
    product_name: order.productName || (data.name as string) || '-',
    sku:
      order.sku ||
      (data.sku as string) ||
      (data.variant_sku as string) ||
      (data.spu as string) ||
      '-',
    brand: order.brand || (data.brand as string) || '',
    image: normalizedImage,
    quantity: requiredQty,
    unit_cost: Math.max(0, Number(data.cost_price ?? data.price ?? 0) || 0),
    moq: order.moq || null,
    pack_size: order.pack_size || null,
    order_step: order.order_step || null,
    pre_order_id: order.id,
    order_no: order.orderNo || '',
    required_quantity: requiredQty,
  };
}

export function usePurchaseOrderCreateFlow({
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
  onRequestRemoveDetailItems,
}: UsePurchaseOrderCreateFlowOptions) {
  const creating: Ref<boolean> = ref(false);
  const creatingFromSuggestions: Ref<boolean> = ref(false);
  const pickerSubmitting: Ref<boolean> = ref(false);

  const createFlowSourceItems: ComputedRef<unknown[]> = computed(() =>
    getCreateFlowSourceItems({
      pickerTarget: pickerTarget.value,
      detailItems: detail.value?.items || [],
      poItems,
    })
  );
  const totalCreateQty: ComputedRef<number> = computed(() => getTotalCreateQty(poItems));
  const excludeOrderIds: ComputedRef<string[]> = computed(() =>
    getExcludeOrderIds(createFlowSourceItems.value as POItem[])
  );
  const selectedVariantIdsForPicker: ComputedRef<string[]> = computed(() =>
    getSelectedVariantIdsForPicker(createFlowSourceItems.value as POItem[])
  );
  const existingBrands: ComputedRef<string[]> = computed(() =>
    getExistingBrands(createFlowSourceItems.value as POItem[])
  );
  const selectedSuggestionOrderIds: ComputedRef<string[]> = computed(() => [
    ...new Set(
      (selectedSuggestions.value || []).flatMap((suggestion) => getSuggestionOrderIds(suggestion))
    ),
  ]);

  const resetCreateDraftState = (): void => {
    showCreateModal.value = false;
    createForm.remark = '';
    createForm.currency = 'CNY';
    createForm.estimated_shipping_cost = 0;
    createForm.estimated_tariff_cost = 0;
    createForm.allocation_method = 'by_quantity';
    poItems.splice(0, poItems.length);
    clearPoDraft?.();
    resetCreateIdempotency?.();
  };

  const handleOrdersSelected = async (orders: OrderData[]): Promise<void> => {
    if (pickerSubmitting.value) return;
    const itemsToAdd: OrderDraft[] = [];
    for (const order of orders) {
      const isDuplicate =
        pickerTarget.value === 'create'
          ? poItems.some((item) => item.pre_order_id === order.id)
          : detail.value?.items?.some((item) => item.pre_order_id === order.id);
      if (isDuplicate) continue;
      itemsToAdd.push(buildOrderSelectionDraft(order));
    }

    if (itemsToAdd.length === 0) {
      if (showOrderPicker) showOrderPicker.value = false;
      return;
    }

    const validItems = itemsToAdd.filter((item) => item.product_id && item.variant_id);
    const droppedCount = itemsToAdd.length - validItems.length;
    if (droppedCount > 0) {
      addToast({
        type: 'warning',
        message: t('purchaseOrder.toast.unboundSkipped', '{count} 个订单未绑定商品规格，已跳过', {
          count: droppedCount,
        }),
      });
    }
    if (validItems.length === 0) {
      if (showOrderPicker) showOrderPicker.value = false;
      return;
    }

    if (pickerTarget.value === 'create') {
      poItems.push(...validItems);
      if (showOrderPicker) showOrderPicker.value = false;
      return;
    }

    if (pickerTarget.value === 'detail' && detail.value) {
      pickerSubmitting.value = true;
      try {
        const newItems = validItems.map((item) => ({
          product_id: item.product_id,
          variant_id: item.variant_id,
          pre_order_id: item.pre_order_id,
          ...(item.order_line_id ? { order_line_id: item.order_line_id } : {}),
          quantity: item.required_quantity ?? Number(item.quantity || 1),
          unit_cost: Number(item.unit_cost || 0),
        }));
        const success = await addItems(detail.value.id, newItems);
        if (success) {
          if (showOrderPicker) showOrderPicker.value = false;
          await refreshPurchaseOrderViews(detail.value.id);
        }
      } finally {
        pickerSubmitting.value = false;
      }
    }
  };

  const handleProductsSelected = async ({
    selectedVariantIds = [],
    selectedVariants = [],
  }: {
    selectedVariantIds?: string[];
    selectedVariants?: Record<string, unknown>[];
  } = {}): Promise<void> => {
    if (pickerSubmitting.value) return;

    if (pickerTarget.value === 'create') {
      const { toAdd, toRemoveVariantIds } = reconcileVariantSelection({
        currentItems: poItems,
        selectedVariants,
        selectedVariantIds,
      });

      if (toRemoveVariantIds.length > 0) {
        for (let index = poItems.length - 1; index >= 0; index -= 1) {
          if (
            !poItems[index].pre_order_id &&
            poItems[index].variant_id &&
            toRemoveVariantIds.includes(poItems[index].variant_id as string)
          ) {
            poItems.splice(index, 1);
          }
        }
      }
      if (toAdd.length > 0) {
        poItems.push(
          ...toAdd.map((item) => ({
            ...item,
            image: item.image ? resolvePurchaseOrderMediaUrl(item.image) : null,
          }))
        );
      }
      if (showProductPicker) showProductPicker.value = false;
      return;
    }

    if (pickerTarget.value === 'detail' && detail.value) {
      const currentItems = (detail.value.items || []).filter(
        (item) => !item.pre_order_id && item.variant_id
      );
      const { toAdd, toRemoveItemIds } = reconcileVariantSelection({
        currentItems,
        selectedVariants,
        selectedVariantIds,
      });

      pickerSubmitting.value = true;
      try {
        // 先执行增量添加；若添加校验失败，保持弹窗打开且绝不误删旧明细
        if (toAdd.length > 0) {
          const newItems = toAdd.map((item) => ({
            product_id: item.product_id,
            variant_id: item.variant_id,
            pre_order_id: null,
            quantity: item.quantity,
            unit_cost: item.unit_cost,
          }));
          const added = await addItems(detail.value.id, newItems);
          if (!added) {
            return;
          }
          await refreshPurchaseOrderViews(detail.value.id);
        }

        if (showProductPicker) showProductPicker.value = false;

        // 移除已有明细禁止静默硬删：交由显式二次确认或提示用户在明细卡片执行删除
        if (toRemoveItemIds.length > 0) {
          if (onRequestRemoveDetailItems) {
            onRequestRemoveDetailItems(toRemoveItemIds);
          } else {
            addToast({
              type: 'warning',
              message: t(
                'purchaseOrder.toast.removeDetailItemsFromPanel',
                '已有明细请直接在采购明细列表中进行移除确认'
              ),
            });
          }
        }
      } finally {
        pickerSubmitting.value = false;
      }
    }
  };

  const removePoItem = (index: number): void => {
    poItems.splice(index, 1);
  };

  /**
   * 校验并构建主档载荷：
   * - 预估运费/关税空串自动移除；非法/负数直接拦截不发 400 请求
   */
  const buildValidatedCreateHeader = (
    form: CreateFormData
  ): { ok: true; payload: Record<string, unknown> } | { ok: false; message: string } => {
    const payload: Record<string, unknown> = {
      remark: String(form.remark || '').trim() || undefined,
      currency:
        String(form.currency || 'CNY')
          .trim()
          .toUpperCase() || 'CNY',
      allocation_method: form.allocation_method || 'by_quantity',
    };

    if (payload.remark === undefined) {
      delete payload.remark;
    }

    for (const [key, labelKey, fallbackLabel] of [
      ['estimated_shipping_cost', 'purchaseOrder.form.estimatedShipping', '预估运费'],
      ['estimated_tariff_cost', 'purchaseOrder.form.estimatedTariff', '预估关税'],
    ] as const) {
      const raw = form[key];
      if (raw === '' || raw === null || raw === undefined) {
        continue;
      }
      const parsed = parseNonNegativeAmount(raw, { allowEmpty: false });
      if (!parsed.valid || parsed.value === null) {
        return {
          ok: false,
          message: t(
            'purchaseOrder.toast.invalidCostValue',
            '{field} 必须为大于或等于 0 的有效数字',
            { field: t(labelKey, fallbackLabel) }
          ),
        };
      }
      payload[key] = parsed.value;
    }

    return { ok: true, payload };
  };

  const executeCreate = async (): Promise<void> => {
    if (poItems.length === 0 || creating.value) return;

    const headerCheck = buildValidatedCreateHeader(createForm);
    if (headerCheck.ok === false) {
      addToast({ type: 'warning', message: headerCheck.message });
      return;
    }

    // 逐行前置校验：单价非负、预订单数量强制锁定等于待采量、数量满足正整数与 MOQ/箱规
    for (const item of poItems) {
      const costCheck = parseNonNegativeAmount(item.unit_cost, {
        allowEmpty: true,
        defaultValue: 0,
      });
      if (!costCheck.valid) {
        addToast({
          type: 'warning',
          message: t(
            'purchaseOrder.toast.invalidUnitCost',
            '{name} 单价必须为大于或等于 0 的有效数字',
            { name: item.product_name || '-' }
          ),
        });
        return;
      }

      const qtyCheck = parseStrictPurchaseQuantity(item.quantity, { allowEmpty: false });
      if (!qtyCheck.valid || qtyCheck.value === null) {
        addToast({
          type: 'warning',
          message: t(
            'purchaseOrder.toast.invalidQuantity',
            '{name} 数量必须为 1–99999 的正整数',
            { name: item.product_name || '-' }
          ),
        });
        return;
      }

      if (item.pre_order_id && item.required_quantity != null && qtyCheck.value !== item.required_quantity) {
        addToast({
          type: 'warning',
          message: t(
            'purchaseOrder.toast.preOrderQuantityLocked',
            '{name} 已关联预订单，采购数量必须等于订单待采量 ({required})',
            { name: item.product_name || '-', required: item.required_quantity }
          ),
        });
        return;
      }

      const ruleResult = validateOrderQuantity(qtyCheck.value, {
        moq: item.moq || 1,
        packSize: item.pack_size || 1,
        orderStep: item.order_step || 1,
      });
      if (!ruleResult.valid) {
        addToast({
          type: 'warning',
          message: t(
            'purchaseOrder.toast.quantityRuleViolation',
            '{name} 数量不满足规则，建议数量 {suggested}',
            { name: item.product_name || '-', suggested: ruleResult.suggestedQuantity ?? '-' }
          ),
        });
        return;
      }
    }

    let itemsPayload: Record<string, unknown>[];
    try {
      itemsPayload = buildCreatePurchaseItemsPayload(poItems);
    } catch (error: unknown) {
      addToast({
        type: 'warning',
        message: error instanceof Error ? error.message : t('common.operationFailed'),
      });
      return;
    }

    // 单次原子 POST /api/manage/purchase-orders（body 直接携带 items），全流程加锁，失败保留草稿
    creating.value = true;
    try {
      const result = await createPO({
        ...headerCheck.payload,
        items: itemsPayload,
      });
      if (!result) return;

      resetCreateDraftState();
      await refreshPurchaseOrderViews();
    } finally {
      creating.value = false;
    }
  };

  const handleCreate = async (): Promise<void> => {
    await executeCreate();
  };

  const handleCreateFromSuggestions = async (): Promise<void> => {
    if (creatingFromSuggestions.value) return;

    const allOrderIds = selectedSuggestionOrderIds.value;
    if (allOrderIds.length === 0) {
      addToast({
        type: 'warning',
        message: t(
          'purchaseOrder.toast.noBindableSuggestionOrders',
          '所选建议暂无可绑定订单，请改为手动建单或等待新的已确认订单。'
        ),
      });
      return;
    }

    creatingFromSuggestions.value = true;
    try {
      const result = await createFromOrders(allOrderIds, {
        allocation_method: 'by_quantity',
      });
      if (result) {
        showSuggestions.value = false;
        selectedSuggestions.value = [];
        resetCreateFromOrdersIdempotency?.();
        await refreshPurchaseOrderViews();
      }
    } finally {
      creatingFromSuggestions.value = false;
    }
  };

  return {
    createFlowSourceItems,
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
    executeCreate,
    handleCreate,
    handleCreateFromSuggestions,
  };
}
