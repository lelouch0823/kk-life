import { reactive, ref } from 'vue';
import { describe, expect, it, vi } from 'vitest';
import { usePurchaseOrderCreateFlow } from '../usePurchaseOrderCreateFlow.ts';

const t = (_key, fallback) => (typeof fallback === 'string' ? fallback : '');

function buildFlow(overrides = {}) {
  const createForm =
    overrides.createForm ??
    reactive({
      remark: '',
      currency: 'CNY',
      estimated_shipping_cost: 0,
      estimated_tariff_cost: 0,
      allocation_method: 'by_quantity',
    });
  const poItems = overrides.poItems ?? reactive([]);
  const addToast = overrides.addToast ?? vi.fn();
  const createPO = overrides.createPO ?? vi.fn(async () => ({ id: 'po-101' }));
  const createFromOrders = overrides.createFromOrders ?? vi.fn(async () => ({ id: 'po-orders' }));
  const addItems = overrides.addItems ?? vi.fn(async () => true);
  const refreshPurchaseOrderViews = overrides.refreshPurchaseOrderViews ?? vi.fn(async () => {});
  const clearPoDraft = overrides.clearPoDraft ?? vi.fn();
  const resetCreateIdempotency = overrides.resetCreateIdempotency ?? vi.fn();
  const onRequestRemoveDetailItems = overrides.onRequestRemoveDetailItems ?? vi.fn();
  const showCreateModal = overrides.showCreateModal ?? ref(true);
  const showSuggestions = overrides.showSuggestions ?? ref(false);
  const showOrderPicker = overrides.showOrderPicker ?? ref(false);
  const showProductPicker = overrides.showProductPicker ?? ref(false);
  const selectedSuggestions = overrides.selectedSuggestions ?? ref([]);
  const detail = overrides.detail ?? ref(null);
  const pickerTarget = overrides.pickerTarget ?? ref('create');

  const flow = usePurchaseOrderCreateFlow({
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
    validateOrderQuantity: overrides.validateOrderQuantity ?? (() => ({ valid: true })),
    clearPoDraft,
    resetCreateIdempotency,
    onRequestRemoveDetailItems,
  });

  return {
    flow,
    createForm,
    poItems,
    addToast,
    createPO,
    createFromOrders,
    addItems,
    refreshPurchaseOrderViews,
    clearPoDraft,
    resetCreateIdempotency,
    onRequestRemoveDetailItems,
    showCreateModal,
    showSuggestions,
    showOrderPicker,
    showProductPicker,
    selectedSuggestions,
    detail,
    pickerTarget,
  };
}

describe('usePurchaseOrderCreateFlow', () => {
  it('submits a single atomic POST with items included and clears persisted draft on success', async () => {
    const { flow, createForm, poItems, createPO, addItems, clearPoDraft, showCreateModal } =
      buildFlow({
        createForm: reactive({
          remark: '加急采购',
          currency: 'USD',
          estimated_shipping_cost: 50,
          estimated_tariff_cost: 10,
          allocation_method: 'by_value',
        }),
        poItems: reactive([
          {
            product_id: 'product-1',
            variant_id: 'variant-1',
            product_name: '商品A',
            quantity: 2,
            unit_cost: 100,
            pre_order_id: null,
            required_quantity: null,
          },
        ]),
      });

    await flow.executeCreate();

    expect(createPO).toHaveBeenCalledTimes(1);
    expect(createPO).toHaveBeenCalledWith(
      expect.objectContaining({
        remark: '加急采购',
        currency: 'USD',
        estimated_shipping_cost: 50,
        estimated_tariff_cost: 10,
        allocation_method: 'by_value',
        items: [
          {
            product_id: 'product-1',
            variant_id: 'variant-1',
            pre_order_id: null,
            quantity: 2,
            unit_cost: 100,
          },
        ],
      })
    );
    expect(addItems).not.toHaveBeenCalled();
    expect(clearPoDraft).toHaveBeenCalledTimes(1);
    expect(showCreateModal.value).toBe(false);
    expect(createForm.remark).toBe('');
    expect(createForm.currency).toBe('CNY');
    expect(poItems).toHaveLength(0);
  });

  it('preserves user draft and keeps drawer open when atomic creation fails', async () => {
    const { flow, createForm, poItems, clearPoDraft, showCreateModal } = buildFlow({
      createForm: reactive({
        remark: '保留草稿',
        currency: 'USD',
        estimated_shipping_cost: 20,
        estimated_tariff_cost: 5,
        allocation_method: 'by_quantity',
      }),
      poItems: reactive([
        {
          product_id: 'product-1',
          variant_id: 'variant-1',
          product_name: 'Canvas Bag',
          quantity: 4,
          unit_cost: 30,
          pre_order_id: null,
          required_quantity: null,
        },
      ]),
      createPO: vi.fn(async () => null),
    });

    await flow.executeCreate();

    expect(clearPoDraft).not.toHaveBeenCalled();
    expect(showCreateModal.value).toBe(true);
    expect(createForm.remark).toBe('保留草稿');
    expect(poItems).toHaveLength(1);
    expect(flow.creating.value).toBe(false);
  });

  it('locks pre_order_id quantity to required_quantity and blocks mismatched or invalid values before API call', async () => {
    const { flow, createPO, addToast, poItems } = buildFlow({
      poItems: reactive([
        {
          product_id: 'product-1',
          variant_id: 'variant-1',
          product_name: 'Order Bound Item',
          quantity: 2,
          unit_cost: 15,
          pre_order_id: 'order-1',
          required_quantity: 5,
        },
      ]),
    });

    await flow.handleCreate();
    expect(createPO).not.toHaveBeenCalled();
    expect(addToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' }));

    // 小数数量拦截
    poItems[0].pre_order_id = null;
    poItems[0].required_quantity = null;
    poItems[0].quantity = 2.5;
    await flow.handleCreate();
    expect(createPO).not.toHaveBeenCalled();

    // 负数单价拦截
    poItems[0].quantity = 2;
    poItems[0].unit_cost = -10;
    await flow.handleCreate();
    expect(createPO).not.toHaveBeenCalled();
  });

  it('blocks MOQ/packSize rule violations and surfaces suggested quantity', async () => {
    const { flow, createPO, addToast } = buildFlow({
      poItems: reactive([
        {
          product_id: 'product-1',
          variant_id: 'variant-1',
          product_name: 'MOQ Item',
          quantity: 3,
          unit_cost: 10,
          moq: 10,
          pack_size: 5,
          order_step: 5,
          pre_order_id: null,
          required_quantity: null,
        },
      ]),
      validateOrderQuantity: () => ({ valid: false, suggestedQuantity: 10 }),
    });

    await flow.executeCreate();
    expect(createPO).not.toHaveBeenCalled();
    expect(addToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' }));
  });

  it('keeps creating lock active throughout refreshPurchaseOrderViews and prevents double submit on suggestions', async () => {
    let resolveRefresh;
    const { flow } = buildFlow({
      poItems: reactive([
        {
          product_id: 'product-1',
          variant_id: 'variant-1',
          product_name: 'Item',
          quantity: 1,
          unit_cost: 10,
          pre_order_id: null,
          required_quantity: null,
        },
      ]),
      refreshPurchaseOrderViews: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveRefresh = resolve;
          })
      ),
    });

    const pending = flow.executeCreate();
    await Promise.resolve();
    await Promise.resolve();
    expect(flow.creating.value).toBe(true);

    resolveRefresh();
    await pending;
    expect(flow.creating.value).toBe(false);
  });

  it('guards handleCreateFromSuggestions against concurrent double clicks', async () => {
    let resolveCreate;
    const createFromOrders = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveCreate = resolve;
        })
    );
    const { flow, selectedSuggestions, showSuggestions } = buildFlow({
      showSuggestions: ref(true),
      selectedSuggestions: ref([{ order_ids: ['o-1', 'o-2'] }]),
      createFromOrders,
    });

    const first = flow.handleCreateFromSuggestions();
    const second = flow.handleCreateFromSuggestions();

    expect(flow.creatingFromSuggestions.value).toBe(true);
    expect(createFromOrders).toHaveBeenCalledTimes(1);

    resolveCreate({ id: 'po-from-sugg' });
    await Promise.all([first, second]);

    expect(flow.creatingFromSuggestions.value).toBe(false);
    expect(showSuggestions.value).toBe(false);
    expect(selectedSuggestions.value).toEqual([]);
  });

  it('warns when suggestions have no bindable order ids', async () => {
    const { flow, addToast, createFromOrders } = buildFlow({
      showSuggestions: ref(true),
      selectedSuggestions: ref([]),
    });

    await flow.handleCreateFromSuggestions();
    expect(addToast).toHaveBeenCalled();
    expect(createFromOrders).not.toHaveBeenCalled();
  });

  it('in detail mode adds new variants first and never silently deletes existing items on failure or deselection', async () => {
    const addItems = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const onRequestRemoveDetailItems = vi.fn();
    const showProductPicker = ref(true);

    const { flow } = buildFlow({
      pickerTarget: ref('detail'),
      detail: ref({
        id: 'po-draft-1',
        items: [{ id: 'item-old', variant_id: 'var-old', pre_order_id: null }],
      }),
      showProductPicker,
      addItems,
      onRequestRemoveDetailItems,
    });

    // 新增失败时：不关窗、不触发旧项删除确认
    await flow.handleProductsSelected({
      selectedVariantIds: ['var-new'],
      selectedVariants: [
        {
          variant_id: 'var-new',
          product_id: 'prod-new',
          product_name: 'New Item',
          moq: 10,
          pack_size: 6,
          unit_cost: 20,
        },
      ],
    });
    expect(addItems).toHaveBeenCalledWith('po-draft-1', [
      expect.objectContaining({ variant_id: 'var-new', quantity: 12 }),
    ]);
    expect(showProductPicker.value).toBe(true);
    expect(onRequestRemoveDetailItems).not.toHaveBeenCalled();

    // 新增成功后：关闭弹窗，并将被反选的已有明细交给显式确认回调
    await flow.handleProductsSelected({
      selectedVariantIds: ['var-new'],
      selectedVariants: [
        {
          variant_id: 'var-new',
          product_id: 'prod-new',
          product_name: 'New Item',
          moq: 10,
          pack_size: 6,
          unit_cost: 20,
        },
      ],
    });
    expect(showProductPicker.value).toBe(false);
    expect(onRequestRemoveDetailItems).toHaveBeenCalledWith(['item-old']);
  });

  it('normalizes mainImage without duplicating /file/ prefix when selecting orders', async () => {
    const { flow, poItems } = buildFlow();

    await flow.handleOrdersSelected([
      {
        id: 'o-1',
        productId: 'p-1',
        variantId: 'v-1',
        orderNo: 'SO-1',
        productName: 'Bag',
        mainImage: '/file/already-prefixed',
        quantity: 3,
      },
      {
        id: 'o-2',
        productId: 'p-2',
        variantId: 'v-2',
        orderNo: 'SO-2',
        productName: 'Coat',
        mainImage: 'raw-file-id',
        quantity: 2,
      },
    ]);

    expect(poItems[0].image).toBe('/file/already-prefixed');
    expect(poItems[1].image).toBe('/file/raw-file-id');
  });
});
