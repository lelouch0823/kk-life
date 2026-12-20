import type {
  CreateOrderLinePayload,
  CreateSalesOrderPayload,
  UploadedFileItem,
} from '../../../../services/sales/orders';
import type { PreorderBagItem } from '../../../../stores/preorder-bag';
import { getTodayDateStr } from '../../../../utils/editorial';

export interface ManualOrderFormState {
  name: string;
  brand: string;
  series: string;
  category: string;
  sku: string;
  size: string;
  color: string;
  material: string;
  quantity: number;
  unitPrice: string;
  price: number | null;
  currency: string;
  deadline: string;
  remark: string;
  productId: string | null;
  variantId: string | null;
  specLabel: string;
  imageRaw: string;
  imageUrl: string;
  stockSnapshot: number | null;
  replenishmentQuantity: number;
}

let pendingManualPrefill: Partial<ManualOrderFormState> | null = null;

export function setPendingOrderPrefill(prefill: Partial<ManualOrderFormState> | null): void {
  pendingManualPrefill = prefill ? { ...prefill } : null;
}

export function consumePendingOrderPrefill(): Partial<ManualOrderFormState> | null {
  const value = pendingManualPrefill;
  pendingManualPrefill = null;
  return value;
}

export function createEmptyManualForm(): ManualOrderFormState {
  return {
    name: '',
    brand: '',
    series: '',
    category: '',
    sku: '',
    size: '',
    color: '',
    material: '',
    quantity: 1,
    unitPrice: '',
    price: null,
    currency: 'CNY',
    deadline: '',
    remark: '',
    productId: null,
    variantId: null,
    specLabel: '',
    imageRaw: '',
    imageUrl: '',
    stockSnapshot: null,
    replenishmentQuantity: 0,
  };
}

export function validateDeadline(deadline: string): string | null {
  const clean = deadline.trim();
  if (!clean) return null;
  const today = getTodayDateStr();
  if (clean < today) {
    return '期望到货日期不能早于今天';
  }
  return null;
}

export function buildBagOrderPayload(params: {
  bagItems: PreorderBagItem[];
  deadline: string;
  remark: string;
  storeId: string | null;
  fileIds: string[];
}): { ok: boolean; payload?: CreateSalesOrderPayload; error?: string } {
  const active = params.bagItems.filter((item) => !item.unavailable);
  if (active.length === 0) {
    return { ok: false, error: '预订袋中暂无可提交的在售商品' };
  }

  const deadlineErr = validateDeadline(params.deadline);
  if (deadlineErr) return { ok: false, error: deadlineErr };

  // 后端契约红线：绑定 variantId 的行严禁传 unitPrice（否则 400）
  const lines: CreateOrderLinePayload[] = active.map((item) => ({
    name: item.name,
    brand: item.brand,
    series: item.series,
    category: item.category,
    sku: item.sku,
    size: item.specLabel,
    remark: item.remark,
    deadline: params.deadline.trim(),
    quantity: Math.max(1, Math.min(99999, Math.floor(item.quantity))),
    productId: item.productId,
    variantId: item.variantId,
    stockSnapshot: item.availableQuantity,
  }));

  return {
    ok: true,
    payload: {
      storeId: params.storeId || undefined,
      deadline: params.deadline.trim(),
      remark: params.remark.trim(),
      fileIds: params.fileIds,
      lines,
    },
  };
}

export function buildSingleOrderPayload(params: {
  form: ManualOrderFormState;
  storeId: string | null;
  uploadedFiles: UploadedFileItem[];
  pendingLocalCount: number;
}): { ok: boolean; payload?: CreateSalesOrderPayload; error?: string } {
  const { form } = params;
  const isBound = Boolean(form.productId && form.variantId);

  if (!form.name.trim()) {
    return { ok: false, error: '请填写商品名称或先绑定商品规格' };
  }

  if (!isBound && params.uploadedFiles.length === 0 && params.pendingLocalCount === 0) {
    return { ok: false, error: '自由手工建单至少上传 1 张商品参考图' };
  }

  const deadlineErr = validateDeadline(form.deadline);
  if (deadlineErr) return { ok: false, error: deadlineErr };

  let parsedUnitPrice: number | undefined;
  const cleanUnitPrice = String(form.unitPrice || '').trim();
  if (!isBound && cleanUnitPrice) {
    if (!/^\d+(?:\.\d{1,2})?$/.test(cleanUnitPrice)) {
      return { ok: false, error: '协商单价格式不正确，请输入非负数字（最多两位小数）' };
    }
    parsedUnitPrice = Number(cleanUnitPrice);
  }

  const qty = Math.max(1, Math.min(99999, Math.floor(Number(form.quantity || 1))));
  const fileIds = params.uploadedFiles.map((f) => f.id).filter(Boolean);

  return {
    ok: true,
    payload: {
      storeId: params.storeId || undefined,
      name: form.name.trim(),
      brand: form.brand.trim(),
      series: form.series.trim(),
      category: form.category.trim(),
      sku: form.sku.trim(),
      size: form.size.trim(),
      color: form.color.trim(),
      material: form.material.trim(),
      remark: form.remark.trim(),
      deadline: form.deadline.trim(),
      quantity: qty,
      ...(!isBound && parsedUnitPrice !== undefined ? { unitPrice: parsedUnitPrice } : {}),
      productId: isBound ? form.productId : null,
      variantId: isBound ? form.variantId : null,
      stockSnapshot: isBound ? form.stockSnapshot : null,
      fileIds,
    },
  };
}
