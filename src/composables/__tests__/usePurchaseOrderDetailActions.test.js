import { computed, ref } from 'vue';
import { describe, expect, it, vi } from 'vitest';
import { usePurchaseOrderDetailActions } from '../usePurchaseOrderDetailActions.ts';

const t = (_key, fallback) => (typeof fallback === 'string' ? fallback : '');

function createActions(overrides = {}) {
  const detail =
    overrides.detail ??
    ref({
      id: 'po-1',
      status: 'completed',
      received_qty: 10,
      updated_at: 1700000123456,
      items: [{ id: 'item-1', received_qty: 10 }],
      remark: 'memo',
      currency: 'USD',
      allocation_method: 'by_value',
      estimated_shipping_cost: 12,
      estimated_tariff_cost: 8,
      actual_shipping_cost: 20,
      actual_tariff_cost: 9,
    });
  const addToast = overrides.addToast ?? vi.fn();
  const updatePO = overrides.updatePO ?? vi.fn(async () => true);
  const updateStatus = overrides.updateStatus ?? vi.fn(async () => true);
  const updateItem = overrides.updateItem ?? vi.fn(async () => true);
  const removeItem = overrides.removeItem ?? vi.fn(async () => true);
  const allocateCosts = overrides.allocateCosts ?? vi.fn(async () => true);
  const recordReceipts = overrides.recordReceipts ?? vi.fn(async () => ({ ok: true }));
  const reverseReceipt = overrides.reverseReceipt ?? vi.fn(async () => ({ ok: true }));
  const closeShortages = overrides.closeShortages ?? vi.fn(async () => ({ ok: true }));
  const refreshPurchaseOrderViews = overrides.refreshPurchaseOrderViews ?? vi.fn(async () => true);
  const receiptCandidates = overrides.receiptCandidates ?? computed(() => []);
  const shortageCandidates = overrides.shortageCandidates ?? computed(() => []);
  const canRecordReceipts = overrides.canRecordReceipts ?? computed(() => false);
  const canCloseShortages = overrides.canCloseShortages ?? computed(() => false);

  return {
    detail,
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
    actions: usePurchaseOrderDetailActions({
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
    }),
  };
}

describe('usePurchaseOrderDetailActions', () => {
  it('seeds and resets cost draft from current detail and blocks cancelled PO editing', () => {
    const { actions, detail } = createActions();

    actions.openCostModal();
    expect(actions.showCostModal.value).toBe(true);
    expect(actions.costDraft.currency).toBe('USD');
    expect(actions.costDraft.actual_shipping_cost).toBe(20);

    actions.closeCostModal();
    expect(actions.showCostModal.value).toBe(false);
    expect(actions.costDraft.currency).toBe('CNY');
    expect(actions.costDraft.actual_shipping_cost).toBe('');

    detail.value = { ...detail.value, status: 'cancelled' };
    actions.openCostModal();
    expect(actions.showCostModal.value).toBe(false);
  });

  it('sends only changed fields with open-time expectedUpdatedAt and avoids double allocation on completed PO', async () => {
    const { actions, detail, updatePO, allocateCosts, refreshPurchaseOrderViews } = createActions();

    actions.openCostModal();
    // 模拟弹窗打开后后台 detail 被外部刷新改了 updated_at，仍必须用开窗快照 expectedUpdatedAt
    detail.value = { ...detail.value, updated_at: 1700000999999 };

    actions.costDraft.remark = '  final memo  ';
    actions.costDraft.actual_shipping_cost = '';
    actions.costDraft.actual_tariff_cost = '18.5';

    await actions.saveCostSettings({ allocateAfterSave: true });

    expect(updatePO).toHaveBeenCalledWith('po-1', {
      remark: 'final memo',
      actual_shipping_cost: null,
      actual_tariff_cost: 18.5,
      expectedUpdatedAt: 1700000123456,
    });
    // completed 态 PUT 已包含实际费用变更，后端会自动重分摊，不再二次调用 POST /:id/allocate
    expect(allocateCosts).not.toHaveBeenCalled();
    expect(refreshPurchaseOrderViews).toHaveBeenCalledWith('po-1');
    expect(actions.showCostModal.value).toBe(false);
  });

  it('calls allocateCosts directly without empty PUT when no cost fields changed on completed PO', async () => {
    const { actions, updatePO, allocateCosts, refreshPurchaseOrderViews } = createActions();

    actions.openCostModal();
    await actions.saveCostSettings({ allocateAfterSave: true });

    expect(updatePO).not.toHaveBeenCalled();
    expect(allocateCosts).toHaveBeenCalledWith('po-1');
    expect(refreshPurchaseOrderViews).toHaveBeenCalledWith('po-1');
    expect(actions.showCostModal.value).toBe(false);
  });

  it('blocks cost allocation when completed PO has zero received_qty', () => {
    const { actions } = createActions({
      detail: ref({
        id: 'po-zero',
        status: 'completed',
        received_qty: 0,
        items: [{ id: 'item-1', received_qty: 0 }],
      }),
    });

    expect(actions.canAllocateCurrentPurchaseOrder.value).toBe(false);
    expect(actions.isAllocationBlockedByZeroReceipt.value).toBe(true);
  });

  it('keeps the cost modal open when saving fails or negative cost is entered', async () => {
    const { actions, updatePO, allocateCosts, addToast } = createActions({
      updatePO: vi.fn(async () => false),
    });

    actions.openCostModal();
    actions.costDraft.actual_shipping_cost = -5;
    await actions.saveCostSettings();
    expect(updatePO).not.toHaveBeenCalled();
    expect(addToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' }));
    expect(actions.showCostModal.value).toBe(true);

    actions.costDraft.actual_shipping_cost = 25;
    await actions.saveCostSettings({ allocateAfterSave: true });
    expect(updatePO).toHaveBeenCalled();
    expect(allocateCosts).not.toHaveBeenCalled();
    expect(actions.showCostModal.value).toBe(true);
  });

  it('blocks empty receipt submission before calling api', async () => {
    const { actions, addToast, recordReceipts } = createActions({
      detail: ref({ id: 'po-1', status: 'ordered' }),
      receiptCandidates: computed(() => [
        { purchase_order_item_id: 'item-1', received_qty: 0, max_receivable: 3 },
      ]),
      canRecordReceipts: computed(() => true),
    });

    actions.openReceiptModal();
    await actions.submitReceipts();

    expect(addToast).toHaveBeenCalled();
    expect(recordReceipts).not.toHaveBeenCalled();
  });

  it('seeds receipt, shortage, and reversal modal state from current detail payload', () => {
    const { actions } = createActions({
      detail: ref({
        id: 'po-1',
        status: 'shipping',
      }),
      receiptCandidates: computed(() => [
        {
          purchase_order_item_id: 'item-1',
          product_name: 'Premium Canvas Bag',
          max_receivable: 3,
          received_qty: 0,
        },
      ]),
      shortageCandidates: computed(() => [
        {
          purchase_order_item_id: 'item-1',
          product_name: 'Premium Canvas Bag',
          max_closable: 2,
          close_qty: 0,
        },
      ]),
      canRecordReceipts: computed(() => true),
      canCloseShortages: computed(() => true),
    });

    actions.openReceiptModal();
    expect(actions.showReceiptModal.value).toBe(true);
    expect(actions.receiptDrafts.value).toHaveLength(1);
    expect(actions.receiptDrafts.value[0].received_qty).toBe(0);

    actions.openShortageModal();
    expect(actions.showShortageClosureModal.value).toBe(true);
    expect(actions.shortageDrafts.value).toHaveLength(1);
    expect(actions.shortageDrafts.value[0].close_qty).toBe(0);

    actions.openReceiptReversalModal({
      id: 'receipt-1',
      product_name: 'Premium Canvas Bag',
      received_qty: 3,
      available_reversal_qty: 3,
    });
    expect(actions.showReceiptReversalModal.value).toBe(true);
    expect(actions.activeReceiptForReversal.value?.id).toBe('receipt-1');
  });

  it('submits valid receipts, trims notes, and resets the modal state', async () => {
    const { actions, recordReceipts, refreshPurchaseOrderViews } = createActions({
      detail: ref({ id: 'po-1', status: 'ordered' }),
      receiptCandidates: computed(() => [
        {
          purchase_order_item_id: 'item-1',
          received_qty: '2',
          note: '  received  ',
          max_receivable: 3,
        },
        {
          purchase_order_item_id: 'item-2',
          received_qty: '0',
          note: 'skip',
          max_receivable: 3,
        },
      ]),
      canRecordReceipts: computed(() => true),
    });

    actions.openReceiptModal();
    await actions.submitReceipts();

    expect(recordReceipts).toHaveBeenCalledWith('po-1', {
      items: [{ purchase_order_item_id: 'item-1', received_qty: 2, note: 'received' }],
    });
    expect(refreshPurchaseOrderViews).toHaveBeenCalledWith('po-1');
    expect(actions.showReceiptModal.value).toBe(false);
    expect(actions.receiptDrafts.value).toEqual([]);
  });

  it('chunks large linked-order receipts to stay within D1 100-statement limit and preserves remaining lines on partial failure', async () => {
    const candidates = Array.from({ length: 6 }, (_, idx) => ({
      purchase_order_item_id: `item-${idx + 1}`,
      pre_order_id: `order-${idx + 1}`,
      received_qty: 1,
      max_receivable: 2,
      note: '',
    }));

    const recordReceipts = vi
      .fn()
      .mockResolvedValueOnce({ receipts: [1, 2, 3, 4] })
      .mockResolvedValueOnce(null);

    const { actions, refreshPurchaseOrderViews } = createActions({
      detail: ref({ id: 'po-1', status: 'shipping' }),
      receiptCandidates: computed(() => candidates),
      canRecordReceipts: computed(() => true),
      recordReceipts,
    });

    actions.openReceiptModal();
    expect(actions.receiptBatchCount.value).toBe(2);

    await actions.submitReceipts();

    expect(recordReceipts).toHaveBeenCalledTimes(2);
    expect(recordReceipts.mock.calls[0][1].items).toHaveLength(4);
    expect(recordReceipts.mock.calls[1][1].items).toHaveLength(2);
    // 第 2 批失败后保留未提交的 2 行且保持弹窗开启，不重复提交已成功的 4 行
    expect(actions.showReceiptModal.value).toBe(true);
    expect(actions.receiptDrafts.value.map((d) => d.purchase_order_item_id)).toEqual([
      'item-5',
      'item-6',
    ]);
    expect(refreshPurchaseOrderViews).toHaveBeenCalledWith('po-1');
  });

  it('blocks overflowing receipt quantities before submitting', async () => {
    const { actions, addToast, recordReceipts } = createActions({
      detail: ref({ id: 'po-1', status: 'ordered' }),
      receiptCandidates: computed(() => [
        { purchase_order_item_id: 'item-1', received_qty: 5, max_receivable: 3 },
      ]),
      canRecordReceipts: computed(() => true),
    });

    actions.openReceiptModal();
    await actions.submitReceipts();

    expect(recordReceipts).not.toHaveBeenCalled();
    expect(addToast).toHaveBeenCalledWith({
      type: 'warning',
      message: '不能超过当前剩余可收数量。',
    });
  });

  it('submits shortage closures and preserves modal state when blocked by overflow', async () => {
    const success = createActions({
      detail: ref({ id: 'po-1', status: 'ordered' }),
      shortageCandidates: computed(() => [
        { purchase_order_item_id: 'item-1', close_qty: '2', max_closable: 3 },
      ]),
      canCloseShortages: computed(() => true),
    });

    success.actions.openShortageModal();
    await success.actions.submitShortageClosures();

    expect(success.closeShortages).toHaveBeenCalledWith('po-1', {
      items: [{ purchase_order_item_id: 'item-1', close_qty: 2 }],
    });
    expect(success.refreshPurchaseOrderViews).toHaveBeenCalledWith('po-1');
    expect(success.actions.showShortageClosureModal.value).toBe(false);

    const blocked = createActions({
      detail: ref({ id: 'po-1', status: 'ordered' }),
      shortageCandidates: computed(() => [
        { purchase_order_item_id: 'item-1', close_qty: '4', max_closable: 3 },
      ]),
      canCloseShortages: computed(() => true),
    });

    blocked.actions.openShortageModal();
    await blocked.actions.submitShortageClosures();

    expect(blocked.closeShortages).not.toHaveBeenCalled();
    expect(blocked.addToast).toHaveBeenCalledWith({
      type: 'warning',
      message: '不能超过当前剩余待收数量。',
    });
    expect(blocked.actions.showShortageClosureModal.value).toBe(true);
  });

  it('requires confirmation for cancelled/completed status transitions and blocks empty draft ordering', async () => {
    const { actions, detail, updateStatus, addToast } = createActions({
      detail: ref({ id: 'po-1', status: 'draft', items: [] }),
    });

    // 空草稿禁止推进到 ordered
    await actions.handleStatusUpdate('ordered');
    expect(updateStatus).not.toHaveBeenCalled();
    expect(addToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' }));

    // cancelled 需要二次确认
    await actions.handleStatusUpdate('cancelled');
    expect(updateStatus).not.toHaveBeenCalled();
    expect(actions.showStatusConfirm.value).toBe(true);
    expect(actions.pendingTargetStatus.value).toBe('cancelled');

    await actions.confirmStatusUpdate();
    expect(updateStatus).toHaveBeenCalledWith('po-1', 'cancelled');
    expect(actions.showStatusConfirm.value).toBe(false);

    // completed 同样需要二次确认
    detail.value = { id: 'po-1', status: 'arrived', items: [{ id: 'item-1' }] };
    await actions.handleStatusUpdate('completed');
    expect(actions.showStatusConfirm.value).toBe(true);
    expect(actions.pendingTargetStatus.value).toBe('completed');
  });

  it('guards draft line-item inline edits against locked pre_order_id and invalid numbers', async () => {
    const { actions, updateItem } = createActions({
      detail: ref({
        id: 'po-1',
        status: 'draft',
        items: [
          { id: 'item-linked', pre_order_id: 'ord-1', quantity: 5, unit_cost: 20 },
          { id: 'item-stock', pre_order_id: null, quantity: 2, unit_cost: 15 },
        ],
      }),
    });

    await expect(actions.handleDetailUpdateItem('item-linked', 'quantity', 3)).resolves.toBe(false);
    await expect(actions.handleDetailUpdateItem('item-stock', 'quantity', 2.5)).resolves.toBe(false);
    await expect(actions.handleDetailUpdateItem('item-stock', 'unit_cost', -1)).resolves.toBe(false);
    expect(updateItem).not.toHaveBeenCalled();

    await expect(actions.handleDetailUpdateItem('item-stock', 'quantity', '6')).resolves.toBe(true);
    expect(updateItem).toHaveBeenCalledWith('po-1', 'item-stock', { quantity: 6 });
  });

  it('submits receipt reversals only for reversible receipts and refreshes afterward', async () => {
    const { actions, reverseReceipt, refreshPurchaseOrderViews } = createActions({
      detail: ref({ id: 'po-1', status: 'shipping' }),
    });

    actions.openReceiptReversalModal({ id: 'receipt-0', available_reversal_qty: 0 });
    expect(actions.showReceiptReversalModal.value).toBe(false);

    actions.openReceiptReversalModal({ id: 'receipt-1', available_reversal_qty: 3 });
    actions.receiptReversalReason.value = '  rollback  ';
    await actions.submitReceiptReversal();

    expect(reverseReceipt).toHaveBeenCalledWith('po-1', 'receipt-1', { reason: 'rollback' });
    expect(refreshPurchaseOrderViews).toHaveBeenCalledWith('po-1');
    expect(actions.showReceiptReversalModal.value).toBe(false);
    expect(actions.activeReceiptForReversal.value).toBeNull();
  });
});
