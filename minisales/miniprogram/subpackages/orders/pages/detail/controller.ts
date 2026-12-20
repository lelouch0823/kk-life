import type { SalesOrderDetail, UpdateSalesOrderPayload } from '../../../../services/sales/orders';
import type { AddBagInput } from '../../../../stores/preorder-bag';
import { type ManualOrderFormState, validateDeadline } from '../create/controller';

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
        series: l.series || '',
        category: l.category || '',
        sku: l.sku,
        specLabel: l.specSummary,
        imageRaw: l.snapshotImageRaw ?? l.snapshotImageUrl ?? '',
        quantity: l.quantity,
        remark: l.remark,
        availableQuantity: l.currentAvailableStock ?? l.stockSnapshot ?? 0,
        replenishmentQuantity: l.replenishmentQuantity,
        unavailable: Boolean(l.variantStatus && l.variantStatus !== 'active'),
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
      unitPrice:
        detail.unitPrice !== null && detail.unitPrice !== undefined
          ? String(detail.unitPrice)
          : '',
      remark: detail.remark,
    },
  };
}

export interface OrderEditDraft {
  reason: string;
  name: string;
  brand: string;
  series: string;
  sku: string;
  color: string;
  size: string;
  material: string;
  quantity: number;
  unitPrice: string;
  deadline: string;
  remark: string;
}

export function createOrderEditDraft(detail: SalesOrderDetail): OrderEditDraft {
  const isReopen = detail.status === 'rejected' || detail.status === 'void';
  return {
    reason: isReopen ? '销售端修正信息重新提交审核' : '销售端补充修正订单信息',
    name: detail.name || '',
    brand: detail.brand || '',
    series: detail.series || '',
    sku: detail.sku || '',
    color: detail.color || '',
    size: detail.size || '',
    material: detail.material || '',
    quantity: Math.max(1, Number(detail.quantity || 1)),
    unitPrice:
      detail.unitPrice !== null && detail.unitPrice !== undefined ? String(detail.unitPrice) : '',
    deadline: detail.deadline || '',
    remark: detail.remark || '',
  };
}

export function buildOrderUpdatePayload(
  detail: SalesOrderDetail,
  draft: OrderEditDraft
): { ok: boolean; payload?: UpdateSalesOrderPayload; error?: string } {
  if (!detail.canEdit) {
    return { ok: false, error: '当前订单状态不支持修改' };
  }

  const reason = String(draft.reason || '').trim();
  if (!reason) {
    return { ok: false, error: '请填写修改原因或重提说明' };
  }

  const deadline = String(draft.deadline || '').trim();
  if (deadline && deadline !== detail.deadline) {
    const deadlineErr = validateDeadline(deadline);
    if (deadlineErr) return { ok: false, error: deadlineErr };
  }

  // 多商品订单严守后端红线：仅提交整单交期与备注（及重开状态），不覆盖单行商品/数量/单价
  if (detail.isMultiLine) {
    return {
      ok: true,
      payload: {
        reason: reason.slice(0, 500),
        updates: {
          deadline,
          remark: String(draft.remark || '').trim().slice(0, 1000),
        },
      },
    };
  }

  const qty = Math.max(1, Math.min(99999, Math.floor(Number(draft.quantity || 1))));
  const isBoundSingle = Boolean(detail.productId && detail.variantId);

  if (isBoundSingle) {
    return {
      ok: true,
      payload: {
        reason: reason.slice(0, 500),
        updates: {
          quantity: qty,
          deadline,
          remark: String(draft.remark || '').trim().slice(0, 1000),
        },
      },
    };
  }

  const cleanName = String(draft.name || '').trim();
  if (!cleanName) {
    return { ok: false, error: '商品名称不能为空' };
  }

  const cleanPrice = String(draft.unitPrice || '').trim();
  let unitPrice: number | null | undefined;
  if (cleanPrice) {
    if (!/^\d+(?:\.\d{1,2})?$/.test(cleanPrice)) {
      return { ok: false, error: '协商单价格式不正确（非负数字，最多两位小数）' };
    }
    unitPrice = Number(cleanPrice);
  } else if (detail.unitPrice !== null && detail.unitPrice !== undefined) {
    unitPrice = null;
  }

  return {
    ok: true,
    payload: {
      reason: reason.slice(0, 500),
      updates: {
        name: cleanName.slice(0, 200),
        brand: String(draft.brand || '').trim().slice(0, 100),
        series: String(draft.series || '').trim().slice(0, 100),
        sku: String(draft.sku || '').trim().slice(0, 100),
        color: String(draft.color || '').trim().slice(0, 50),
        size: String(draft.size || '').trim().slice(0, 50),
        material: String(draft.material || '').trim().slice(0, 100),
        quantity: qty,
        ...(unitPrice !== undefined ? { unitPrice } : {}),
        deadline,
        remark: String(draft.remark || '').trim().slice(0, 1000),
      },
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
