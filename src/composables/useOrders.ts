/**
 * 订单 API 调用封装
 * @module composables/useOrders
 */
import { ref } from 'vue';
import { useResource, type ApiResponse } from './useResource';
import { useAuth } from './useAuth';
import { registerSessionCleanup } from '@/utils/session-cleanup';
import { useToast } from './useToast';
import { useI18n } from './useI18n';
import { useSalesOrderApi } from '@/composables/sales/useSalesOrderApi';
import { API, SALES_ORDER_PAGE_SIZE } from '@/utils/constants';
import { handleApiError, extractErrorMessage } from '@/utils/api-helpers';
import { createIdempotencyKeyTracker } from '@/utils/idempotency';
import { isDefiniteClientRejection } from '@/composables/useDomainCommand';
import { useAppRefreshBus } from '@/composables/useAppRefreshBus';

// ============================================================
// 类型定义
// ============================================================

/** 订单行项目 */
interface OrderLine {
  id: string;
  orderId: string | null;
  productId: string | null;
  variantId: string | null;
  snapshotName: string;
  snapshotImage: string | null;
  orderedQuantity: number;
  procuredQuantity: number;
  receivedQuantity: number;
  reservedQuantity: number;
  shippedQuantity: number;
  returnedQuantity: number;
  cancelledQuantity: number;
  displayStatus: string;
  createdAt: number | null;
  updatedAt: number | null;
}

/** 客户信息 */
interface OrderCustomer {
  name: string;
  company: string | null;
  phone: string | null;
}

/** 订单详情 */
interface OrderDetail {
  id: string;
  orderNo: string;
  salespersonId: string | null;
  customerId: string | null;
  productId: string | null;
  variantId: string | null;
  customer: OrderCustomer | null;
  status: string;
  procurementStatus: string;
  displayStatus: string;
  fulfillmentStatus: string;
  deliveryStatus: string;
  deliveryConfirmedAt: number | null;
  deliveryConfirmedBy: string;
  deliveryNote: string;
  unreadByAdmin: boolean;
  unreadBySales: boolean;
  originalData: Record<string, unknown>;
  currentData: Record<string, unknown>;
  lines: OrderLine[];
  mainImage: string | null;
  mainImageBlurhash?: string;
  mainImageId?: string;
  quantity: number;
  createdAt: number | null;
  updatedAt: number | null;
  [key: string]: unknown;
}

/** 订单列表项 */
interface OrderListItem {
  id: string;
  orderNo: string;
  productName: string;
  brand: string;
  sku: string;
  status: string;
  procurementStatus: string;
  displayStatus: string;
  hasNewFeedback: boolean;
  mainImage: string | null;
  mainImageBlurhash?: string;
  createdAt: number | null;
  updatedAt: number | null;
  productId: string | null;
  variantId: string | null;
  quantity: number;
  canDeliver: boolean;
  canFulfillComplete: boolean;
  fulfillmentStatus: string;
  deliveryStatus: string;
  deliveryConfirmedAt: number | null;
  deliveryConfirmedBy: string;
  deliveryNote: string;
  [key: string]: unknown;
}

/** 销售员 */
interface Salesperson {
  id: string;
  name: string;
  store: string;
}

/** 订单列表 API 响应 */
interface OrderListResponse {
  success: boolean;
  data: OrderListItem[];
  salespersons?: Salesperson[];
  statuses?: string[];
  procurementStatuses?: string[];
  deliveryStatuses?: string[];
  pagination?: { page: number; limit: number; total: number; totalPages: number };
  message?: string;
}

/** 创建订单结果 */
interface CreateOrderResult {
  ok: boolean;
  error: string | null;
  data?: unknown;
}

// ============================================================
// 全局共享状态 (Single Source of Truth)
// ============================================================
const sharedResource = useResource<OrderListItem>(API.MANAGE_ORDERS);
const sharedSalesResource = useResource<OrderListItem>('/api/sales/__shared__/orders', {
  cache: false,
});
const salespersons = ref<Salesperson[]>([]);
// 后端 list 路由返回的是 ORDER_FILTER_STATUSES / ORDER_PROCUREMENT_STATUSES /
// ORDER_DELIVERY_STATUSES 纯字符串数组（此前误标为 {value,label} 对象数组，
// 导致 OrderBatchActions 按对象展开字符串产生全 undefined 的菜单项）
const statuses = ref<string[]>([]);
// F5：无限滚动超过 MAX_ITEMS 后最早的条目被移出列表——置位提示，
// 避免"页脚显示共 N 条、实际看不到"的静默截断被当成丢数据；
// 管理端与销售端分别维护，避免两套列表状态互相污染。
const manageListTruncated = ref(false);
const salesListTruncated = ref(false);
const procurementStatuses = ref<string[]>([]);
const deliveryStatuses = ref<string[]>([]);
let manageListRequestId = 0;
let salesListRequestId = 0;
const lineCommandIdem = createIdempotencyKeyTracker();
const inFlightLineCommands = new Set<string>();

registerSessionCleanup(() => {
  manageListRequestId += 1;
  salesListRequestId += 1;
  sharedResource.items.value = [];
  sharedSalesResource.items.value = [];
  salespersons.value = [];
  statuses.value = [];
  procurementStatuses.value = [];
  deliveryStatuses.value = [];
  manageListTruncated.value = false;
  salesListTruncated.value = false;
  lineCommandIdem.reset();
  inFlightLineCommands.clear();
});

export function useOrders() {
  const { authFetch } = useAuth();
  const salesOrderApi = useSalesOrderApi();
  const { addToast } = useToast();
  const { t } = useI18n();
  const { publishDomainRefresh } = useAppRefreshBus();

  // 使用共享资源
  const resource = sharedResource;
  const salesResource = sharedSalesResource;

  /**
   * 加载管理端订单列表（增强版，提取额外数据）
   * @param params - 查询参数
   * @param append - 是否追加到现有列表（用于无限滚动）
   */
  const loadOrders = async (params: Record<string, string | number | boolean> = {}, append: boolean = false): Promise<boolean> => {
    const requestId = ++manageListRequestId;
    // 复用 useResource 的状态管理，但自定义请求逻辑以获取 metadata
    // 取消之前的请求
    resource.abort();

    resource.loading.value = true;
    resource.error.value = null;
    resource.errorCode.value = null;

    const MAX_ITEMS = 200; // 限制列表最大长度，防止 OOM

    try {
      const query = new URLSearchParams({
        page: String(params.page || resource.pagination.page),
        limit: String(params.limit || resource.pagination.limit),
        ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])),
      });

      // 过滤空参数
      const cleanParams = new URLSearchParams();
      for (const [key, value] of query) {
        if (value !== 'undefined' && value !== 'null' && value !== '') {
          cleanParams.append(key, value);
        }
      }

      // 使用自定义 fetch 获取完整响应
      const res: OrderListResponse = await authFetch(`${API.MANAGE_ORDERS}?${cleanParams.toString()}`).then(r => r.json() as Promise<OrderListResponse>);
      if (requestId !== manageListRequestId) {
        return false;
      }

      if (res.success) {
        // 追加模式：合并新数据，限制最大长度
        if (append) {
          const combined = [...resource.items.value, ...res.data];
          if (combined.length > MAX_ITEMS) {
            // F5：截断 earliest 条目时置位提示——页脚 total 与可见条数
            // 不符会让用户以为更早的订单丢了；提示用户用搜索定位
            manageListTruncated.value = true;
            resource.items.value = combined.slice(-MAX_ITEMS);
          } else {
            resource.items.value = combined;
          }
        } else {
          // 替换模式：直接赋值
          resource.items.value = res.data;
          manageListTruncated.value = false;
        }

        // 每次加载均以服务端按当前门店作用域返回的 salespersons 为准，避免跨账号残留旧数据
        if (Array.isArray(res.salespersons)) {
          salespersons.value = res.salespersons;
        }
        if (res.statuses && statuses.value.length === 0) {
          statuses.value = res.statuses;
        }
        if (res.procurementStatuses && procurementStatuses.value.length === 0) {
          procurementStatuses.value = res.procurementStatuses;
        }
        if (res.deliveryStatuses && deliveryStatuses.value.length === 0) {
          deliveryStatuses.value = res.deliveryStatuses;
        }

        // Update pagination
        if (res.pagination) {
          Object.assign(resource.pagination, res.pagination);
        }

        // Ensure totalPages is valid
        if (resource.pagination.totalPages < 1) resource.pagination.totalPages = 1;

        // 页码越界回收：删除末页最后一条等场景会让当前页 > totalPages，
        // 列表空白且分页器无高亮页码。仅在"返回空页且页码越界"时回调
        // totalPages 页（数据非空说明页码仍有效，totalPages 可能只是滞后）。
        // 终止性：每层请求页严格递减且下限为 1，最多形成 page→1 的有界
        // 递归链；真实场景（筛选后空结果 totalPages=1）只回环一次
        if (
          !append &&
          res.pagination &&
          Array.isArray(res.data) &&
          res.data.length === 0
        ) {
          const requestedPage = Number(params.page || resource.pagination.page);
          const totalPages = Math.max(resource.pagination.totalPages, 1);
          if (requestedPage > totalPages) {
            return loadOrders({ ...params, page: totalPages }, append);
          }
        }

        return true;
      } else {
        resource.error.value = res.message || t('common.loadFailed');
        resource.errorCode.value = 'BUSINESS_ERROR';
        addToast({ message: resource.error.value, type: 'error' });
        return false;
      }
    } catch (e: unknown) {
      if (requestId !== manageListRequestId) {
        return false;
      }
      const err = e as Error & { status?: number };
      if (err.name === 'AbortError') return false;
      const { code, message } = handleApiError(e, { t, addToast, fallbackKey: 'common.networkError' });
      resource.errorCode.value = code;
      resource.error.value = message;
      return false;
    } finally {
      if (requestId === manageListRequestId) {
        resource.loading.value = false;
      }
    }
  };

  /**
   * 获取订单详情
   */
  const getOrder = async (id: string): Promise<OrderDetail | null> => {
    try {
      const res = await authFetch(API.MANAGE_ORDER_BY_ID(id)).then(r => r.json() as Promise<ApiResponse>);

      if (res.success) {
        return res.data as OrderDetail;
      } else {
        addToast({ message: res.message || '', type: 'error' });
        return null;
      }
    } catch (e: unknown) {
      addToast({ message: extractErrorMessage(e, t('common.networkError')), type: 'error' });
      return null;
    }
  };

  /**
   * 更新订单信息
   */
  const updateOrder = async (
    id: string,
    updates: Record<string, unknown>,
    reason?: string,
    fileIds?: string[],
    productId?: string | null,
    variantId?: string | null,
    expectedUpdatedAt?: number | null
  ): Promise<boolean> => {
    const idx = resource.items.value.findIndex(item => item.id === id);
    const oldItem = idx !== -1 ? { ...resource.items.value[idx] } : null;

    // 乐观更新
    if (idx !== -1) {
      resource.items.value[idx] = { ...resource.items.value[idx], ...updates };
    }

    try {
      const body: Record<string, unknown> = { updates, reason };
      if (fileIds) body.fileIds = fileIds;
      if (productId !== undefined) body.productId = productId;
      if (variantId !== undefined) body.variantId = variantId;
      // F12：优先使用调用方传入的读取时点 updatedAt 快照，未传时再回退列表缓存
      const resolvedExpectedUpdatedAt =
        expectedUpdatedAt !== undefined
          ? expectedUpdatedAt
          : ((oldItem as { updatedAt?: number | null } | null)?.updatedAt ?? null);
      if (resolvedExpectedUpdatedAt != null) body.expectedUpdatedAt = resolvedExpectedUpdatedAt;

      const res = await authFetch(API.MANAGE_ORDER_UPDATE(id), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }).then(r => r.json() as Promise<ApiResponse>);

      if (res.success) {
        const currentIdx = resource.items.value.findIndex(item => item.id === id);
        if (currentIdx !== -1 && res.data && typeof res.data === 'object') {
          // 合并服务端详情字段与列表既有派生字段（如 productName / salespersonName / store），避免整行覆写丢列
          resource.items.value[currentIdx] = {
            ...(oldItem || resource.items.value[currentIdx]),
            ...(res.data as Record<string, unknown>),
          } as OrderListItem;
        }
        publishDomainRefresh('orders', { action: 'order_update', orderId: id });
        addToast({ message: res.message || t('order.manage.editOrder'), type: 'success' });
        return true;
      } else {
        // 回滚
        const currentIdx = resource.items.value.findIndex(item => item.id === id);
        if (currentIdx !== -1 && oldItem) resource.items.value[currentIdx] = oldItem;
        addToast({ message: res.error || res.message || '', type: 'error' });
        return false;
      }
    } catch (e: unknown) {
      // 回滚
      const currentIdx = resource.items.value.findIndex(item => item.id === id);
      if (currentIdx !== -1 && oldItem) resource.items.value[currentIdx] = oldItem;
      addToast({ message: extractErrorMessage(e, t('common.networkError')), type: 'error' });
      return false;
    }
  };

  /**
   * 变更订单状态
   */
  const changeStatus = async (id: string, status: string, note: string = '', force: boolean = false): Promise<boolean> => {
    const idx = resource.items.value.findIndex(item => item.id === id);
    const oldItem = idx !== -1 ? { ...resource.items.value[idx] } : null;

    // 乐观更新
    if (idx !== -1) {
      resource.items.value[idx].status = status;
    }

    try {
      const res = await authFetch(API.MANAGE_ORDER_STATUS(id), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status, note, force: Boolean(force) }),
      }).then(r => r.json() as Promise<ApiResponse>);

      if (res.success) {
        addToast({ message: res.message || '', type: 'success' });
        // 状态迁移会联动派生字段（采购/交付徽章、canDeliver 等），
        // 仅改 status 会让行级徽章停留在旧值。静默回拉详情回写整行；
        // 失败不影响主流程，乐观值保持
        try {
          const detailRes = await authFetch(API.MANAGE_ORDER_BY_ID(id)).then(
            (r) => r.json() as Promise<ApiResponse>
          );
          if (detailRes?.success && detailRes.data) {
            const currentIdx = resource.items.value.findIndex((item) => item.id === id);
            if (currentIdx !== -1) {
              resource.items.value[currentIdx] = {
                ...resource.items.value[currentIdx],
                ...(detailRes.data as Record<string, unknown>),
              };
            }
          }
        } catch {
          /* 行级刷新失败：保持乐观值，翻页/刷新后会自然对齐 */
        }
        publishDomainRefresh('orders', { action: 'order_status_change', orderId: id, status });
        return true;
      } else {
        // 回滚
        if (idx !== -1 && oldItem) resource.items.value[idx] = oldItem;
        addToast({ message: res.error || res.message || '', type: 'error' });
        return false;
      }
    } catch (e: unknown) {
      // 回滚
      if (idx !== -1 && oldItem) resource.items.value[idx] = oldItem;
      addToast({ message: extractErrorMessage(e, t('common.networkError')), type: 'error' });
      return false;
    }
  };

  const runOrderLineCommand = async (
    path: string,
    payload: Record<string, unknown>,
    successMessage: string,
    idempotencyKey?: string
  ): Promise<boolean> => {
    if (inFlightLineCommands.has(path)) {
      return false;
    }
    inFlightLineCommands.add(path);
    const resolvedKey = lineCommandIdem.resolve({ path, payload }, idempotencyKey);
    try {
      const res = await authFetch(path, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': resolvedKey,
        },
        body: JSON.stringify(payload),
      }).then(r => r.json() as Promise<ApiResponse>);

      if (res.success) {
        lineCommandIdem.reset();
        publishDomainRefresh('orders', { action: 'order_line_command', path });
        addToast({ message: res.message || successMessage, type: 'success' });
        return true;
      }

      lineCommandIdem.reset();
      addToast({ message: res.error || res.message || t('common.operationFailed'), type: 'error' });
      return false;
    } catch (e: unknown) {
      if (isDefiniteClientRejection(e)) {
        lineCommandIdem.reset();
      }
      addToast({ message: extractErrorMessage(e, t('common.networkError')), type: 'error' });
      return false;
    } finally {
      inFlightLineCommands.delete(path);
    }
  };

  const reserveOrderLine = async (orderId: string, lineId: string, quantity: number): Promise<boolean> => runOrderLineCommand(
    API.MANAGE_ORDER_LINE_RESERVE(orderId, lineId),
    { quantity },
    t('order.detail.reserveSuccess', '预留成功')
  );

  const releaseOrderLine = async (orderId: string, lineId: string, quantity: number): Promise<boolean> => runOrderLineCommand(
    API.MANAGE_ORDER_LINE_RELEASE(orderId, lineId),
    { quantity },
    t('order.detail.releaseSuccess', '释放成功')
  );

  const shipOrderLine = async (orderId: string, lineId: string, quantity: number): Promise<boolean> => runOrderLineCommand(
    API.MANAGE_ORDER_LINE_SHIP(orderId, lineId),
    { quantity },
    t('order.detail.shipSuccess', '出货成功')
  );

  const unshipOrderLine = async (orderId: string, lineId: string, quantity: number): Promise<boolean> => runOrderLineCommand(
    API.MANAGE_ORDER_LINE_UNSHIP(orderId, lineId),
    { quantity },
    t('order.detail.unshipSuccess', '撤销出货成功')
  );

  const returnOrderLine = async (orderId: string, lineId: string, payload: number | { quantity: number; reason?: string; note?: string }): Promise<boolean> => {
    const normalizedPayload =
      typeof payload === 'number'
        ? { quantity: payload }
        : {
            quantity: Number(payload?.quantity || 0),
            reason: payload?.reason || '',
            note: payload?.note || '',
          };

    return runOrderLineCommand(
      API.MANAGE_ORDER_LINE_RETURN(orderId, lineId),
      normalizedPayload,
      t('order.detail.returnSuccess', '退回入库成功')
    );
  };

  const cancelOrderLineReturn = async (
    orderId: string,
    lineId: string,
    returnId: string
  ): Promise<boolean> =>
    runOrderLineCommand(
      `${API.MANAGE_ORDER_BY_ID(orderId)}/lines/${lineId}/returns/${returnId}/cancel`,
      {},
      t('order.detail.cancelReturnSuccess', '退货冲正成功')
    );

  const confirmOrderDelivery = async (orderId: string, note: string = ''): Promise<boolean> => {
    try {
      const res = await authFetch(API.MANAGE_ORDER_DELIVERY_CONFIRM(orderId), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ note }),
      }).then(r => r.json() as Promise<ApiResponse>);

      if (res.success) {
        publishDomainRefresh('orders', { action: 'order_delivery_confirm', orderId });
        addToast({
          message: res.message || t('order.detail.deliveryConfirmSuccess', '签收确认成功'),
          type: 'success',
        });
        return true;
      }

      addToast({ message: res.error || res.message || t('common.operationFailed'), type: 'error' });
      return false;
    } catch (e: unknown) {
      addToast({ message: extractErrorMessage(e, t('common.networkError')), type: 'error' });
      return false;
    }
  };

  /**
   * 添加管理员留言
   */
  const addComment = async (id: string, comment: string): Promise<boolean> => {
    // 留言通常不需要乐观更新，因为不直接显示在列表的主要列中
    try {
      const res = await authFetch(API.MANAGE_ORDER_COMMENT(id), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ comment }),
      }).then(r => r.json() as Promise<ApiResponse>);

      if (res.success) {
        publishDomainRefresh('orders', { action: 'order_comment', orderId: id });
        addToast({ message: res.message || '', type: 'success' });
        return true;
      } else {
        addToast({ message: res.error || res.message || '', type: 'error' });
        return false;
      }
    } catch (e: unknown) {
      addToast({ message: extractErrorMessage(e, t('common.networkError')), type: 'error' });
      return false;
    }
  };

  /**
   * 销售端: 验证并获取销售员信息（有状态双令牌 Cookie 鉴权）
   */
  const checkSalesAuth = async (): Promise<unknown> => {
    const result = await salesOrderApi.auth();
    return result.ok ? result.data : null;
  };

  /**
   * 销售端: 账号密码登录（双 HttpOnly Cookie）
   */
  const loginSales = async (
    username: string,
    password: string,
    turnstileToken?: string
  ): Promise<{ success: boolean; data?: unknown; message?: string }> => {
    const result = await salesOrderApi.login(username, password, turnstileToken);
    if (result.ok) {
      return { success: true, data: result.data };
    }
    return {
      success: false,
      message: result.error || t('order.portal.passwordError'),
    };
  };

  /**
   * 销售端: 退出当前设备会话
   */
  const logoutSales = async (): Promise<boolean> => {
    const result = await salesOrderApi.logout();
    salesResource.items.value = [];
    return result.ok;
  };

  /**
   * 销售端: 一键下线全部设备
   */
  const logoutAllSales = async (): Promise<boolean> => {
    const result = await salesOrderApi.logoutAll();
    salesResource.items.value = [];
    return result.ok;
  };

  /**
   * 销售端: 获取活跃设备列表
   */
  const listSalesSessions = async (): Promise<unknown[]> => {
    const result = await salesOrderApi.sessions();
    return result.ok && Array.isArray(result.data) ? result.data : [];
  };

  /**
   * 销售端: 远程下线指定设备
   */
  const revokeSalesSession = async (sid: string): Promise<{ ok: boolean; revokedSelf?: boolean }> => {
    const result = await salesOrderApi.revokeSession(sid);
    if (result.ok) {
      const data = result.data as { revokedSelf?: boolean } | null;
      return { ok: true, revokedSelf: Boolean(data?.revokedSelf) };
    }
    addToast({ message: result.error || t('common.networkError'), type: 'error' });
    return { ok: false };
  };

  /**
   * 销售端: 加载订单列表（支持状态筛选与搜索）
   */
  const loadSalesOrders = async (
    page: number = 1,
    append: boolean = false,
    search: string = '',
    status: string = ''
  ): Promise<boolean> => {
    const requestId = ++salesListRequestId;
    if (!append) {
      salesResource.loading.value = true;
    }
    salesResource.error.value = null;
    salesResource.errorCode.value = null;

    const MAX_ITEMS = 100; // 限制列表最大长度，防止 OOM

    const result = await salesOrderApi.list({
      page,
      limit: SALES_ORDER_PAGE_SIZE,
      search,
      status,
    });
    if (requestId !== salesListRequestId) {
      return false;
    }

    if (result.ok) {
      const nextOrders = Array.isArray(result.data) ? result.data : [];
      if (append) {
        const combined = [...salesResource.items.value, ...nextOrders as OrderListItem[]];
        if (combined.length > MAX_ITEMS) {
          salesListTruncated.value = true;
          salesResource.items.value = combined.slice(-MAX_ITEMS);
        } else {
          salesResource.items.value = combined;
        }
      } else {
        salesResource.items.value = nextOrders as OrderListItem[];
        salesListTruncated.value = false;
      }

      if (result.pagination) {
        Object.assign(salesResource.pagination, result.pagination);
      }
      salesResource.loading.value = false;
      return true;
    } else {
      salesResource.error.value = result.error || t('common.loadFailed');
      addToast({ message: salesResource.error.value, type: 'error' });
      salesResource.loading.value = false;
      return false;
    }
  };

  /**
   * 销售端: 获取详情并标记为已读
   */
  const getSalesOrder = async (id: string): Promise<OrderDetail | null> => {
    const result = await salesOrderApi.detail(id);
    if (result.ok) {
      return result.data as OrderDetail;
    }
    addToast({ message: result.error || t('common.networkError'), type: 'error' });
    return null;
  };

  /**
   * 销售端: 创建订单
   * @param data - 订单数据
   * @param onProgress - 进度回调 (step, current, total)
   * @param idempotencyKey - 可选幂等键（重试复用）
   */
  const createSalesOrder = async (
    data: Record<string, unknown>,
    onProgress: (step: string, current: number, total: number) => void = () => {},
    idempotencyKey?: string
  ): Promise<CreateOrderResult> => {
    const { fileIds = [], ...orderData } = data;
    const payload = { ...orderData, fileIds };

    onProgress('creating', 0, 0);
    const result = await salesOrderApi.create(payload as Record<string, unknown>, idempotencyKey);

    if (!result.ok) {
      const message = result.error || t('common.networkError');
      addToast({ message, type: 'error' });
      return {
        ok: false,
        error: message,
      };
    }

    onProgress('done', 0, 0);
    publishDomainRefresh('orders', { action: 'sales_order_create' });
    addToast({ message: t('order.portal.submitSuccess'), type: 'success' });
    return {
      ok: true,
      error: null,
      data: result.data ?? null,
    };
  };

  /**
   * 销售端: 提交留言
   */
  const addSalesComment = async (id: string, comment: string): Promise<boolean> => {
    const result = await salesOrderApi.comment(id, comment);
    if (result.ok) {
      publishDomainRefresh('orders', { action: 'sales_order_comment', orderId: id });
      addToast({ message: t('common.saved', 'Saved'), type: 'success' });
      return true;
    }
    addToast({ message: result.error || t('common.networkError'), type: 'error' });
    return false;
  };

  /**
   * 销售端: 作废待审核订单
   */
  const voidSalesOrder = async (id: string): Promise<boolean> => {
    const result = await salesOrderApi.voidOrder(id);
    if (result.ok) {
      publishDomainRefresh('orders', { action: 'sales_order_void', orderId: id });
      addToast({ message: t('sales.orders.voidSuccess', '订单已作废'), type: 'success' });
      return true;
    }
    addToast({ message: result.error || t('common.networkError'), type: 'error' });
    return false;
  };

  /**
   * 批量操作订单
   * @param ids - 订单 ID 列表
   * @param action - 操作类型（confirm/reject/void 直接映射目标状态；'status' 需显式传 value）
   * @param options.value - action 为 'status' 时的目标状态（后端 BatchCreateOrderSchema.value）
   * @param options.reason - 操作理由 (可选)
   * @param options.silentSuccessToast - 分片批量时静默单次成功提示，由上层统一汇总提示
   * @returns 是否全部成功；调用方应以布尔值而非返回数据判断成功
   *   （后端批量响应只有 { success, message, warning? }，没有 data 字段）
   */
  const batchAction = async (
    ids: string[],
    action: 'confirm' | 'reject' | 'void' | 'status',
    options: { value?: string; reason?: string; silentSuccessToast?: boolean } = {}
  ): Promise<boolean> => {
    try {
      const res = await authFetch(API.MANAGE_ORDER_BATCH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids, action, value: options.value, reason: options.reason }),
      }).then(r => r.json() as Promise<ApiResponse>);

      if (res.success) {
        if (!options.silentSuccessToast) {
          addToast({ message: res.message || '', type: 'success' });
        }
        // B11：部分订单的库存预留同步失败时，后端返回 warning/syncFailures。
        // 状态变更已生效，但必须以 warning 级别透出，否则对账差异无从察觉。
        const warning = (res as { warning?: string }).warning;
        if (warning) {
          addToast({ message: warning, type: 'warning' });
        }
        publishDomainRefresh('orders', { action: `order_batch_${action}`, count: ids.length });
        return true;
      }
      addToast({ message: res.error || res.message || '', type: 'error' });
      return false;
    } catch (e: unknown) {
      addToast({ message: extractErrorMessage(e, t('common.networkError')), type: 'error' });
      return false;
    }
  };

  return {
    loading: resource.loading,
    orders: resource.items,
    salesLoading: salesResource.loading,
    salesOrders: salesResource.items,
    salespersons,
    statuses,
    listTruncated: manageListTruncated,
    manageListTruncated,
    salesListTruncated,
    procurementStatuses,
    deliveryStatuses,
    pagination: resource.pagination,
    salesPagination: salesResource.pagination,
    error: resource.error,
    errorCode: resource.errorCode,
    salesError: salesResource.error,
    salesErrorCode: salesResource.errorCode,
    loadOrders,
    getOrder,
    updateOrder,
    reserveOrderLine,
    releaseOrderLine,
    shipOrderLine,
    unshipOrderLine,
    returnOrderLine,
    cancelOrderLineReturn,
    confirmOrderDelivery,
    changeStatus,
    addComment,
    batchAction,
    // 销售端方法
    checkSalesAuth,
    loginSales,
    logoutSales,
    logoutAllSales,
    listSalesSessions,
    revokeSalesSession,
    loadSalesOrders,
    getSalesOrder,
    createSalesOrder,
    voidSalesOrder,
    addSalesComment,
  };
}
