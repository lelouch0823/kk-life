/**
 * 订货总览 Composable (Goods Overview)
 * ====================================
 *
 * 封装订货总览页面的数据获取、筛选、多选和导出逻辑。
 *
 * @module composables/useGoodsOverview
 */

import { ref, reactive, computed, watch } from 'vue';
import { API } from '@/utils/constants';
import { useAuth } from '@/composables/useAuth';
import { useToast } from '@/composables/useToast';
import { triggerBlobDownload } from '@/utils/download';
import {
    completeDownloadTask,
    dismissDownloadTask,
    failDownloadTask,
    readResponseBlobWithProgress,
    startDownloadTask,
    updateDownloadTask,
} from '@/composables/useDownloadProgress';
import { useI18n } from '@/composables/useI18n';
import { useAppRefreshBus } from '@/composables/useAppRefreshBus';
import { extractErrorMessage, handleApiError } from '@/utils/api-helpers';
import { createIdempotencyKeyTracker } from '@/utils/idempotency';
import { isDefiniteClientRejection } from '@/composables/useDomainCommand';

/** 货品概览项接口 */
interface GoodsOverviewItem {
    id: string;
    name: string;
    sku?: string;
    category?: string;
    brand?: string;
    shortage?: number;
    avgUnitCost?: number;
    productId?: string;
    variantId?: string;
    orderIds?: string[];
    [key: string]: unknown;
}

/** 概览统计接口 */
interface GoodsSummary {
    totalProducts?: number;
    totalShortage?: number;
    totalValue?: number;
    [key: string]: unknown;
}

/** 可用筛选项接口 */
interface AvailableFilters {
    categories: string[];
    brands: string[];
}

/** 概览 API 响应 */
interface GoodsOverviewApiResponse {
    success: boolean;
    data?: GoodsOverviewItem[];
    filters?: AvailableFilters;
    error?: string;
    [key: string]: unknown;
}

/** 统计 API 响应 */
interface GoodsSummaryApiResponse {
    success: boolean;
    data?: GoodsSummary;
    [key: string]: unknown;
}

/** 采购单创建结果 */
interface POResult {
    success: boolean;
    data?: unknown;
    error?: string;
}

/** 采购单 API 响应 */
interface POApiResponse {
    success: boolean;
    data?: unknown;
    error?: string;
    [key: string]: unknown;
}

export function useGoodsOverview() {
    const { authFetch } = useAuth();
    const { t } = useI18n();
    const { addToast } = useToast();
    const { publishDomainRefresh } = useAppRefreshBus();
    const poIdem = createIdempotencyKeyTracker();
    const fallbackPoIdem = createIdempotencyKeyTracker();
    const items = ref<GoodsOverviewItem[]>([]);
    const summary = ref<GoodsSummary | null>(null);
    const loading = ref<boolean>(false);
    const error = ref<string | null>(null);
    const errorCode = ref<string | null>(null);
    let listRequestId = 0;
    let summaryRequestId = 0;

    const filters = reactive({
        category: '',
        brand: '',
        shortageOnly: false,
        sort: 'shortage',
    });

    /** 可选的品牌和分类列表（从 API 返回） */
    const availableFilters = ref<AvailableFilters>({ categories: [], brands: [] });

    // ─── 多选状态 ────────────────────────────────────
    const selectedIds = ref<Set<string>>(new Set());

    /** 当前选中的完整 item 对象列表 */
    const selectedItems = computed(() =>
        items.value.filter(item => selectedIds.value.has(item.id))
    );

    /** 是否全选 */
    const isAllSelected = computed(() =>
        items.value.length > 0 && selectedIds.value.size === items.value.length
    );

    /** 切换单个 item 的选中状态 */
    const toggleSelect = (item: GoodsOverviewItem): void => {
        const next = new Set(selectedIds.value);
        if (next.has(item.id)) {
            next.delete(item.id);
        } else {
            next.add(item.id);
        }
        selectedIds.value = next;
    };

    /** 切换全选 / 取消全选 */
    const toggleSelectAll = (): void => {
        if (isAllSelected.value) {
            selectedIds.value = new Set();
        } else {
            selectedIds.value = new Set(items.value.map(i => i.id));
        }
    };

    /** 判断某 item 是否被选中 */
    const isSelected = (item: GoodsOverviewItem): boolean => selectedIds.value.has(item.id);

    /** 清空选择 */
    const clearSelection = (): void => {
        selectedIds.value = new Set();
    };

    const resetOverviewState = (): void => {
        items.value = [];
        availableFilters.value = { categories: [], brands: [] };
        clearSelection();
    };

    const resetSummaryState = (): void => {
        summary.value = null;
    };

    // ─── 数据加载 ────────────────────────────────────

    const buildOverviewQuery = (): string => {
        const params = new URLSearchParams();
        if (filters.category) params.set('category', filters.category);
        if (filters.brand) params.set('brand', filters.brand);
        if (filters.shortageOnly) params.set('shortageOnly', '1');
        if (filters.sort) params.set('sort', filters.sort);
        return params.toString();
    };

    /**
     * 加载分析数据
     */
    const loadData = async (): Promise<boolean> => {
        const requestId = ++listRequestId;
        loading.value = true;
        error.value = null;
        errorCode.value = null;

        try {
            const queryStr = buildOverviewQuery();
            const url = queryStr ? `${API.MANAGE_GOODS_OVERVIEW}?${queryStr}` : API.MANAGE_GOODS_OVERVIEW;

            const res = await authFetch(url);
            const json: GoodsOverviewApiResponse = await res.json();
            if (requestId !== listRequestId) {
                return false;
            }

            if (json.success) {
                items.value = json.data || [];
                availableFilters.value = json.filters || { categories: [], brands: [] };
                return true;
            }

            resetOverviewState();
            error.value = json.error || t('common.loadFailed');
            return false;
        } catch (e: unknown) {
            if (requestId !== listRequestId) {
                return false;
            }
            console.error('loadGoodsOverview failed:', e);
            resetOverviewState();
            const { code, message } = handleApiError(e, { t, addToast: undefined, fallbackKey: 'common.loadFailed' });
            errorCode.value = code;
            error.value = message;
            return false;
        } finally {
            if (requestId === listRequestId) {
                loading.value = false;
            }
        }
    };

    /**
     * 加载管道概览统计
     */
    const loadSummary = async (): Promise<boolean> => {
        const requestId = ++summaryRequestId;
        try {
            const res = await authFetch(API.MANAGE_GOODS_OVERVIEW_SUMMARY);
            const json: GoodsSummaryApiResponse = await res.json();
            if (requestId !== summaryRequestId) {
                return false;
            }
            if (json.success) {
                summary.value = json.data || null;
                return true;
            }
            resetSummaryState();
        } catch (e: unknown) {
            if (requestId !== summaryRequestId) {
                return false;
            }
            console.error('loadGoodsOverviewSummary failed:', e);
            resetSummaryState();
        }
        return false;
    };

    /**
     * 导出 CSV：fetch 走 blob 下载，全程有 exporting 态与成败反馈
     * （此前直接 <a> 触发，无任何 loading/toast，筛选无结果时静默下载空文件）
     */
    const isExportingCSV = ref<boolean>(false);
    const exportCSV = async (): Promise<void> => {
        if (isExportingCSV.value) return;
        isExportingCSV.value = true;
        const fallbackName = 'goods-overview.csv';
        const taskId = startDownloadTask({
            kind: 'excel',
            title: t('downloadTask.excelGoodsTitle', '正在导出货品总览'),
            subtitle: t('downloadTask.excelQuerying', '正在拉取筛选范围内的明细数据'),
            progress: 18,
            indeterminate: true,
            stage: 'preparing',
        });

        try {
            const queryStr = buildOverviewQuery();
            const url = queryStr
                ? `${API.MANAGE_GOODS_OVERVIEW_EXPORT}?${queryStr}`
                : API.MANAGE_GOODS_OVERVIEW_EXPORT;
            const res = await authFetch(url);
            updateDownloadTask(taskId, {
                progress: 58,
                indeterminate: false,
                stage: 'packaging',
                subtitle: t('downloadTask.excelSaving', '正在写入并触发浏览器保存'),
            });
            const blob = await readResponseBlobWithProgress(res, (pct) => {
                updateDownloadTask(taskId, {
                    progress: Math.max(58, Math.min(96, 58 + Math.round(pct * 0.38))),
                    indeterminate: false,
                    stage: 'packaging',
                });
            });
            if (blob.size === 0) {
                dismissDownloadTask(taskId);
                addToast({ message: t('goodsOverview.toast.exportEmpty', '没有可导出的数据'), type: 'warning' });
                return;
            }
            const usedName = triggerBlobDownload(blob, res.headers.get('Content-Disposition'), fallbackName);
            completeDownloadTask(taskId, {
                title: t('downloadTask.excelDoneTitle', '报表已生成并开始下载'),
                subtitle: usedName || fallbackName,
            });
            addToast({ message: t('goodsOverview.toast.exportSuccess', '导出成功'), type: 'success' });
        } catch (e: unknown) {
            const msg = extractErrorMessage(e, t('goodsOverview.toast.exportFailed', '导出失败'));
            failDownloadTask(taskId, {
                title: t('goodsOverview.toast.exportFailed', '导出失败'),
                subtitle: fallbackName,
            });
            addToast({ message: msg, type: 'error' });
        } finally {
            isExportingCSV.value = false;
        }
    };

    const isCreatingPO = ref<boolean>(false);

    const canRetryHistoricalOrders = (message: string = ''): boolean => {
        const normalized = String(message || '');
        return normalized.includes('仅可采购 active 变体')
            || normalized.includes('变体不存在')
            || normalized.includes('variant_id 与 product_id 不匹配');
    };

    /**
     * 当手动变体建单被后端因历史/归档变体拒绝时，自动按关联订单 ID 回退走 from-orders 建单
     */
    const tryFallbackFromOrders = async (
        reasonMessage: string,
        fallbackOrderIds: string[]
    ): Promise<POResult | null> => {
        if (!canRetryHistoricalOrders(reasonMessage) || fallbackOrderIds.length === 0) {
            return null;
        }
        try {
            const retryRes = await authFetch(API.MANAGE_PURCHASE_ORDER_FROM_ORDERS, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Idempotency-Key': fallbackPoIdem.resolve({
                        action: 'createPOFromOrders',
                        order_ids: fallbackOrderIds,
                    }),
                },
                body: JSON.stringify({
                    order_ids: fallbackOrderIds,
                    allocation_method: 'by_quantity',
                }),
            });
            const retryJson: POApiResponse = await retryRes.json();
            if (retryJson.success) {
                fallbackPoIdem.reset();
                poIdem.reset();
                clearSelection();
                publishDomainRefresh('purchaseOrders');
                return { success: true, data: retryJson.data };
            }
            fallbackPoIdem.reset();
            return { success: false, error: retryJson.error || t('goodsOverview.createFailed', '生成失败') };
        } catch (retryErr: unknown) {
            if (isDefiniteClientRejection(retryErr)) {
                fallbackPoIdem.reset();
            }
            return {
                success: false,
                error: extractErrorMessage(retryErr, t('goodsOverview.createFailed', '生成失败')),
            };
        }
    };

    /**
     * 从选中变体创建采购单（兼容 authFetch 抛出 AppError 4xx 与非抛出 JSON 失败）
     */
    const createPOFromSelected = async (): Promise<POResult> => {
        if (isCreatingPO.value) {
            return { success: false, error: t('common.processing', '处理中') };
        }
        if (selectedItems.value.length === 0) return { success: false, error: t('goodsOverview.selectVariants', '请选择变体') };
        if (selectedItems.value.some((item) => Number(item?.shortage || 0) <= 0)) {
            return { success: false, error: t('goodsOverview.onlyShortageVariants', '仅可为存在缺货的变体创建采购单') };
        }

        const fallbackOrderIds = [...new Set(
            selectedItems.value.flatMap((item) => (
                Array.isArray(item?.orderIds) ? item.orderIds.filter(Boolean) : []
            ))
        )];

        isCreatingPO.value = true;
        try {
            // 构建采购单项
            const poItems = selectedItems.value.map((item) => ({
                product_id: item.productId || null,
                variant_id: item.variantId || item.id,
                product_name: item.name,
                product_sku: item.sku,
                quantity: Math.max(item.shortage || 0, 0),
                unit_cost: item.avgUnitCost || 0,
            }));

            const res = await authFetch(API.MANAGE_PURCHASE_ORDERS, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Idempotency-Key': poIdem.resolve({
                        action: 'createPOFromSelected',
                        items: poItems,
                    }),
                },
                body: JSON.stringify({
                    allocation_method: 'by_quantity',
                    items: poItems,
                }),
            });
            const json: POApiResponse = await res.json();
            if (json.success) {
                poIdem.reset();
                clearSelection();
                publishDomainRefresh('purchaseOrders');
                return { success: true, data: json.data };
            }

            poIdem.reset();
            const fallbackResult = await tryFallbackFromOrders(json.error || '', fallbackOrderIds);
            if (fallbackResult) return fallbackResult;
            return { success: false, error: json.error || t('goodsOverview.createFailed', '生成失败') };
        } catch (e: unknown) {
            const message = extractErrorMessage(e, t('goodsOverview.createFailed', '生成失败'));
            if (isDefiniteClientRejection(e)) {
                poIdem.reset();
            }
            const fallbackResult = await tryFallbackFromOrders(message, fallbackOrderIds);
            if (fallbackResult) return fallbackResult;
            return { success: false, error: message };
        } finally {
            isCreatingPO.value = false;
        }
    };

    /**
     * 初始化：同时加载列表和统计（silent=true 时保留现有数据避免 Keep-Alive 切回骨架闪烁）
     */
    const init = async ({ silent = false }: { silent?: boolean } = {}): Promise<void> => {
        if (!silent) {
            resetSummaryState();
            resetOverviewState();
        }
        await Promise.all([loadData(), loadSummary()]);
    };

    // 筛选条件变化时自动重新加载
    watch(filters, () => {
        clearSelection();
        loadData();
    });

    return {
        items,
        summary,
        loading,
        error,
        errorCode,
        filters,
        availableFilters,
        // 多选
        selectedIds,
        selectedItems,
        isAllSelected,
        toggleSelect,
        toggleSelectAll,
        isSelected,
        clearSelection,
        // 数据操作
        loadData,
        loadSummary,
        exportCSV,
        createPOFromSelected,
        isExportingCSV,
        isCreatingPO,
        init,
    };
}
