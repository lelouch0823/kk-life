import {
  toNonNegativeInt,
  getPurchaseOrderOrderedQty,
  getPurchaseOrderReceivedQty,
  getPurchaseOrderCancelledQty,
  getPurchaseOrderOutstandingQty,
  computePurchaseOrderRemainingReceivable,
  projectPurchaseOrderItemStatus,
  projectPurchaseOrderDisplayStatus,
  projectCompatibilityProcurementStatus,
} from '../../shared/utils/purchase-order-projection.js';

export {
  toNonNegativeInt,
  getPurchaseOrderOrderedQty,
  getPurchaseOrderReceivedQty,
  getPurchaseOrderCancelledQty,
  getPurchaseOrderOutstandingQty,
  computePurchaseOrderRemainingReceivable,
  projectPurchaseOrderItemStatus,
  projectPurchaseOrderDisplayStatus,
  projectCompatibilityProcurementStatus,
};

export interface ProgressStatusMeta {
  label: string;
  variant: string;
}

/**
 * 采购单主状态徽章语义变体单一真源（列表、详情摘要、统计筛选共用）
 */
export const getPurchaseOrderStatusVariant = (status: string): string => {
  switch (status) {
    case 'draft':
      return 'default';
    case 'ordered':
      return 'warning';
    case 'shipping':
      return 'primary';
    case 'arrived':
      return 'info';
    case 'completed':
      return 'success';
    case 'cancelled':
      return 'danger';
    default:
      return 'default';
  }
};

/**
 * 创建采购单到货进度状态映射工具（消除列表与详情 presentation 层重复映射）
 */
export const createProgressStatusHelpers = ({
  t,
}: {
  t: (key: string, fallback?: string) => string;
}) => {
  const getProgressStatusMeta = (status: string): ProgressStatusMeta => {
    const map: Record<string, ProgressStatusMeta> = {
      open: { label: t('purchaseOrder.progress.open', '待到货'), variant: 'warning' },
      partially_received: {
        label: t('purchaseOrder.progress.partiallyReceived', '部分到货'),
        variant: 'primary',
      },
      received: { label: t('purchaseOrder.progress.received', '已全部到货'), variant: 'success' },
      cancelled: { label: t('purchaseOrder.progress.cancelled', '已取消'), variant: 'danger' },
    };
    return map[status] || map.open;
  };

  const getProgressStatusLabel = (status: string): string => getProgressStatusMeta(status).label;
  const getProgressStatusVariant = (status: string): string =>
    getProgressStatusMeta(status).variant;

  return {
    getProgressStatusMeta,
    getProgressStatusLabel,
    getProgressStatusVariant,
  };
};

/**
 * 创建收货进度摘要格式化器
 * 返回一个函数，将采购单记录格式化为 "已到 X / 待收 Y · 取消 Z" 形式
 */
export const createReceiptProgressSummaryBuilder =
  ({ t }: { t: (key: string, fallback?: string) => string }) =>
  (record: Record<string, unknown> = {}): string => {
    const ordered = getPurchaseOrderOrderedQty(record);
    const received = getPurchaseOrderReceivedQty(record);
    const cancelled = getPurchaseOrderCancelledQty(record);
    const outstanding = getPurchaseOrderOutstandingQty(record);

    const parts = [`${t('purchaseOrder.progress.receivedPrefix', '已到')} ${received} / ${ordered}`];
    if (cancelled > 0) {
      parts.push(`${t('purchaseOrder.progress.cancelledPrefix', '取消')} ${cancelled}`);
    }
    parts.push(`${t('purchaseOrder.progress.outstandingPrefix', '待收')} ${outstanding}`);
    return parts.join(' · ');
  };
