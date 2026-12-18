import type { SalesOrderDetail } from '../../../../services/sales/orders';
import type { AddBagInput } from '../../../../stores/preorder-bag';
import type { ManualOrderFormState } from '../create/controller';

export interface WorkflowStepView {
  key: string;
  label: string;
  state: 'done' | 'current' | 'todo';
}

const STEP_ORDER = ['pending', 'confirmed', 'production', 'fulfilled'] as const;
const STEP_LABELS: Record<(typeof STEP_ORDER)[number], string> = {
  pending: '待审核',
  confirmed: '已确认',
  production: '备货中',
  fulfilled: '已完成',
};

export function buildWorkflowProgress(status: string): {
  terminated: boolean;
  terminatedTone: 'danger' | 'neutral';
  terminatedTitle: string;
  steps: WorkflowStepView[];
} {
  const normalized = status.toLowerCase();
  if (normalized === 'rejected') {
    return {
      terminated: true,
      terminatedTone: 'danger',
      terminatedTitle: '该预订单已被驳回，请查看下方留言或重新建单',
      steps: [],
    };
  }
  if (normalized === 'void' || normalized === 'cancelled') {
    return {
      terminated: true,
      terminatedTone: 'neutral',
      terminatedTitle: '该预订单已作废，流程已终止',
      steps: [],
    };
  }

  let currentIdx = 0;
  if (normalized === 'confirmed') currentIdx = 1;
  else if (normalized === 'production' || normalized === 'shipping') currentIdx = 2;
  else if (normalized === 'arrived' || normalized === 'fulfilled' || normalized === 'delivered') {
    currentIdx = 3;
  }

  const steps: WorkflowStepView[] = STEP_ORDER.map((key, idx) => ({
    key,
    label: STEP_LABELS[key],
    state: idx < currentIdx ? 'done' : idx === currentIdx ? 'current' : 'todo',
  }));

  return {
    terminated: false,
    terminatedTone: 'neutral',
    terminatedTitle: '',
    steps,
  };
}

export type DuplicatePlan =
  | { type: 'single_bound'; productId: string; variantId: string; qty: number }
  | { type: 'bag_multi'; entries: AddBagInput[] }
  | { type: 'manual_prefill'; prefill: Partial<ManualOrderFormState> };

export function buildDuplicateOrderPlan(detail: SalesOrderDetail): DuplicatePlan {
  const boundLines = detail.lines.filter((l) => l.productId && l.variantId);

  if (boundLines.length > 1) {
    return {
      type: 'bag_multi',
      entries: boundLines.map((l) => ({
        productId: l.productId!,
        variantId: l.variantId!,
        name: l.name,
        brand: l.brand,
        sku: l.sku,
        specLabel: l.specSummary,
        imageRaw: l.snapshotImageUrl,
        quantity: l.quantity,
        remark: l.remark,
        availableQuantity: l.currentAvailableStock ?? l.stockSnapshot ?? 0,
        replenishmentQuantity: l.replenishmentQuantity,
      })),
    };
  }

  if (boundLines.length === 1) {
    return {
      type: 'single_bound',
      productId: boundLines[0].productId!,
      variantId: boundLines[0].variantId!,
      qty: boundLines[0].quantity,
    };
  }

  if (detail.productId && detail.variantId) {
    return {
      type: 'single_bound',
      productId: detail.productId,
      variantId: detail.variantId,
      qty: detail.quantity,
    };
  }

  return {
    type: 'manual_prefill',
    prefill: {
      name: detail.name,
      brand: detail.brand,
      series: detail.series,
      category: detail.category,
      sku: detail.sku,
      size: detail.size,
      color: detail.color,
      material: detail.material,
      quantity: detail.quantity,
      remark: detail.remark,
    },
  };
}

const ACTION_LABELS: Record<string, string> = {
  created: '提交了预订单',
  status_changed: '更新了订单状态',
  comment: '发表了留言',
  commented: '发表了留言',
  field_updated: '修正了订单信息',
  voided: '作废了预订单',
  file_uploaded: '补充了参考附件',
  shipped: '登记了出货发货',
  delivered: '确认已送达',
};

export function resolveTimelineActionLabel(actionType: string): string {
  return ACTION_LABELS[actionType] || actionType || '进度动态';
}
