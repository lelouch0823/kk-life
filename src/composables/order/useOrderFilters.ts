import { ref, watch, nextTick } from 'vue';
import { DateUtils } from '@/utils/date';
import { API } from '@/utils/constants';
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
import { toDateShort } from '@/utils/formatters';

export function useOrderFilters(loadOrders: (params: Record<string, unknown>) => void) {
    const { t } = useI18n();
    const { addToast } = useToast();
    const { authFetch } = useAuth();

    // 初始化标志，用于在组件挂载时跳过 watch
    const isInitializing = ref<boolean>(true);

    const filterState = ref({
        salesperson: '',
        status: '',
        procurementStatus: '',
        deliveryStatus: '',
        search: '',
    });

    const filterDateRange = ref<{ start: number; end: number }>({ start: 0, end: 0 });
    const exporting = ref<boolean>(false);

    // Watch filter changes (skip during initialization)
    // isApplyingDashboardFilter：handleDashboardFilter 末尾显式触发一次请求，
    // 用标志位抑制 deep watch 对同一次程序化变更再次触发（双请求）
    let isApplyingDashboardFilter = false;
    watch(filterState, () => {
        if (!isInitializing.value && !isApplyingDashboardFilter) {
            handleFilterChange();
        }
    }, { deep: true });

    const handleFilterChange = (): void => {
        loadOrders({
            salesperson: filterState.value.salesperson,
            status: filterState.value.status,
            procurementStatus: filterState.value.procurementStatus,
            deliveryStatus: filterState.value.deliveryStatus,
            search: filterState.value.search,
            startTime: filterDateRange.value.start,
            endTime: filterDateRange.value.end,
            page: 1,
        });
    };

    // 完成初始化，允许 watch 监听后续变化
    const finishInitialization = (): void => {
        isInitializing.value = false;
    };

    const handleDashboardFilter = (type: string): void => {
        if (type === 'today') {
            const start = DateUtils.getBeijingDayStart();
            const end = DateUtils.getBeijingDayEnd();

            filterDateRange.value = { start, end };
            filterState.value.status = '';
            filterState.value.procurementStatus = '';
            filterState.value.deliveryStatus = '';
        } else if (type === 'pending') {
            filterState.value.status = 'pending';
            filterState.value.procurementStatus = '';
            filterState.value.deliveryStatus = '';
            filterDateRange.value = { start: 0, end: 0 };
        } else if (type === 'awaiting_delivery') {
            filterState.value.status = 'fulfilled';
            filterState.value.procurementStatus = '';
            filterState.value.deliveryStatus = 'in_transit';
            filterDateRange.value = { start: 0, end: 0 };
        } else if (['delivered', 'partially_returned', 'returned'].includes(type)) {
            filterState.value.status = '';
            filterState.value.procurementStatus = '';
            filterState.value.deliveryStatus = type;
            filterDateRange.value = { start: 0, end: 0 };
        }

        isApplyingDashboardFilter = true;
        try {
            handleFilterChange();
        } finally {
            // watch 回调在 nextTick 前的 pre-flush 中执行，晚于当前同步块，
            // 因此在 nextTick 后复位标志
            nextTick(() => {
                isApplyingDashboardFilter = false;
            });
        }
    };

    const exportOrders = async (): Promise<void> => {
        if (exporting.value) return;
        exporting.value = true;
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
            if (filterState.value.salesperson) params.set('salesperson', filterState.value.salesperson);
            if (filterState.value.status) params.set('status', filterState.value.status);
            if (filterState.value.procurementStatus) params.set('procurementStatus', filterState.value.procurementStatus);
            if (filterState.value.deliveryStatus) params.set('deliveryStatus', filterState.value.deliveryStatus);
            if (filterState.value.search) params.set('search', filterState.value.search);
            if (filterDateRange.value.start > 0) params.set('from', DateUtils.getBeijingDateStr(filterDateRange.value.start));
            if (filterDateRange.value.end > 0) params.set('to', DateUtils.getBeijingDateStr(filterDateRange.value.end));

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
            console.error('Export error:', e);
            failDownloadTask(taskId, {
                title: t('order.manage.exportFailed', '导出失败'),
                subtitle: fallbackName,
            });
            addToast({ message: t('order.manage.exportFailed'), type: 'error' });
        } finally {
            exporting.value = false;
        }
    };

    const refreshOrders = (page: number): void => {
        loadOrders({
            salesperson: filterState.value.salesperson,
            status: filterState.value.status,
            procurementStatus: filterState.value.procurementStatus,
            deliveryStatus: filterState.value.deliveryStatus,
            search: filterState.value.search,
            startTime: filterDateRange.value.start,
            endTime: filterDateRange.value.end,
            page,
        });
    };

    return {
        filterState,
        filterDateRange,
        exporting,
        handleFilterChange,
        handleDashboardFilter,
        exportOrders,
        refreshOrders,
        finishInitialization,
    };
}
