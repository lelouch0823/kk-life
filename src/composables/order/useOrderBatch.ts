import { ref } from 'vue';
import { useToast } from '@/composables/useToast';
import { useI18n } from '@/composables/useI18n';
import { triggerBlobDownload } from '@/utils/download';
import {
    completeDownloadTask,
    failDownloadTask,
    readResponseBlobWithProgress,
    startDownloadTask,
    updateDownloadTask,
} from '@/composables/useDownloadProgress';
import { useAuth } from '@/composables/useAuth';
import { API } from '@/utils/constants';
import { escapeHtml } from '@/utils/html';
import { openWritableNewTab } from '@/utils/browser';
import { toDateShort, formatDate, formatDateOnly } from '@/utils/formatters';

interface ConfirmDialogData {
    show: boolean;
    title: string;
    message: string;
    type: string;
    loading: boolean;
    onConfirm: () => void;
}

interface OrderWithStatus {
    id: string;
    status: string;
    orderNo?: string;
    productName?: string | null;
    salespersonName?: string | null;
    createdAt?: string | number | null;
    [key: string]: unknown;
}

const BATCH_CHUNK_SIZE = 25;

interface BatchActionOptions {
    value?: string;
    reason?: string;
    silentSuccessToast?: boolean;
}

function chunkIds(ids: readonly string[], chunkSize: number): string[][] {
    const chunks: string[][] = [];
    for (let i = 0; i < ids.length; i += chunkSize) {
        chunks.push(ids.slice(i, i + chunkSize));
    }
    return chunks;
}

export function useOrderBatch(
    refreshOrders: (page: number) => void,
    batchAction: (
        ids: string[],
        action: string,
        options?: BatchActionOptions,
    ) => Promise<boolean>,
    changeStatus: (id: string, status: string) => Promise<boolean>,
    getOrder?: (id: string) => Promise<OrderWithStatus | null>,
) {
    const { t } = useI18n();
    const { addToast } = useToast();
    const { authFetch } = useAuth();

    const selectedIds = ref<string[]>([]);
    const batchProcessing = ref<boolean>(false);
    const batchExporting = ref<boolean>(false);

    const confirmData = ref<ConfirmDialogData>({
        show: false,
        title: '',
        message: '',
        type: 'primary',
        loading: false,
        onConfirm: () => { },
    });

    /**
     * 按后端单批 25 条硬上限自动分片串行执行批量指令，并汇总成功/失败结果
     */
    const executeChunkedBatch = async (
        ids: string[],
        action: string,
        options: BatchActionOptions = {}
    ): Promise<{ allSucceeded: boolean; succeededCount: number; failedIds: string[] }> => {
        const chunks = chunkIds(ids, BATCH_CHUNK_SIZE);
        if (chunks.length <= 1) {
            const ok = await batchAction(ids, action, options);
            return {
                allSucceeded: ok,
                succeededCount: ok ? ids.length : 0,
                failedIds: ok ? [] : [...ids],
            };
        }

        let succeededCount = 0;
        const failedIds: string[] = [];

        for (const chunk of chunks) {
            const ok = await batchAction(chunk, action, {
                ...options,
                silentSuccessToast: true,
            });
            if (ok) {
                succeededCount += chunk.length;
            } else {
                failedIds.push(...chunk);
            }
        }

        if (failedIds.length === 0) {
            addToast({
                message: t(
                    'order.manage.batchChunkSuccess',
                    '已完成 {count} 个订单的批量处理',
                    { count: succeededCount }
                ),
                type: 'success',
            });
        } else if (succeededCount > 0) {
            addToast({
                message: t(
                    'order.manage.batchChunkPartial',
                    '已完成 {success} 个订单，另有 {failed} 个订单处理失败（已保留勾选）',
                    { success: succeededCount, failed: failedIds.length }
                ),
                type: 'warning',
            });
        }

        return {
            allSucceeded: failedIds.length === 0,
            succeededCount,
            failedIds,
        };
    };

    const handleBatchAction = (action: string, paginationPage: number): void => {
        if (batchProcessing.value || selectedIds.value.length === 0) return;

        const count = selectedIds.value.length;
        let title = '';
        let message = '';
        let type = 'primary';

        if (action === 'confirm') {
            title = t('order.manage.batchConfirm');
            message = t('order.manage.batchConfirmConfirm', { count });
            type = 'primary';
        } else if (action === 'reject') {
            title = t('order.manage.batchReject');
            message = t('order.manage.batchRejectConfirm', { count });
            type = 'warning';
        } else if (action === 'void') {
            title = t('order.manage.batchVoid');
            message = t('order.manage.batchVoidConfirm', { count });
            type = 'danger';
        } else if (action === 'export') {
            // 导出不需要确认，直接执行
            handleBatchExport();
            return;
        } else if (action === 'print') {
            // 打印不需要确认，直接执行
            handleBatchPrint();
            return;
        }

        confirmData.value = {
            show: true,
            title,
            message,
            type,
            loading: false,
            onConfirm: async () => {
                if (batchProcessing.value) return;
                confirmData.value.loading = true;
                batchProcessing.value = true;
                try {
                    const targetIds = [...selectedIds.value];
                    const { allSucceeded, succeededCount, failedIds } = await executeChunkedBatch(
                        targetIds,
                        action
                    );
                    if (allSucceeded) {
                        selectedIds.value = [];
                        await refreshOrders(paginationPage);
                        confirmData.value.show = false;
                    } else if (succeededCount > 0) {
                        selectedIds.value = failedIds;
                        await refreshOrders(paginationPage);
                        confirmData.value.show = false;
                    }
                } finally {
                    confirmData.value.loading = false;
                    batchProcessing.value = false;
                }
            },
        };
    };

    /**
     * 批量变更状态
     */
    const handleBatchChangeStatus = (status: string, paginationPage: number): void => {
        if (batchProcessing.value || selectedIds.value.length === 0) return;

        const count = selectedIds.value.length;
        const statusLabel = t(`order.statuses.${status}`, status);

        confirmData.value = {
            show: true,
            title: t('order.manage.batchChangeStatus'),
            message: t('order.manage.batchChangeStatusConfirm', { count, status: statusLabel }),
            type: status === 'void' ? 'danger' : 'primary',
            loading: false,
            onConfirm: async () => {
                if (batchProcessing.value) return;
                confirmData.value.loading = true;
                batchProcessing.value = true;
                try {
                    // 'status' 必须通过 value 字段携带目标状态——后端
                    // BatchCreateOrderSchema 校验 value ∈ ORDER_STATUSES，
                    // 误放进 reason 会被 assertValidBatchStatusAction 400 拒绝
                    const targetIds = [...selectedIds.value];
                    const { allSucceeded, succeededCount, failedIds } = await executeChunkedBatch(
                        targetIds,
                        'status',
                        { value: status }
                    );
                    if (allSucceeded) {
                        selectedIds.value = [];
                        await refreshOrders(paginationPage);
                        confirmData.value.show = false;
                    } else if (succeededCount > 0) {
                        selectedIds.value = failedIds;
                        await refreshOrders(paginationPage);
                        confirmData.value.show = false;
                    }
                } finally {
                    confirmData.value.loading = false;
                    batchProcessing.value = false;
                }
            },
        };
    };

    /**
     * 批量导出选中订单
     */
    const handleBatchExport = async (): Promise<void> => {
        if (batchExporting.value || selectedIds.value.length === 0) return;

        batchExporting.value = true;
        const fallbackName = `orders_${toDateShort()}.csv`;
        const taskId = startDownloadTask({
            kind: 'excel',
            title: t('downloadTask.excelOrdersTitle', '正在导出订单报表'),
            subtitle: t('downloadTask.excelQuerying', '正在拉取筛选范围内的明细数据'),
            progress: 18,
            indeterminate: true,
            stage: 'preparing',
        });

        try {
            const params = new URLSearchParams();
            selectedIds.value.forEach(id => params.append('ids', id));

            const url = `${API.MANAGE_ORDER_EXPORT}?${params.toString()}`;
            const response = await authFetch(url);

            updateDownloadTask(taskId, {
                progress: 55,
                indeterminate: false,
                stage: 'packaging',
                subtitle: t('downloadTask.excelSaving', '正在写入并触发浏览器保存'),
            });

            const blob = await readResponseBlobWithProgress(response, (pct) => {
                updateDownloadTask(taskId, {
                    progress: Math.max(55, Math.min(96, 55 + Math.round(pct * 0.41))),
                    indeterminate: false,
                    stage: 'packaging',
                });
            });
            const usedName = triggerBlobDownload(
                blob,
                response.headers.get('Content-Disposition'),
                fallbackName
            );

            completeDownloadTask(taskId, {
                title: t('downloadTask.excelDoneTitle', '报表已生成并开始下载'),
                subtitle: usedName || fallbackName,
            });
            addToast({ message: t('order.manage.exportSuccess'), type: 'success' });
        } catch (e: unknown) {
            console.error('Batch export error:', e);
            failDownloadTask(taskId, {
                title: t('order.manage.exportFailed', '导出失败'),
                subtitle: fallbackName,
            });
            addToast({ message: t('order.manage.exportFailed'), type: 'error' });
        } finally {
            batchExporting.value = false;
        }
    };

    /**
     * 批量打印选中订单
     */
    const handleBatchPrint = async (): Promise<void> => {
        if (batchProcessing.value || selectedIds.value.length === 0) return;

        // 必须在同步用户点击调用栈内先打开占坑窗口，避免 await 异步拉取后被浏览器弹窗策略拦截
        const printWindow = openWritableNewTab();
        if (!printWindow) {
            addToast({ message: t('order.print.popupBlocked'), type: 'warning' });
            return;
        }

        batchProcessing.value = true;
        try {
            // 并行拉取选中订单详情：此前逐单串行请求，大批量时按钮
            // 长时间无进度假死。批量上限 100，Promise.all 可控
            let orders: OrderWithStatus[] = [];
            if (getOrder) {
                const results = await Promise.all(selectedIds.value.map((id) => getOrder(id)));
                orders = results.filter((order): order is OrderWithStatus => Boolean(order));
            }

            if (orders.length === 0) {
                printWindow.close?.();
                addToast({ message: t('common.loadFailed'), type: 'error' });
                return;
            }
            if (orders.length < selectedIds.value.length) {
                // 部分详情拉取失败：打印已取到的部分，失败数量必须可见
                addToast({
                    message: t('order.print.partialDetailLoaded', '有 {count} 个订单详情获取失败，仅打印其余订单', { count: selectedIds.value.length - orders.length }),
                    type: 'warning',
                });
            }

            // 生成打印内容
            const printContent = generatePrintContent(orders);

            // 在 document.write 之前绑定 onload，
            // 并通过幂等守卫在 readyState 已 complete 时兜底触发，消除同步写入错失 onload 竞态
            let printed = false;
            const triggerPrint = (): void => {
                if (printed) return;
                printed = true;
                try {
                    printWindow.focus?.();
                    printWindow.print();
                } catch (printErr) {
                    console.error('Batch print trigger failed:', printErr);
                }
            };
            printWindow.onload = triggerPrint;
            printWindow.document.open?.();
            printWindow.document.write(printContent);
            printWindow.document.close();
            if (printWindow.document.readyState === 'complete') {
                setTimeout(triggerPrint, 0);
            }
        } catch (e: unknown) {
            printWindow.close?.();
            console.error('Batch print error:', e);
            addToast({ message: t('common.operationFailed'), type: 'error' });
        } finally {
            batchProcessing.value = false;
        }
    };

    /**
     * 生成打印 HTML 内容
     */
    const generatePrintContent = (orders: OrderWithStatus[]): string => {
        const orderRows = orders.map(order => `
            <tr>
                <td>${escapeHtml(order.orderNo || order.id)}</td>
                <td>${escapeHtml(order.productName || '-')}</td>
                <td>${escapeHtml(t(`order.statuses.${order.status}`, order.status))}</td>
                <td>${escapeHtml(String(order.quantity || 1))}</td>
                <td>${escapeHtml(order.salespersonName || '-')}</td>
                <td>${escapeHtml(order.createdAt ? formatDateOnly(order.createdAt) : '-')}</td>
            </tr>
        `).join('');

        return `
            <!DOCTYPE html>
            <html>
            <head>
                <meta charset="utf-8">
                <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'none'">
                <title>${escapeHtml(t('order.print.title', '订单打印'))}</title>
                <style>
                    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; padding: 20px; }
                    h1 { font-size: 18px; margin-bottom: 16px; }
                    table { width: 100%; border-collapse: collapse; font-size: 12px; }
                    th, td { border: 1px solid #ddd; padding: 8px; text-align: left; }
                    th { background-color: #f5f5f5; font-weight: 600; }
                    .meta { color: #666; font-size: 12px; margin-bottom: 12px; }
                    @media print {
                        body { padding: 0; }
                        @page { margin: 1cm; }
                    }
                </style>
            </head>
            <body>
                <h1>${escapeHtml(t('order.print.orderList', '订单列表'))}</h1>
                <p class="meta">${escapeHtml(t('order.print.printTime', '打印时间'))}: ${escapeHtml(formatDate(Date.now()))} | ${escapeHtml(t('order.print.totalOrders', '共 {count} 个订单', { count: orders.length }))}</p>
                <table>
                    <thead>
                        <tr>
                            <th>${escapeHtml(t('order.print.orderNo', '订单编号'))}</th>
                            <th>${escapeHtml(t('order.print.productName', '商品名称'))}</th>
                            <th>${escapeHtml(t('order.print.status', '状态'))}</th>
                            <th>${escapeHtml(t('order.print.quantity', '数量'))}</th>
                            <th>${escapeHtml(t('order.print.salesperson', '销售员'))}</th>
                            <th>${escapeHtml(t('order.print.createdAt', '创建时间'))}</th>
                        </tr>
                    </thead>
                    <tbody>
                        ${orderRows}
                    </tbody>
                </table>
            </body>
            </html>
        `;
    };

    const handleVoidOrder = (order: OrderWithStatus): void => {
        confirmData.value = {
            show: true,
            title: t('common.confirm'),
            message: t('order.actions.voidConfirm'),
            type: 'danger',
            loading: false,
            onConfirm: async () => {
                if (confirmData.value.loading) return;
                confirmData.value.loading = true;
                try {
                    const success = await changeStatus(order.id, 'void');
                    if (success) {
                        order.status = 'void';
                        // changeStatus 内部已提示成功 Toast，避免重复弹窗
                        confirmData.value.show = false;
                    }
                } finally {
                    confirmData.value.loading = false;
                }
            },
        };
    };

    return {
        selectedIds,
        batchProcessing,
        batchExporting,
        confirmData,
        handleBatchAction,
        handleBatchChangeStatus,
        handleBatchExport,
        handleBatchPrint,
        handleVoidOrder,
    };
}
