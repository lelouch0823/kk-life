import {
  onMounted,
  onActivated,
  onDeactivated,
  onUnmounted,
  watch,
  computed,
  type Ref,
  type ComputedRef,
} from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useAI } from '@/composables/useAI';

interface PurchaseOrderLifecycleOptions {
  subscribeModule: (module: string, handler: () => Promise<void> | void) => () => void;
  getTopicVersion?: (topic: string) => number;
  loadPurchaseOrderOverview: (options?: { forceRefresh?: boolean }) => Promise<unknown>;
  loadDetail?: (id: string, options?: { forceRefresh?: boolean }) => Promise<unknown>;
  loadSuggestions: (options?: { forceRefresh?: boolean }) => Promise<unknown>;
  openDetail: (id: string) => Promise<void> | void;
  showDetail: Ref<boolean>;
  showCreateModal: Ref<boolean>;
  showSuggestions: Ref<boolean>;
  showOrderPicker?: Ref<boolean>;
  showProductPicker: Ref<boolean>;
  viewProductId: Ref<string | null>;
  selectedVariantIdsForPicker: ComputedRef<string[]>;
  selectedSuggestions: Ref<unknown[]>;
  detail: Ref<{ id?: string; items?: Array<{ variant_id?: string | null }>; [key: string]: unknown } | null>;
  getDetailFocusedVariantId: (detail: { items?: Array<{ variant_id?: string | null }> } | null) => string | null;
  resetCostModalState: () => void;
  resetReceiptModalState: () => void;
  resetShortageModalState?: () => void;
  resetReceiptReversalState: () => void;
  resetCreateIdempotency?: () => void;
  resetCreateFromOrdersIdempotency?: () => void;
}

/**
 * 页面生命周期与订阅逻辑：
 * - Keep-Alive 激活基于 useAppRefreshBus 版本脏标按需补刷（无首进双拉，失活期有变更才刷新含已打开详情）
 * - 监听 route.query.id 支持活跃态深链切单
 * - 详情关闭统一重置全部子弹窗与路由 query
 * - AI 上下文同步与失活清理
 */
export function usePurchaseOrderPageLifecycle({
  subscribeModule,
  getTopicVersion,
  loadPurchaseOrderOverview,
  loadDetail,
  loadSuggestions,
  openDetail,
  showDetail,
  showCreateModal,
  showSuggestions,
  showOrderPicker,
  showProductPicker,
  viewProductId,
  selectedVariantIdsForPicker,
  selectedSuggestions,
  detail,
  getDetailFocusedVariantId,
  resetCostModalState,
  resetReceiptModalState,
  resetShortageModalState,
  resetReceiptReversalState,
  resetCreateIdempotency,
  resetCreateFromOrdersIdempotency,
}: PurchaseOrderLifecycleOptions) {
  const route = useRoute();
  const router = useRouter();
  const { setContext } = useAI();

  let stopPurchaseOrdersRefreshSubscription: (() => void) | null = null;
  let hasLoadedOverview = false;
  let lastSyncedTopicVersion = -1;
  let isActive = true;

  const readTopicVersion = (): number =>
    typeof getTopicVersion === 'function' ? getTopicVersion('purchaseOrders') : 0;

  const detailFocusedVariantId = computed(() => getDetailFocusedVariantId(detail.value));

  const startPurchaseOrdersRefreshSubscription = () => {
    if (stopPurchaseOrdersRefreshSubscription) return;
    stopPurchaseOrdersRefreshSubscription = subscribeModule('purchaseOrders', async () => {
      if (!showCreateModal.value && !showDetail.value) {
        lastSyncedTopicVersion = readTopicVersion();
        await loadPurchaseOrderOverview({ forceRefresh: true });
      }
    });
  };

  const stopPurchaseOrdersRefreshSubscriptionSafe = () => {
    stopPurchaseOrdersRefreshSubscription?.();
    stopPurchaseOrdersRefreshSubscription = null;
  };

  const openDetailFromQueryIfNeeded = (rawId: unknown) => {
    const targetId = typeof rawId === 'string' ? rawId.trim() : '';
    if (!targetId) return;
    if (showDetail.value && String(detail.value?.id || '') === targetId) return;
    openDetail(targetId);
  };

  onMounted(() => {
    isActive = true;
    startPurchaseOrdersRefreshSubscription();
  });

  // keep-alive 激活时恢复刷新订阅；首次激活或失活期间 topic 版本变化时才刷新（含已打开详情）
  onActivated(async () => {
    isActive = true;
    startPurchaseOrdersRefreshSubscription();

    const currentVersion = readTopicVersion();
    const isDirty = !hasLoadedOverview || currentVersion !== lastSyncedTopicVersion;
    if (isDirty) {
      const shouldForceRefresh = hasLoadedOverview && currentVersion !== lastSyncedTopicVersion;
      hasLoadedOverview = true;
      lastSyncedTopicVersion = currentVersion;
      await loadPurchaseOrderOverview({ forceRefresh: shouldForceRefresh });

      if (showDetail.value && detail.value?.id && loadDetail && shouldForceRefresh) {
        await loadDetail(String(detail.value.id), { forceRefresh: true });
      }
    }

    openDetailFromQueryIfNeeded(route.query.id);
  });

  // 页面活跃状态下 URL ?id= 变化时同步切换对应采购单详情
  watch(
    () => route.query.id,
    (nextId) => {
      if (!isActive) return;
      openDetailFromQueryIfNeeded(nextId);
    }
  );

  // 详情抽屉关闭时，清理路由 query 和全部明细操作子弹窗状态
  watch(showDetail, (isOpen) => {
    if (!isOpen && route.query.id) {
      const newQuery = { ...route.query };
      delete newQuery.id;
      router.replace({ path: route.path, query: newQuery });
    }
    if (!isOpen) {
      resetCostModalState();
      resetReceiptModalState();
      resetShortageModalState?.();
      resetReceiptReversalState();
      if (showOrderPicker) showOrderPicker.value = false;
      showProductPicker.value = false;
    }
  });

  // 关闭建单抽屉时重置建单幂等键（保留草稿内容以便恢复，仅刷新命令幂等会话）
  watch(showCreateModal, (isOpen) => {
    if (!isOpen) {
      resetCreateIdempotency?.();
    }
  });

  // 智能建议每次打开都清空勾选并带 cache-bust 强刷，关闭时重置勾选和幂等键
  watch(showSuggestions, (isOpen) => {
    if (isOpen) {
      selectedSuggestions.value = [];
      loadSuggestions({ forceRefresh: true });
      return;
    }
    selectedSuggestions.value = [];
    resetCreateFromOrdersIdempotency?.();
  });

  // 同步当前采购上下文到 AI 助手
  watch(
    [
      showProductPicker,
      selectedVariantIdsForPicker,
      viewProductId,
      showDetail,
      detailFocusedVariantId,
      () => route.query.variantId,
    ],
    ([pickerOpen, selectedVariantIds, productId, detailOpen, detailVariantId, routeVariantId]) => {
      if (pickerOpen) {
        setContext({
          selectedId: selectedVariantIds[0] || null,
          selectedType: 'variant',
        });
        return;
      }
      if (productId) {
        setContext({
          selectedId: productId,
          selectedType: 'product',
        });
        return;
      }
      if (detailOpen && detailVariantId) {
        setContext({
          selectedId: detailVariantId,
          selectedType: 'variant',
        });
        return;
      }
      if (typeof routeVariantId === 'string' && routeVariantId.trim()) {
        setContext({
          selectedId: routeVariantId.trim(),
          selectedType: 'variant',
        });
        return;
      }
      setContext({
        selectedId: null,
        selectedType: null,
      });
    }
  );

  // 页面失活时退订刷新总线并记录当前版本号，清空 AI 上下文
  onDeactivated(() => {
    isActive = false;
    lastSyncedTopicVersion = readTopicVersion();
    stopPurchaseOrdersRefreshSubscriptionSafe();
    setContext({
      selectedId: null,
      selectedType: null,
    });
  });

  onUnmounted(() => {
    isActive = false;
    stopPurchaseOrdersRefreshSubscriptionSafe();
  });
}
