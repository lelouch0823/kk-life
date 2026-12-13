<template>
  <Modal
    :model-value="visible"
    size="3xl"
    :closable="!submitting"
    :close-on-backdrop="!submitting"
    :labelled-by="titleId"
    body-class="!p-0"
    @update:model-value="handleModalVisibilityChange"
  >
    <template #header>
      <div
        data-testid="purchase-order-order-picker-shell"
        class="min-w-0 flex-1"
      >
        <p class="text-xs font-semibold tracking-[0.16em] text-(--text-muted) uppercase">
          Order Intake
        </p>
        <h2 :id="titleId" class="mt-1 text-xl font-bold text-(--text-main)">
          {{ t('purchaseOrder.selection.orderTitle') }}
        </h2>
        <p class="mt-1 text-sm text-(--text-secondary)">
          {{ t('purchaseOrder.selection.orderSubtitle') }}
        </p>
      </div>
    </template>

    <div class="flex min-h-0 flex-col">
      <StatePanel
        variant="toolbar"
        data-testid="purchase-order-order-picker-toolbar"
        class="rounded-none border-x-0 border-t-0 px-6 py-4 shadow-none ring-0"
      >
        <SearchInput
          v-model="searchQuery"
          :placeholder="t('purchaseOrder.selection.searchOrder')"
          input-class="!rounded-xl !bg-(--bg-page)"
          :debounce="0"
          @search="debouncedSearch"
        />
        <div class="mt-3 flex flex-wrap items-center gap-2">
          <StatusBadge variant="info">
            {{ t('purchaseOrder.ui.availableOrders', '可选订单') }} {{ filteredOrders.length }}
          </StatusBadge>
          <StatusBadge variant="primary">
            {{ t('purchaseOrder.ui.selectedOrders', '已选订单') }} {{ selected.length }}
          </StatusBadge>
          <StatusBadge v-if="excludeIds.length > 0" variant="default">
            {{ t('purchaseOrder.ui.excludedOrders', '已排除') }} {{ excludeIds.length }}
          </StatusBadge>
        </div>
      </StatePanel>

      <div class="min-h-0 flex-1 overflow-y-auto px-6 py-4">
        <StatePanel
          v-if="loadError"
          variant="plain"
          role="alert"
          data-testid="purchase-order-order-picker-error"
          class="mb-3 rounded-2xl border border-danger/30 bg-danger/10 px-4 py-3 text-sm text-(--text-main)"
        >
          <div class="flex items-center justify-between gap-3">
            <span>{{ loadError }}</span>
            <AppButton variant="outline" size="sm" @click="retryLoadOrders">
              {{ t('common.retry', '重试') }}
            </AppButton>
          </div>
        </StatePanel>

        <div v-if="loading" class="space-y-3">
          <div
            v-for="i in 4"
            :key="'sk-' + i"
            class="flex items-center gap-3 rounded-xl border border-(--border-subtle) p-4"
          >
            <div class="size-5 animate-pulse rounded bg-(--bg-muted)"></div>
            <div class="flex-1 space-y-2">
              <div class="h-4 w-32 animate-pulse rounded bg-(--bg-muted)"></div>
              <div class="h-3 w-48 animate-pulse rounded bg-(--bg-muted)"></div>
            </div>
          </div>
        </div>

        <StatePanel
          v-else-if="filteredOrders.length === 0"
          variant="plain"
          class="flex flex-col items-center justify-center py-12"
        >
          <div class="flex size-16 items-center justify-center rounded-2xl bg-(--bg-muted)">
            <AppIcon name="shopping-bag" class="size-8 text-(--text-muted)" />
          </div>
          <p class="mt-4 text-sm text-(--text-secondary)">
            {{ t('purchaseOrder.selection.emptyOrders') }}
          </p>
        </StatePanel>

        <div v-else role="listbox" aria-multiselectable="true" class="space-y-2">
          <StatePanel
            variant="plain"
            class="rounded-2xl border border-dashed border-(--border-color) bg-(--bg-card) px-4 py-3"
          >
            <div class="flex items-center gap-3 text-sm font-medium text-(--text-secondary)">
              <AppCheckbox :checked="isAllSelected" @change="toggleSelectAll" />
              <span>
                {{
                  isAllSelected
                    ? t('purchaseOrder.selection.deselectAll')
                    : t('purchaseOrder.selection.selectAll')
                }}
              </span>
              <StatusBadge v-if="isPartiallySelected" variant="info">
                {{ t('purchaseOrder.selection.partialSelected', '部分选中') }}
              </StatusBadge>
              <span class="ml-auto font-mono text-xs">{{ filteredOrders.length }}</span>
            </div>
          </StatePanel>

          <div
            v-for="order in filteredOrders"
            :key="order.id"
            :data-testid="`purchase-order-order-picker-row-${order.id}`"
            role="option"
            :aria-selected="isSelected(order.id)"
            tabindex="0"
            class="group flex cursor-pointer items-start gap-3 rounded-2xl border p-4 transition-colors focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:outline-none"
            :class="
              isSelected(order.id)
                ? 'border-primary bg-primary/5'
                : 'border-(--border-subtle) bg-(--bg-card) hover:border-(--border-color) hover:bg-(--bg-hover)'
            "
            @click="toggleSelect(order)"
            @keydown.enter.prevent="toggleSelect(order)"
            @keydown.space.prevent="toggleSelect(order)"
          >
            <div class="pt-0.5" @click.stop>
              <AppCheckbox
                :data-testid="`purchase-order-order-picker-checkbox-${order.id}`"
                :checked="isSelected(order.id)"
                @change="toggleSelect(order)"
              />
            </div>
            <div class="min-w-0 flex-1">
              <div class="flex items-center justify-between gap-2">
                <code
                  class="max-w-[11rem] truncate rounded-lg bg-(--bg-muted) px-2 py-0.5 font-mono text-xs text-(--text-secondary) sm:max-w-[15rem]"
                  :title="order.orderNo"
                >
                  {{ order.orderNo }}
                </code>
                <div class="flex shrink-0 items-center gap-1.5">
                  <span
                    class="rounded-full bg-(--bg-page) px-2 py-0.5 font-mono text-xs font-semibold text-(--text-main)"
                  >
                    ×{{ order.quantity || 1 }}
                  </span>
                  <AppButton
                    type="button"
                    variant="ghost"
                    size="sm"
                    :data-testid="`purchase-order-order-picker-detail-${order.id}`"
                    :aria-label="t('purchaseOrder.selection.viewOrderDetail', '查看订单详情')"
                    class="h-7 px-2 text-xs text-(--text-secondary)"
                    @click.stop="viewOrder(order)"
                  >
                    <template #icon-left>
                      <AppIcon name="eye" class="size-3.5" />
                    </template>
                    {{ t('purchaseOrder.selection.viewOrderDetail', '详情') }}
                  </AppButton>
                </div>
              </div>
              <div
                class="mt-1.5 line-clamp-2 text-sm font-medium break-all text-(--text-main)"
                :title="order.productName || '-'"
              >
                {{ order.productName || '-' }}
              </div>
              <div class="mt-1 flex items-center gap-2 text-xs text-(--text-secondary)">
                <span v-if="resolveCustomerName(order)" class="flex min-w-0 items-center gap-1">
                  <AppIcon name="user" class="size-3 shrink-0" />
                  <span class="truncate" :title="resolveCustomerName(order)">{{
                    resolveCustomerName(order)
                  }}</span>
                </span>
                <span
                  v-if="order.brand"
                  class="max-w-[9rem] truncate rounded bg-(--bg-muted) px-1.5 py-0.5"
                  :title="order.brand"
                >
                  {{ order.brand }}
                </span>
              </div>
            </div>
          </div>

          <div v-if="hasMoreOrders" class="flex justify-center pt-2">
            <AppButton
              type="button"
              variant="outline"
              size="sm"
              data-testid="purchase-order-order-picker-load-more"
              :loading="loadingMore"
              :disabled="loadingMore"
              @click="loadMoreOrders"
            >
              {{
                loadingMore
                  ? t('common.loadingMore', '正在加载...')
                  : t('common.loadMore', '加载更多')
              }}
            </AppButton>
          </div>
        </div>
      </div>
    </div>

    <template #footer>
      <ActionBar>
        <template #leading>
          <span v-if="selected.length > 0" class="text-sm text-(--text-secondary)">
            {{ t('purchaseOrder.selection.selectedCount', { count: selected.length }) }}
          </span>
        </template>
        <AppButton
          variant="secondary"
          :disabled="submitting"
          @click="handleCancel"
        >
          {{ t('common.cancel') }}
        </AppButton>
        <AppButton
          data-testid="purchase-order-order-picker-confirm"
          :disabled="selected.length === 0 || submitting"
          :loading="submitting"
          @click="confirm"
        >
          {{ t('common.confirm') }} ({{ selected.length }})
        </AppButton>
      </ActionBar>
    </template>
  </Modal>

  <OrderWorkflowModal
    v-model:show="showDetailModal"
    :order="viewingOrder"
    :hydrating="detailHydrating"
    :hydration-error="detailHydrationError"
    :commenting="commenting"
    @close="closeDetail"
    @retry="() => viewingOrder?.id && viewOrder(viewingOrder)"
    @comment="handleComment"
    @refresh="refreshOrderDetail"
  />
</template>

<script setup>
/**
 * 预定单选择弹窗 (OrderPickerModal)
 * ====================================
 *
 * 独立经 authFetchJson 拉取 confirmed 且未进入采购流程（none / unprocured）的客户订单，
 * 严禁调用全局单例 useOrders() 以避免污染 Keep-Alive 中的订单管理列表与分页状态。
 *
 * @module components/purchase-order/OrderPickerModal
 */

import { ref, computed, watch, useId } from 'vue';
import { useDebounceFn } from '@vueuse/core';
import { useI18n } from '@/composables/useI18n';
import { useAuth } from '@/composables/useAuth';
import { useToast } from '@/composables/useToast';
import { useOrderDetailViewer } from '@/composables/useOrderDetailViewer';
import { API } from '@/utils/constants';
import { isAbortError } from '@/utils/app-error';
import { extractErrorMessage } from '@/utils/api-helpers';
import ActionBar from '@/design-system/composed/ActionBar.vue';
import StatePanel from '@/design-system/composed/StatePanel.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppCheckbox from '@/components/ui/AppCheckbox.vue';
import OrderWorkflowModal from '@/components/order/OrderWorkflowModal.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import Modal from '@/components/ui/Modal.vue';
import SearchInput from '@/components/ui/SearchInput.vue';
import StatusBadge from '@/components/ui/StatusBadge.vue';

const AVAILABLE_PROCUREMENT_STATUSES = new Set(['', 'none', 'unprocured']);

const props = defineProps({
  /** 控制弹窗可见性 */
  visible: { type: Boolean, default: false },
  /** 已经被选中的订单 ID (排除重复选择) */
  excludeIds: { type: Array, default: () => [] },
  /** 父级异步提交态，提交期间锁定关闭与按钮 */
  submitting: { type: Boolean, default: false },
});

const emit = defineEmits(['close', 'confirm']);

const titleId = useId();
const { t } = useI18n();
const { authFetchJson } = useAuth();
const { addToast } = useToast();

// ─── 组件局部状态（与全局 useOrders 完全隔离）──────────────
const PAGE_LIMIT = 100;
const orders = ref([]);
const loading = ref(false);
const loadingMore = ref(false);
const loadError = ref('');
const searchQuery = ref('');
const selected = ref([]);
const currentPage = ref(1);
const totalPages = ref(1);
let listRequestId = 0;

const hasMoreOrders = computed(() => currentPage.value < totalPages.value);

const resolveCustomerName = (order) =>
  String(order?.customerName || order?.customer_name || order?.customer?.name || '').trim();

const fetchOrderDetail = async (id) => {
  try {
    const res = await authFetchJson(API.MANAGE_ORDER_BY_ID(id));
    if (res?.success) {
      return res.data || null;
    }
    addToast({ message: res?.error || res?.message || t('common.loadFailed'), type: 'error' });
    return null;
  } catch (error) {
    if (isAbortError(error)) return null;
    addToast({
      message: extractErrorMessage(error, t('common.networkError')),
      type: 'error',
    });
    return null;
  }
};

const postOrderComment = async (id, comment) => {
  try {
    const res = await authFetchJson(API.MANAGE_ORDER_COMMENT(id), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ comment }),
    });
    if (res?.success) {
      addToast({ message: res.message || t('common.saved', '已保存'), type: 'success' });
      return true;
    }
    addToast({ message: res?.error || res?.message || t('common.operationFailed'), type: 'error' });
    return false;
  } catch (error) {
    if (isAbortError(error)) return false;
    addToast({
      message: extractErrorMessage(error, t('common.networkError')),
      type: 'error',
    });
    return false;
  }
};

const {
  showDetailModal,
  viewingOrder,
  detailHydrating,
  detailHydrationError,
  commenting,
  viewOrder,
  closeDetail,
  refreshOrderDetail,
  handleComment,
} = useOrderDetailViewer({ getOrder: fetchOrderDetail, addComment: postOrderComment });

const handleCancel = () => {
  if (props.submitting) return;
  closeDetail();
  emit('close');
};

const handleModalVisibilityChange = (nextVisible) => {
  if (!nextVisible) {
    handleCancel();
  }
};

const loadAvailableOrders = async ({ page = 1, append = false } = {}) => {
  if (append && (loading.value || loadingMore.value)) return;
  const requestId = ++listRequestId;
  if (append) {
    loadingMore.value = true;
  } else {
    loading.value = true;
    currentPage.value = 1;
    totalPages.value = 1;
  }
  loadError.value = '';
  try {
    const params = new URLSearchParams({
      status: 'confirmed',
      procurementStatus: 'none',
      limit: String(PAGE_LIMIT),
      page: String(page),
    });
    const trimmed = String(searchQuery.value || '').trim();
    if (trimmed) {
      params.set('search', trimmed);
    }

    const res = await authFetchJson(`${API.MANAGE_ORDERS}?${params.toString()}`);
    if (requestId !== listRequestId || !props.visible) return;

    if (res?.success) {
      const incoming = Array.isArray(res.data) ? res.data : [];
      if (append) {
        const seen = new Set(orders.value.map((order) => order.id));
        orders.value = [
          ...orders.value,
          ...incoming.filter((order) => !seen.has(order.id)),
        ];
      } else {
        orders.value = incoming;
      }
      const nextPage = Number(res.pagination?.page ?? page);
      const nextTotalPages = Number(res.pagination?.totalPages ?? 1);
      currentPage.value = Number.isFinite(nextPage) && nextPage > 0 ? nextPage : page;
      totalPages.value =
        Number.isFinite(nextTotalPages) && nextTotalPages > 0 ? nextTotalPages : 1;
      return;
    }

    if (!append) {
      orders.value = [];
    }
    loadError.value = res?.error || res?.message || t('common.loadFailed', '加载订单失败');
  } catch (error) {
    if (requestId !== listRequestId || !props.visible) return;
    if (isAbortError(error)) return;
    if (!append) {
      orders.value = [];
    }
    loadError.value = extractErrorMessage(
      error,
      t('common.networkError', '加载订单失败，请重试')
    );
  } finally {
    if (requestId === listRequestId) {
      loading.value = false;
      loadingMore.value = false;
    }
  }
};

const loadMoreOrders = () => {
  if (!props.visible || !hasMoreOrders.value) return;
  return loadAvailableOrders({ page: currentPage.value + 1, append: true });
};

const retryLoadOrders = () => {
  if (orders.value.length > 0 && hasMoreOrders.value) {
    return loadMoreOrders();
  }
  return loadAvailableOrders({ page: 1, append: false });
};

const debouncedSearch = useDebounceFn(() => {
  if (!props.visible) return;
  loadAvailableOrders({ page: 1, append: false });
}, 250);

const normalizeOrderProgressStatus = (order) =>
  String(
    order?.displayStatus ||
      order?.display_status ||
      order?.procurementStatus ||
      order?.procurement_status ||
      'none'
  )
    .trim()
    .toLowerCase();

const isOrderAvailableForProcurement = (order) => {
  const progressStatus = normalizeOrderProgressStatus(order);
  return AVAILABLE_PROCUREMENT_STATUSES.has(progressStatus);
};

// ─── 前端过滤（与服务端搜索协同兜底）─────────────────────
const filteredOrders = computed(() => {
  let list = orders.value || [];

  if (props.excludeIds.length > 0) {
    const excludeSet = new Set(props.excludeIds);
    list = list.filter((o) => !excludeSet.has(o.id));
  }

  list = list.filter((o) => o.status === 'confirmed');
  list = list.filter(isOrderAvailableForProcurement);

  if (searchQuery.value.trim()) {
    const q = searchQuery.value.toLowerCase().trim();
    list = list.filter(
      (o) =>
        (o.orderNo || '').toLowerCase().includes(q) ||
        (o.productName || '').toLowerCase().includes(q) ||
        (o.brand || '').toLowerCase().includes(q) ||
        (o.sku || '').toLowerCase().includes(q) ||
        resolveCustomerName(o).toLowerCase().includes(q)
    );
  }

  return list;
});

// ─── 全选逻辑 ────────────────────────────────────────
const filteredOrderIdSet = computed(() => new Set(filteredOrders.value.map((order) => order.id)));
const selectedOrderIdSet = computed(() => new Set(selected.value.map((order) => order.id)));

const selectedFilteredCount = computed(() =>
  filteredOrders.value.reduce(
    (count, order) => count + (selectedOrderIdSet.value.has(order.id) ? 1 : 0),
    0
  )
);

const isAllSelected = computed(
  () =>
    filteredOrders.value.length > 0 && selectedFilteredCount.value === filteredOrders.value.length
);
const isPartiallySelected = computed(
  () => selectedFilteredCount.value > 0 && selectedFilteredCount.value < filteredOrders.value.length
);

const isSelected = (id) => selected.value.some((o) => o.id === id);

const toggleSelect = (order) => {
  const idx = selected.value.findIndex((o) => o.id === order.id);
  if (idx >= 0) {
    selected.value.splice(idx, 1);
  } else {
    selected.value.push(order);
  }
};

const toggleSelectAll = () => {
  if (isAllSelected.value) {
    selected.value = selected.value.filter((order) => !filteredOrderIdSet.value.has(order.id));
  } else {
    const next = new Map(selected.value.map((order) => [order.id, order]));
    for (const order of filteredOrders.value) {
      next.set(order.id, order);
    }
    selected.value = Array.from(next.values());
  }
};

// ─── 确认操作 ────────────────────────────────────────
const confirm = () => {
  if (props.submitting || selected.value.length === 0) return;
  closeDetail();
  emit('confirm', [...selected.value]);
};

// ─── 弹窗打开/关闭生命周期 ────────────────────────────
watch(
  () => props.visible,
  async (val) => {
    if (val) {
      selected.value = [];
      searchQuery.value = '';
      loadError.value = '';
      currentPage.value = 1;
      totalPages.value = 1;
      await loadAvailableOrders({ page: 1, append: false });
    } else {
      listRequestId += 1;
      loading.value = false;
      loadingMore.value = false;
      closeDetail();
    }
  }
);
</script>
