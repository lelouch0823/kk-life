import { ref, watch, type Ref } from 'vue';
import { useToast } from '@/composables/useToast';
import { useI18n } from '@/composables/useI18n';
import { API } from '@/utils/constants';
import { useAuth } from '@/composables/useAuth';
import { useRecentViews } from '@/composables/useRecentViews';
import { useAppRefreshBus } from '@/composables/useAppRefreshBus';
import { isDefiniteClientRejection } from '@/composables/useDomainCommand';
import { extractErrorMessage } from '@/utils/api-helpers';
import { createIdempotencyKeyTracker } from '@/utils/idempotency';

/** 订单基础接口 */
interface Order {
    id: string;
    name?: string;
    hasNewFeedback?: boolean;
    updatedAt?: number | null;
    updated_at?: number | null;
    [key: string]: unknown;
}

/** API 响应结构 */
interface OrderApiResponse {
    success: boolean;
    error?: string;
    message?: string;
    data?: unknown;
    [key: string]: unknown;
}

/** 编辑提交参数 */
interface EditSubmitParams {
    updates: Record<string, unknown>;
    reason?: string;
    fileIds?: string[];
    productId?: string | null;
    variantId?: string | null;
    expectedUpdatedAt?: number | null;
}

export function useOrderModals(
    orders: Ref<Order[]>,
    refreshOrders: (page: number) => void,
    getOrder: (id: string) => Promise<Order | null>,
    updateOrder: (
        id: string,
        updates: Record<string, unknown>,
        reason?: string,
        fileIds?: string[],
        productId?: string | null,
        variantId?: string | null,
        expectedUpdatedAt?: number | null
    ) => Promise<boolean>,
    addComment: (id: string, comment: string) => Promise<boolean>
) {
    const { t } = useI18n();
    const { addToast } = useToast();
    const { authFetch } = useAuth();
    const { addView } = useRecentViews();
    const { publishDomainRefresh } = useAppRefreshBus();

    const showCreateModal = ref<boolean>(false);
    const showEditModal = ref<boolean>(false);
    const showDetailModal = ref<boolean>(false);
    const showStatsModal = ref<boolean>(false);

    const editingOrder = ref<Order | null>(null);
    const viewingOrder = ref<Order | null>(null);
    const isCreating = ref<boolean>(false);
    const isEditing = ref<boolean>(false);
    const commenting = ref<boolean>(false);
    const detailHydrating = ref<boolean>(false);
    const detailHydrationError = ref<string>('');
    const detailEditLoading = ref<boolean>(false);
    let detailRequestId = 0;
    let editRequestId = 0;
    const createOrderIdem = createIdempotencyKeyTracker();

    watch(showCreateModal, (open) => {
        if (!open) {
            createOrderIdem.reset();
        }
    });

    // --- Create ---
    const handleCreateOrder = async (
        data: Record<string, unknown>,
        idempotencyKey?: string
    ): Promise<boolean> => {
        if (isCreating.value) return false;
        isCreating.value = true;
        try {
            const payload = {
                productName: data.name, // Mapping
                ...data,
            };
            const resolvedKey = createOrderIdem.resolve(payload, idempotencyKey);
            const res: OrderApiResponse = await authFetch(API.MANAGE_ORDERS, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Idempotency-Key': resolvedKey,
                },
                body: JSON.stringify(payload),
            }).then((r) => r.json());

            if (res.success) {
                createOrderIdem.reset();
                publishDomainRefresh('orders', { action: 'order_create' });
                addToast({ message: t('order.manage.createSuccess', '订单创建成功'), type: 'success' });
                showCreateModal.value = false;
                refreshOrders(1);
                return true;
            }
            createOrderIdem.reset();
            addToast({
                message: res.error || res.message || t('common.operationFailed'),
                type: 'error',
            });
            return false;
        } catch (e: unknown) {
            if (isDefiniteClientRejection(e)) {
                createOrderIdem.reset();
            }
            addToast({
                message: extractErrorMessage(e, t('common.networkError')),
                type: 'error',
            });
            return false;
        } finally {
            isCreating.value = false;
        }
    };

    // --- Edit ---
    const openEditModal = async (order: Order): Promise<boolean> => {
        const requestId = ++editRequestId;
        const fullOrder = await getOrder(order.id);
        if (requestId !== editRequestId) return false;
        if (fullOrder) {
            editingOrder.value = fullOrder;
            showEditModal.value = true;
            return true;
        }
        return false;
    };

    const closeEditModal = async (): Promise<void> => {
        editRequestId += 1;
        showEditModal.value = false;
        editingOrder.value = null;

        if (showDetailModal.value && viewingOrder.value) {
            const requestId = ++detailRequestId;
            detailHydrationError.value = '';
            detailHydrating.value = true;
            try {
                const updated = await getOrder(viewingOrder.value.id);
                if (requestId !== detailRequestId || !showDetailModal.value) return;
                if (updated) {
                    viewingOrder.value = updated;
                } else {
                    detailHydrationError.value = t('common.loadFailed');
                }
            } catch (_e: unknown) {
                if (requestId !== detailRequestId || !showDetailModal.value) return;
                detailHydrationError.value = t('common.networkError');
            } finally {
                if (requestId === detailRequestId) {
                    detailHydrating.value = false;
                }
            }
        }
    };

    const handleEditSubmit = async (
        { updates, reason, fileIds, productId, variantId, expectedUpdatedAt }: EditSubmitParams,
        paginationPage: number
    ): Promise<void> => {
        if (isEditing.value || !editingOrder.value) return;
        isEditing.value = true;
        try {
            const resolvedExpectedUpdatedAt =
                expectedUpdatedAt ??
                editingOrder.value.updatedAt ??
                editingOrder.value.updated_at ??
                null;
            const success =
                resolvedExpectedUpdatedAt != null
                    ? await updateOrder(
                          editingOrder.value.id,
                          updates,
                          reason,
                          fileIds,
                          productId,
                          variantId,
                          resolvedExpectedUpdatedAt
                      )
                    : await updateOrder(
                          editingOrder.value.id,
                          updates,
                          reason,
                          fileIds,
                          productId,
                          variantId
                      );
            if (success) {
                closeEditModal();
                refreshOrders(paginationPage);
            }
        } finally {
            isEditing.value = false;
        }
    };

    // --- Detail ---
    const openDetailModal = async (order: Order): Promise<boolean> => {
        const requestId = ++detailRequestId;
        viewingOrder.value = order ? { ...order } : null;
        showDetailModal.value = true;
        detailHydrationError.value = '';
        detailHydrating.value = true;

        const idx = orders.value.findIndex((o) => o.id === order.id);
        if (idx !== -1 && orders.value[idx].hasNewFeedback) {
            orders.value[idx].hasNewFeedback = false;
        }

        try {
            const fullOrder = await getOrder(order.id);
            if (requestId !== detailRequestId || !showDetailModal.value) return false;
            if (fullOrder) {
                viewingOrder.value = fullOrder;
                // 记录最近访问
                const title =
                fullOrder.name ||
                (fullOrder.customerName as string) ||
                t('order.binding.orderTitle', { id: fullOrder.id });
                addView('order', fullOrder.id, title);
                return true;
            }
            detailHydrationError.value = t('common.loadFailed');
            return false;
        } catch (_e: unknown) {
            if (requestId !== detailRequestId || !showDetailModal.value) return false;
            detailHydrationError.value = t('common.networkError');
            return false;
        } finally {
            if (requestId === detailRequestId) {
                detailHydrating.value = false;
            }
        }
    };

    const closeDetailModal = (): void => {
        detailRequestId += 1;
        showDetailModal.value = false;
        viewingOrder.value = null;
        detailHydrationError.value = '';
        detailHydrating.value = false;
    };

    /** 带竞态序号守卫的详情静默刷新（供行命令/签收/退货冲正后回拉） */
    const refreshViewingOrder = async (): Promise<Order | null> => {
        const targetId = viewingOrder.value?.id;
        if (!targetId) return null;
        const requestId = ++detailRequestId;
        try {
            const fullOrder = await getOrder(targetId);
            if (requestId !== detailRequestId || !showDetailModal.value) {
                return null;
            }
            if (fullOrder) {
                viewingOrder.value = fullOrder;
            }
            return fullOrder;
        } catch {
            return null;
        }
    };

    const handleAdminComment = async (comment: string): Promise<void> => {
        if (!viewingOrder.value || !comment.trim() || commenting.value) return;

        commenting.value = true;
        try {
            const success = await addComment(viewingOrder.value.id, comment);
            if (success) {
                await refreshAfterComment();
            }
        } finally {
            commenting.value = false;
        }
    };

    const refreshAfterComment = async (): Promise<void> => {
        if (!viewingOrder.value) return;
        const requestId = ++detailRequestId;
        detailHydrationError.value = '';
        detailHydrating.value = true;
        try {
            const fullOrder = await getOrder(viewingOrder.value.id);
            if (requestId !== detailRequestId || !showDetailModal.value) return;
            if (fullOrder) {
                viewingOrder.value = fullOrder;
            } else {
                detailHydrationError.value = t('common.loadFailed');
            }
        } catch (_e: unknown) {
            if (requestId !== detailRequestId || !showDetailModal.value) return;
            detailHydrationError.value = t('common.networkError');
        } finally {
            if (requestId === detailRequestId) {
                detailHydrating.value = false;
            }
        }
    };

    const handleEditFromDetail = async (order: Order): Promise<void> => {
        if (!order?.id || detailEditLoading.value) return;
        detailEditLoading.value = true;
        try {
            await openEditModal(order);
        } finally {
            detailEditLoading.value = false;
        }
    };

    return {
        showCreateModal,
        showEditModal,
        showDetailModal,
        showStatsModal,
        editingOrder,
        viewingOrder,
        detailHydrating,
        detailHydrationError,
        detailEditLoading,
        isCreating,
        isEditing,

        handleCreateOrder,
        openEditModal,
        closeEditModal,
        handleEditSubmit,
        openDetailModal,
        closeDetailModal,
        refreshViewingOrder,
        handleAdminComment,
        refreshAfterComment,
        handleEditFromDetail,
        commenting
    };
}
