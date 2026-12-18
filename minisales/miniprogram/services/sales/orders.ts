import { API_ENDPOINTS } from '../../config/api';
import { httpRequest, httpUpload, type PaginationMeta } from '../http/client';
import { resolveMediaUrl } from '../media/index';
import {
  formatDateTime,
  formatRelativeTime,
  resolveDeliveryStatus,
  resolveOrderStatus,
  resolveProcurementStatus,
  type StatusMeta,
} from '../../utils/editorial';

export interface OrderLinePreview {
  id: string;
  name: string;
  sku: string;
  spec: string;
  quantity: number;
  productId: string | null;
  variantId: string | null;
  stockSnapshot: number | null;
  currentAvailableStock: number | null;
  replenishmentQuantity: number;
}

export interface SalesOrderListItem {
  id: string;
  orderNo: string;
  productName: string;
  brand: string;
  sku: string;
  status: string;
  statusMeta: StatusMeta;
  procurementMeta: StatusMeta | null;
  deliveryMeta: StatusMeta | null;
  hasNewFeedback: boolean;
  mainImage: string;
  mainImageUrl: string;
  createdAt: number;
  createdAtLabel: string;
  updatedAt: number;
  productId: string | null;
  variantId: string | null;
  quantity: number;
  lineCount: number;
  totalQuantity: number;
  summaryText: string;
  specSubtitle: string;
  customerName: string;
  linePreviews: OrderLinePreview[];
}

export interface SalesOrderLineDetail {
  id: string;
  name: string;
  brand: string;
  sku: string;
  specSummary: string;
  quantity: number;
  productId: string | null;
  variantId: string | null;
  stockSnapshot: number | null;
  currentAvailableStock: number | null;
  replenishmentQuantity: number;
  orderedQty: number;
  purchasedQty: number;
  receivedQty: number;
  shippedQty: number;
  cancelledQty: number;
  reservedQty: number;
  returnedQty: number;
  snapshotImageUrl: string;
  remark: string;
}

export interface SalesOrderFile {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
  url: string;
  resolvedUrl: string;
  isImage: boolean;
}

export interface FieldChangeDiff {
  field: string;
  oldValue: string;
  newValue: string;
}

export interface SalesOrderTimelineItem {
  id: string;
  actionType: string;
  actorName: string;
  actorType: string;
  comment: string;
  reason: string;
  createdAt: number;
  timeText: string;
  changes: FieldChangeDiff[];
}

export interface SalesOrderShipment {
  id: string;
  carrier: string;
  trackingNo: string;
  status: string;
  shippedAt: string;
  totalQuantity: number;
  remark: string;
}

export interface SalesOrderReturn {
  id: string;
  returnNo: string;
  status: string;
  reason: string;
  createdAt: string;
  totalQuantity: number;
}

export interface SalesOrderDetail {
  id: string;
  orderNo: string;
  status: string;
  statusMeta: StatusMeta;
  procurementMeta: StatusMeta | null;
  deliveryMeta: StatusMeta | null;
  canVoid: boolean;
  name: string;
  brand: string;
  series: string;
  category: string;
  sku: string;
  size: string;
  color: string;
  material: string;
  remark: string;
  deadline: string;
  quantity: number;
  totalQuantity: number;
  lineCount: number;
  productId: string | null;
  variantId: string | null;
  storeName: string;
  customer: { name: string; phone: string; company: string } | null;
  createdAt: number;
  createdAtText: string;
  updatedAt: number;
  deliveryNote: string;
  logisticsCarrier: string;
  logisticsTrackingNo: string;
  lines: SalesOrderLineDetail[];
  files: SalesOrderFile[];
  timeline: SalesOrderTimelineItem[];
  shipments: SalesOrderShipment[];
  returns: SalesOrderReturn[];
  fieldUpdateHistory: Array<{
    actorName: string;
    timeText: string;
    reason: string;
    changes: FieldChangeDiff[];
  }>;
}

export interface CreateOrderLinePayload {
  name: string;
  brand?: string;
  category?: string;
  series?: string;
  sku?: string;
  size?: string;
  color?: string;
  material?: string;
  remark?: string;
  deadline?: string;
  quantity: number;
  unitPrice?: number | null;
  productId?: string | null;
  variantId?: string | null;
  stockSnapshot?: number | null;
}

export interface CreateSalesOrderPayload {
  storeId?: string | null;
  name?: string;
  brand?: string;
  category?: string;
  series?: string;
  sku?: string;
  size?: string;
  color?: string;
  material?: string;
  remark?: string;
  deadline?: string;
  quantity?: number;
  unitPrice?: number | null;
  productId?: string | null;
  variantId?: string | null;
  stockSnapshot?: number | null;
  fileIds?: string[];
  lines?: CreateOrderLinePayload[];
}

export interface UploadedFileItem {
  id: string;
  storageKey: string;
  name: string;
  size: number;
  type: string;
  url: string;
  resolvedUrl: string;
  instantUpload: boolean;
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function parseNumOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function parseObject(v: unknown): Record<string, unknown> {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
  if (typeof v === 'string' && v.trim().startsWith('{')) {
    try {
      const p = JSON.parse(v);
      if (p && typeof p === 'object' && !Array.isArray(p)) return p as Record<string, unknown>;
    } catch {
      // ignore
    }
  }
  return {};
}

export function normalizeOrderListItem(raw: unknown): SalesOrderListItem {
  const r = asRecord(raw);
  const status = String(r.status || 'pending');
  const lineCount = Math.max(1, Number(r.lineCount ?? r.line_count ?? 1) || 1);
  const quantity = Math.max(1, Number(r.quantity ?? 1) || 1);
  const totalQuantity = Math.max(quantity, Number(r.totalQuantity ?? r.total_quantity ?? quantity) || quantity);
  const linePreviewsRaw = Array.isArray(r.linePreviews) ? r.linePreviews : [];
  const linePreviews: OrderLinePreview[] = linePreviewsRaw.map((lp) => {
    const lr = asRecord(lp);
    return {
      id: String(lr.id || ''),
      name: String(lr.name || ''),
      sku: String(lr.sku || ''),
      spec: String(lr.spec || lr.specSummary || ''),
      quantity: Math.max(1, Number(lr.quantity || 1)),
      productId: lr.productId ? String(lr.productId) : null,
      variantId: lr.variantId ? String(lr.variantId) : null,
      stockSnapshot: parseNumOrNull(lr.stockSnapshot),
      currentAvailableStock: parseNumOrNull(lr.currentAvailableStock),
      replenishmentQuantity: Number(lr.replenishmentQuantity || 0) || 0,
    };
  });

  const mainImage = String(r.mainImage || r.main_image || '').trim();
  const summaryText =
    lineCount > 1 ? `共 ${lineCount} 款 · 预订 ${totalQuantity} 件` : `预订 ${totalQuantity} 件`;

  const subtitleParts: string[] = [];
  if (r.brand) subtitleParts.push(String(r.brand));
  if (r.sku) subtitleParts.push(String(r.sku));
  if (linePreviews[0]?.spec) subtitleParts.push(linePreviews[0].spec);
  const snap = parseNumOrNull(r.primaryStockSnapshot);
  if (snap !== null) subtitleParts.push(`下单时现货 ${snap}`);

  const cust = asRecord(r.customer);
  const customerName = String(cust.name || r.customerName || '').trim();
  const createdAt = Number(r.createdAt || r.created_at || 0) || 0;

  return {
    id: String(r.id || ''),
    orderNo: String(r.orderNo || r.order_no || ''),
    productName: String(r.productName || r.product_name || r.name || '未命名预订单'),
    brand: String(r.brand || ''),
    sku: String(r.sku || ''),
    status,
    statusMeta: resolveOrderStatus(status),
    procurementMeta: resolveProcurementStatus(
      String(r.procurementStatus || r.procurement_status || '')
    ),
    deliveryMeta: resolveDeliveryStatus(String(r.deliveryStatus || r.delivery_status || '')),
    hasNewFeedback: Boolean(r.hasNewFeedback ?? r.unreadBySales ?? r.unread_by_sales),
    mainImage,
    mainImageUrl: resolveMediaUrl(mainImage),
    createdAt,
    createdAtLabel: formatRelativeTime(createdAt),
    updatedAt: Number(r.updatedAt || r.updated_at || createdAt) || 0,
    productId: r.productId ? String(r.productId) : null,
    variantId: r.variantId ? String(r.variantId) : null,
    quantity,
    lineCount,
    totalQuantity,
    summaryText,
    specSubtitle: subtitleParts.join(' · '),
    customerName,
    linePreviews,
  };
}

const FIELD_LABELS: Record<string, string> = {
  name: '商品名称',
  brand: '品牌',
  series: '系列',
  category: '分类',
  sku: 'SKU',
  size: '尺码',
  color: '颜色',
  material: '材质',
  quantity: '预订数量',
  deadline: '期望交期',
  remark: '备注',
};

export function normalizeOrderDetail(raw: unknown): SalesOrderDetail {
  const r = asRecord(raw);
  const currentData = parseObject(r.currentData ?? r.current_data);
  const originalData = parseObject(r.originalData ?? r.original_data);
  const merged = { ...originalData, ...currentData, ...r };

  const status = String(r.status || 'pending');
  const linesRaw = Array.isArray(r.lines) ? r.lines : [];
  const lines: SalesOrderLineDetail[] = linesRaw.map((l) => {
    const lr = asRecord(l);
    const snapImg = String(lr.snapshotImageUrl || lr.snapshot_image_url || lr.image || '').trim();
    const qty = Math.max(1, Number(lr.quantity ?? lr.orderedQuantity ?? 1) || 1);
    return {
      id: String(lr.id || ''),
      name: String(lr.name || lr.productName || lr.product_name || '未命名商品'),
      brand: String(lr.brand || ''),
      sku: String(lr.sku || ''),
      specSummary: String(lr.specSummary || lr.spec_summary || lr.spec || ''),
      quantity: qty,
      productId: lr.productId || lr.product_id ? String(lr.productId || lr.product_id) : null,
      variantId: lr.variantId || lr.variant_id ? String(lr.variantId || lr.variant_id) : null,
      stockSnapshot: parseNumOrNull(lr.stockSnapshot ?? lr.stock_snapshot),
      currentAvailableStock: parseNumOrNull(
        lr.currentAvailableStock ?? lr.current_available_stock
      ),
      replenishmentQuantity: Number(lr.replenishmentQuantity ?? lr.replenishment_quantity ?? 0) || 0,
      orderedQty: Number(lr.orderedQty ?? lr.quantity ?? qty) || qty,
      purchasedQty: Number(lr.purchasedQty ?? lr.purchased_quantity ?? 0) || 0,
      receivedQty: Number(lr.receivedQty ?? lr.received_quantity ?? 0) || 0,
      shippedQty: Number(lr.shippedQty ?? lr.shipped_quantity ?? 0) || 0,
      cancelledQty: Number(lr.cancelledQty ?? lr.cancelled_quantity ?? 0) || 0,
      reservedQty: Number(lr.reservedQty ?? lr.reserved_quantity ?? 0) || 0,
      returnedQty: Number(lr.returnedQty ?? lr.returned_quantity ?? 0) || 0,
      snapshotImageUrl: resolveMediaUrl(snapImg),
      remark: String(lr.remark || ''),
    };
  });

  const filesRaw = Array.isArray(r.files) ? r.files : [];
  const files: SalesOrderFile[] = filesRaw.map((f) => {
    const fr = asRecord(f);
    const url = String(fr.url || (fr.storageKey ? `/file/${fr.storageKey}` : '')).trim();
    const mimeType = String(fr.mimeType || fr.mime_type || '');
    return {
      id: String(fr.id || ''),
      filename: String(fr.filename || fr.name || '附件'),
      mimeType,
      size: Number(fr.size || 0),
      url,
      resolvedUrl: resolveMediaUrl(url),
      isImage: mimeType.startsWith('image/') || /\.(jpg|jpeg|png|webp|gif|heic)$/i.test(String(fr.filename || '')),
    };
  });

  const timelineRaw = Array.isArray(r.timeline) ? r.timeline : [];
  const fieldUpdateHistory: SalesOrderDetail['fieldUpdateHistory'] = [];

  const timeline: SalesOrderTimelineItem[] = timelineRaw.map((t) => {
    const tr = asRecord(t);
    const actionType = String(tr.actionType || tr.action_type || '');
    const createdAt = Number(tr.createdAt || tr.created_at || 0) || 0;
    const timeText = formatDateTime(createdAt);
    const actorName = String(tr.actorName || tr.actor_name || '系统');
    const reason = String(tr.reason || '');
    const comment = String(tr.comment || '');
    const oldValObj = parseObject(tr.oldValue ?? tr.old_value);
    const newValObj = parseObject(tr.newValue ?? tr.new_value);

    const changes: FieldChangeDiff[] = [];
    if (actionType === 'field_updated') {
      const keys = new Set([...Object.keys(oldValObj), ...Object.keys(newValObj)]);
      for (const k of keys) {
        const before = oldValObj[k] === undefined || oldValObj[k] === null ? '—' : String(oldValObj[k]);
        const after = newValObj[k] === undefined || newValObj[k] === null ? '—' : String(newValObj[k]);
        if (before !== after) {
          changes.push({ field: FIELD_LABELS[k] || k, oldValue: before, newValue: after });
        }
      }
      if (changes.length > 0 || reason) {
        fieldUpdateHistory.push({ actorName, timeText, reason, changes });
      }
    }

    return {
      id: String(tr.id || `${createdAt}-${actionType}`),
      actionType,
      actorName,
      actorType: String(tr.actorType || tr.actor_type || ''),
      comment,
      reason,
      createdAt,
      timeText,
      changes,
    };
  });

  const shipmentsRaw = Array.isArray(r.shipments) ? r.shipments : [];
  const shipments: SalesOrderShipment[] = shipmentsRaw.map((s) => {
    const sr = asRecord(s);
    return {
      id: String(sr.id || ''),
      carrier: String(sr.carrier || sr.logisticsCarrier || '物流配送'),
      trackingNo: String(sr.trackingNo || sr.tracking_no || ''),
      status: String(sr.status || ''),
      shippedAt: formatDateTime(Number(sr.shippedAt || sr.shipped_at || sr.createdAt || 0)),
      totalQuantity: Number(sr.totalQuantity || sr.total_quantity || sr.quantity || 0),
      remark: String(sr.remark || sr.note || ''),
    };
  });

  const returnsRaw = Array.isArray(r.returns) ? r.returns : [];
  const returns: SalesOrderReturn[] = returnsRaw.map((ret) => {
    const rr = asRecord(ret);
    return {
      id: String(rr.id || ''),
      returnNo: String(rr.returnNo || rr.return_no || rr.id || ''),
      status: String(rr.status || ''),
      reason: String(rr.reason || ''),
      createdAt: formatDateTime(Number(rr.createdAt || rr.created_at || 0)),
      totalQuantity: Number(rr.totalQuantity || rr.total_quantity || rr.quantity || 0),
    };
  });

  const cust = asRecord(r.customer);
  const customer =
    cust.name || cust.phone || cust.company
      ? {
          name: String(cust.name || ''),
          phone: String(cust.phone || ''),
          company: String(cust.company || ''),
        }
      : null;

  const totalQtyFromLines = lines.reduce((sum, l) => sum + l.quantity, 0);
  const quantity = Math.max(1, Number(merged.quantity || totalQtyFromLines || 1));
  const createdAt = Number(r.createdAt || r.created_at || 0) || 0;
  const logistics = parseObject(r.logistics);

  return {
    id: String(r.id || ''),
    orderNo: String(r.orderNo || r.order_no || ''),
    status,
    statusMeta: resolveOrderStatus(status),
    procurementMeta: resolveProcurementStatus(
      String(r.procurementStatus || r.procurement_status || '')
    ),
    deliveryMeta: resolveDeliveryStatus(String(r.deliveryStatus || r.delivery_status || '')),
    canVoid: status === 'pending',
    name: String(merged.name || merged.productName || lines[0]?.name || '未命名预订单'),
    brand: String(merged.brand || lines[0]?.brand || ''),
    series: String(merged.series || ''),
    category: String(merged.category || ''),
    sku: String(merged.sku || lines[0]?.sku || ''),
    size: String(merged.size || ''),
    color: String(merged.color || ''),
    material: String(merged.material || ''),
    remark: String(merged.remark || ''),
    deadline: String(merged.deadline || ''),
    quantity,
    totalQuantity: totalQtyFromLines > 0 ? totalQtyFromLines : quantity,
    lineCount: Math.max(1, lines.length),
    productId: merged.productId || merged.product_id ? String(merged.productId || merged.product_id) : null,
    variantId: merged.variantId || merged.variant_id ? String(merged.variantId || merged.variant_id) : null,
    storeName: String(r.storeName || r.store_name || ''),
    customer,
    createdAt,
    createdAtText: formatDateTime(createdAt),
    updatedAt: Number(r.updatedAt || r.updated_at || createdAt) || 0,
    deliveryNote: String(r.deliveryNote || r.delivery_note || ''),
    logisticsCarrier: String(logistics.carrier || r.logisticsCarrier || ''),
    logisticsTrackingNo: String(logistics.trackingNo || r.trackingNo || ''),
    lines,
    files,
    timeline,
    shipments,
    returns,
    fieldUpdateHistory,
  };
}

export async function fetchSalesOrders(params: {
  page?: number;
  limit?: number;
  status?: string;
  search?: string;
}): Promise<{
  ok: boolean;
  items: SalesOrderListItem[];
  pagination: PaginationMeta;
  error: string | null;
}> {
  const res = await httpRequest<unknown[]>({
    path: API_ENDPOINTS.salesOrders,
    method: 'GET',
    query: {
      page: params.page ?? 1,
      limit: params.limit ?? 20,
      status: params.status && params.status !== 'all' ? params.status : undefined,
      search: params.search?.trim() || undefined,
    },
  });

  if (!res.ok) {
    return {
      ok: false,
      items: [],
      pagination: { page: params.page ?? 1, limit: params.limit ?? 20, total: 0, totalPages: 1 },
      error: res.error || '订单列表加载失败',
    };
  }

  const rawItems = Array.isArray(res.data) ? res.data : [];
  return {
    ok: true,
    items: rawItems.map(normalizeOrderListItem),
    pagination: res.pagination || {
      page: params.page ?? 1,
      limit: params.limit ?? 20,
      total: rawItems.length,
      totalPages: 1,
    },
    error: null,
  };
}

export async function fetchSalesOrderDetail(id: string): Promise<{
  ok: boolean;
  data: SalesOrderDetail | null;
  error: string | null;
}> {
  const res = await httpRequest<Record<string, unknown>>({
    path: API_ENDPOINTS.salesOrderById(id),
    method: 'GET',
  });
  if (!res.ok || !res.data) {
    return { ok: false, data: null, error: res.error || '订单详情加载失败' };
  }
  return { ok: true, data: normalizeOrderDetail(res.data), error: null };
}

export async function createSalesOrder(
  payload: CreateSalesOrderPayload,
  idempotencyKey: string
): Promise<{
  ok: boolean;
  status: number;
  data: { id: string; orderNo: string } | null;
  error: string | null;
}> {
  const res = await httpRequest<{ id: string; orderNo: string }>({
    path: API_ENDPOINTS.salesOrders,
    method: 'POST',
    data: payload,
    idempotencyKey,
  });
  return {
    ok: res.ok && Boolean(res.data?.id),
    status: res.status,
    data: res.data,
    error: res.error,
  };
}

export async function markSalesOrderRead(id: string): Promise<{ ok: boolean; error: string | null }> {
  // 使用后端兼容别名 POST /:id/read，规避微信小程序 wx.request 不支持 PATCH
  const res = await httpRequest({
    path: API_ENDPOINTS.salesOrderRead(id),
    method: 'POST',
  });
  return { ok: res.ok, error: res.error };
}

export async function voidSalesOrder(id: string): Promise<{ ok: boolean; error: string | null }> {
  const res = await httpRequest({
    path: API_ENDPOINTS.salesOrderById(id),
    method: 'DELETE',
  });
  return { ok: res.ok, error: res.error };
}

export async function addSalesOrderComment(
  id: string,
  comment: string
): Promise<{ ok: boolean; error: string | null }> {
  const res = await httpRequest({
    path: API_ENDPOINTS.salesOrderComment(id),
    method: 'POST',
    data: { comment },
  });
  return { ok: res.ok, error: res.error };
}

export async function uploadSalesAttachment(
  filePath: string,
  options: { orderId?: string } = {}
): Promise<{ ok: boolean; data: UploadedFileItem | null; error: string | null }> {
  // 后端 POST /api/sales/upload 从 URL query 读取 orderId，multipart 文件字段固定为 file
  const res = await httpUpload<Record<string, unknown>>({
    path: API_ENDPOINTS.salesUpload,
    filePath,
    name: 'file',
    query: options.orderId ? { orderId: options.orderId } : undefined,
  });

  if (!res.ok || !res.data) {
    return { ok: false, data: null, error: res.error || '文件上传失败' };
  }

  const d = res.data;
  const url = String(d.url || (d.storageKey ? `/file/${d.storageKey}` : ''));
  return {
    ok: true,
    data: {
      id: String(d.id || ''),
      storageKey: String(d.storageKey || d.storage_key || ''),
      name: String(d.name || '附件'),
      size: Number(d.size || 0),
      type: String(d.type || ''),
      url,
      resolvedUrl: resolveMediaUrl(url),
      instantUpload: Boolean(d.instantUpload),
    },
    error: null,
  };
}
