import { computed, type ComputedRef } from 'vue';
import {
  createProgressStatusHelpers,
  createReceiptProgressSummaryBuilder,
  getPurchaseOrderStatusVariant,
} from '@/utils/purchase-order-progress';
import { formatAmount } from '@/utils/formatters';

interface StatCard {
  key: string;
  label: string;
  count: number;
  icon: string;
  tone: string;
}

interface Column {
  key: string;
  label: string;
  align?: string;
}

interface ConsoleSignal {
  key: string;
  label: string;
  value: string;
  hint: string;
}

interface StatsData {
  total?: number;
  draft_count?: number;
  ordered_count?: number;
  shipping_count?: number;
  arrived_count?: number;
  completed_count?: number;
  cancelled_count?: number;
  [key: string]: unknown;
}

interface UsePurchaseOrderListPresentationOptions {
  stats: ComputedRef<StatsData | null>;
  t: (key: string, fallback?: string) => string;
}

const formatInteger = (value: number | undefined): string => formatAmount(value || 0);

const getListStatusVariant = (status: string): string => getPurchaseOrderStatusVariant(status);

export function usePurchaseOrderListPresentation({
  stats,
  t,
}: UsePurchaseOrderListPresentationOptions) {
  const statCards: ComputedRef<StatCard[]> = computed(() => {
    if (!stats.value) return [];

    const totalCount = Number(stats.value.total || 0);
    const draftCount = Number(stats.value.draft_count || 0);
    const orderedCount = Number(stats.value.ordered_count || 0);
    const shippingCount = Number(stats.value.shipping_count || 0);
    const arrivedCount = Number(stats.value.arrived_count || 0);
    const completedCount = Number(stats.value.completed_count || 0);
    const cancelledCount =
      stats.value.cancelled_count != null
        ? Number(stats.value.cancelled_count || 0)
        : Math.max(
            0,
            totalCount - draftCount - orderedCount - shippingCount - arrivedCount - completedCount
          );

    return [
      {
        key: '',
        label: t('purchaseOrder.filter.all'),
        count: totalCount,
        icon: 'bars-4',
        tone: 'primary',
      },
      {
        key: 'draft',
        label: t('purchaseOrder.status.draft'),
        count: draftCount,
        icon: 'pencil-square',
        tone: 'slate',
      },
      {
        key: 'ordered',
        label: t('purchaseOrder.status.ordered'),
        count: orderedCount,
        icon: 'clipboard-document-check',
        tone: 'warning',
      },
      {
        key: 'shipping',
        label: t('purchaseOrder.status.shipping'),
        count: shippingCount,
        icon: 'truck',
        tone: 'primary',
      },
      {
        key: 'arrived',
        label: t('purchaseOrder.status.arrived'),
        count: arrivedCount,
        icon: 'cube',
        tone: 'info',
      },
      {
        key: 'completed',
        label: t('purchaseOrder.status.completed'),
        count: completedCount,
        icon: 'check-badge',
        tone: 'success',
      },
      {
        key: 'cancelled',
        label: t('purchaseOrder.status.cancelled'),
        count: cancelledCount,
        icon: 'x-circle',
        tone: 'danger',
      },
    ];
  });

  const columns: ComputedRef<Column[]> = computed(() => [
    { key: 'po_no', label: t('purchaseOrder.table.poNo') },
    { key: 'status', label: t('purchaseOrder.table.status') },
    { key: 'item_count', label: t('purchaseOrder.table.itemCount'), align: 'center' },
    { key: 'total_goods_cost', label: t('purchaseOrder.table.totalGoodsCost') },
    { key: 'remark', label: t('purchaseOrder.form.remark') },
    { key: 'created_at', label: t('purchaseOrder.table.createdAt') },
  ]);

  const { getProgressStatusLabel, getProgressStatusVariant } = createProgressStatusHelpers({ t });
  const buildReceiptProgressSummary = createReceiptProgressSummaryBuilder({ t });

  const consoleSignals: ComputedRef<ConsoleSignal[]> = computed(() => {
    if (!stats.value) return [];

    const draftCount = Number(stats.value.draft_count || 0);
    const activeCount =
      Number(stats.value.ordered_count || 0) +
      Number(stats.value.shipping_count || 0) +
      Number(stats.value.arrived_count || 0);
    const completedCount = Number(stats.value.completed_count || 0);

    return [
      {
        key: 'active',
        label: t('purchaseOrder.ui.activeWork', '在途链路'),
        value: formatInteger(activeCount),
        hint: t('purchaseOrder.ui.activeWorkHint', '已下单、运输中、待结算采购单总和。'),
      },
      {
        key: 'draft',
        label: t('purchaseOrder.ui.draftBacklog', '草稿堆积'),
        value: formatInteger(draftCount),
        hint: t('purchaseOrder.ui.draftBacklogHint', '等待补货明细、成本策略或关联订单的草稿。'),
      },
      {
        key: 'completed',
        label: t('purchaseOrder.ui.settlementClosed', '已结算'),
        value: formatInteger(completedCount),
        hint: t('purchaseOrder.ui.settlementClosedHint', '已完成入库与结算闭环的采购单。'),
      },
    ];
  });

  return {
    statCards,
    columns,
    consoleSignals,
    buildReceiptProgressSummary,
    getProgressStatusLabel,
    getProgressStatusVariant,
    getListStatusVariant,
  };
}
