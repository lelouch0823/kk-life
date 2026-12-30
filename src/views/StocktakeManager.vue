<template>
  <div class="space-y-6">
    <!-- 权限不足状态 -->
    <PermissionDeniedState
      v-if="listErrorCode === ErrorCode.FORBIDDEN && !selectedStocktake"
      :title="t('stocktake.permissionDenied', '无权访问库存盘点')"
      :description="listError || t('stocktake.permissionDeniedDesc', '当前角色没有库存盘点权限')"
      home-to="/admin/forbidden"
      :home-text="t('common.viewDetails')"
      @retry="loadList"
    />

    <!-- ===== 列表视图 ===== -->
    <template v-else-if="!selectedStocktake">
      <DashboardShell :title="t('stocktake.title')" :description="t('stocktake.subtitle')">
        <template #actions>
          <AppButton variant="primary" size="sm" :loading="creating" @click="handleCreate">
            <template #icon-left>
              <AppIcon name="plus" class="size-4" />
            </template>
            {{ t('stocktake.action.create') }}
          </AppButton>
        </template>

        <template #summary>
          <StatGroup :columns="4">
            <MetricTile
              :label="t('stocktake.summary.total')"
              :value="summary.total"
              icon="clipboard-document-check"
              tone="primary"
              flat
            />
            <MetricTile
              :label="t('stocktake.summary.counting')"
              :value="summary.counting"
              icon="clock"
              tone="warning"
              flat
            />
            <MetricTile
              :label="t('stocktake.summary.adjusted')"
              :value="summary.adjusted"
              icon="check-circle"
              tone="success"
              flat
            />
            <MetricTile
              :label="t('stocktake.summary.diffItems')"
              :value="summary.diffItems"
              icon="exclamation-triangle"
              tone="danger"
              flat
            />
          </StatGroup>
        </template>

        <template #main>
          <!-- 筛选 -->
          <div
            class="mb-4 flex items-center gap-2 overflow-x-auto pb-0.5 sm:flex-wrap sm:overflow-visible sm:pb-0"
          >
            <AppButton
              v-for="f in statusFilters"
              :key="f.value"
              :variant="currentFilter === f.value ? 'primary' : 'ghost'"
              size="sm"
              @click="
                currentFilter = f.value;
                currentPage = 1;
                loadList();
              "
            >
              {{ f.label }}
            </AppButton>
          </div>

          <!-- 加载中 -->
          <div v-if="loadingList" class="space-y-4">
            <Skeleton v-for="i in 5" :key="i" class="h-16 rounded-2xl" />
          </div>

          <!-- 加载失败：与空数据明确区分并提供重试 -->
          <div
            v-else-if="listError"
            class="rounded-2xl border border-(--border-color) bg-(--bg-card) p-8"
          >
            <EmptyState
              icon="exclamation-triangle"
              :title="t('common.error.network_error')"
              :description="listError"
            >
              <template #action>
                <AppButton variant="secondary" :text="t('common.action.retry')" @click="loadList" />
              </template>
            </EmptyState>
          </div>

          <!-- 空状态 -->
          <div
            v-else-if="stocktakes.length === 0"
            class="rounded-2xl border border-(--border-color) bg-(--bg-card) p-8"
          >
            <EmptyState
              icon="clipboard-document-check"
              :title="t('stocktake.empty')"
              :description="t('stocktake.emptyHint')"
            />
          </div>

          <!-- 列表表格 -->
          <AppTable
            v-else
            :columns="listColumns"
            :data="stocktakes"
            :aria-label="t('stocktake.title')"
            virtual
            virtual-height="600px"
            :estimate-size="56"
            clickable
            no-border
            row-key="id"
            :min-rows="5"
            @row-click="(row) => openDetail(row.id)"
          >
            <template #cell-status="{ row }">
              <StatusBadge :variant="statusTone(row.status)">
                {{ formatStocktakeStatusLabel(t, row.status) }}
              </StatusBadge>
            </template>
            <template #cell-itemCount="{ row }">
              <span class="text-(--text-main)">{{ row.itemCount }}</span>
            </template>
            <template #cell-countedItems="{ row }">
              <span class="text-(--text-main)">{{ row.countedItems }}</span>
            </template>
            <template #cell-diffItems="{ row }">
              <span v-if="row.diffItems > 0" class="text-danger font-medium">{{
                row.diffItems
              }}</span>
              <span v-else class="text-secondary">0</span>
            </template>
            <template #cell-createdAt="{ row }">
              <span class="text-secondary">{{ formatDate(row.createdAt) }}</span>
            </template>
            <template #cell-notes="{ row }">
              <span class="max-w-[200px] truncate text-secondary">{{ row.notes || '-' }}</span>
            </template>
            <template #cell-actions>
              <AppIcon name="chevron-right" class="size-4 text-(--text-muted)" />
            </template>
          </AppTable>

          <!-- 分页（统一迁移至 Pagination 原语） -->
          <div
            v-if="totalPages > 1"
            class="mt-4 flex flex-wrap items-center justify-between gap-2 text-sm text-(--text-secondary)"
          >
            <span>{{ t('stocktake.pagination.total', { count: totalCount }) }}</span>
            <Pagination
              :current-page="currentPage"
              :total-pages="totalPages"
              @change="handlePageChange"
            />
          </div>
        </template>
      </DashboardShell>
    </template>

    <!-- ===== 详情视图 ===== -->
    <template v-else>
      <DashboardShell
        :title="t('stocktake.detail.title')"
        :description="`#${selectedStocktake.id.slice(0, 8)}`"
      >
        <template #actions>
          <div class="flex items-center gap-2">
            <AppButton variant="ghost" size="sm" @click="handleBackToList">
              <template #icon-left>
                <AppIcon name="arrow-left" class="size-4" />
              </template>
              {{ t('stocktake.action.back') }}
            </AppButton>

            <template v-if="selectedStocktake.status === 'counting'">
              <AppButton variant="primary" size="sm" :loading="adjusting" @click="handleAdjust">
                <template #icon-left>
                  <AppIcon name="check-circle" class="size-4" />
                </template>
                {{ t('stocktake.action.adjust') }}
              </AppButton>
            </template>

            <template
              v-if="selectedStocktake.status === 'draft' || selectedStocktake.status === 'counting'"
            >
              <AppButton
                variant="ghost"
                size="sm"
                class="text-danger hover:bg-(--color-danger-bg)"
                :loading="cancelling"
                @click="handleCancel"
              >
                {{ t('stocktake.action.cancel') }}
              </AppButton>
            </template>
          </div>
        </template>

        <template #summary>
          <StatGroup :columns="3">
            <MetricTile
              :label="t('stocktake.table.status')"
              :value="formatStocktakeStatusLabel(t, selectedStocktake.status)"
              icon="information-circle"
              :tone="statusTone(selectedStocktake.status)"
              flat
            />
            <MetricTile
              :label="t('stocktake.detail.total', { count: selectedStocktake.items.length })"
              :value="`${countedCount}/${selectedStocktake.items.length}`"
              icon="clipboard-document-check"
              tone="primary"
              flat
            />
            <MetricTile
              :label="t('stocktake.summary.diffItems')"
              :value="diffCount"
              icon="exclamation-triangle"
              :tone="diffCount > 0 ? 'danger' : 'success'"
              flat
            />
          </StatGroup>
        </template>

        <template #main>
          <!-- 盘点明细表格 -->
          <AppTable
            :columns="detailColumns"
            :data="selectedStocktake.items"
            :aria-label="t('stocktake.detail.title')"
            virtual
            virtual-height="600px"
            :estimate-size="60"
            no-border
            row-key="id"
            :min-rows="5"
            :row-class="
              (row) => (row.difference != null && row.difference !== 0 ? 'bg-danger/5' : '')
            "
          >
            <template #cell-product="{ row }">
              <div class="text-(--text-main)">
                <div class="font-medium">{{ row.productName }}</div>
                <div v-if="row.optionsValues" class="text-xs text-secondary">
                  {{ formatVariantLabel(row.optionsValues) }}
                </div>
              </div>
            </template>
            <template #cell-sku="{ row }">
              <span class="font-mono text-xs text-secondary">{{ row.sku }}</span>
            </template>
            <template #cell-systemQty="{ row }">
              <span class="text-(--text-main)">{{ row.systemQty }}</span>
            </template>
            <template #cell-actualQty="{ row }">
              <template v-if="isEditing">
                <AppInput
                  v-model="editValues[row.id]"
                  type="number"
                  numeric
                  min="0"
                  step="1"
                  size="sm"
                  class="!w-24"
                  :placeholder="t('stocktake.form.actualQtyPlaceholder')"
                />
              </template>
              <template v-else>
                <span :class="{ 'font-medium': row.actualQty != null }">
                  {{ row.actualQty != null ? row.actualQty : '-' }}
                </span>
              </template>
            </template>
            <template #cell-difference="{ row }">
              <template v-if="row.difference != null">
                <span
                  class="font-medium"
                  :class="{
                    'text-success': row.difference > 0,
                    'text-danger': row.difference < 0,
                    'text-secondary': row.difference === 0,
                  }"
                >
                  {{ row.difference > 0 ? '+' : '' }}{{ row.difference }}
                </span>
              </template>
              <template v-else>-</template>
            </template>
            <template #cell-notes="{ row }">
              <span class="text-secondary">{{ row.notes || '-' }}</span>
            </template>
          </AppTable>

          <!-- 编辑操作栏 -->
          <div
            v-if="isEditing"
            class="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-primary/20 bg-primary/5 p-4"
          >
            <span class="text-sm text-secondary">
              {{ t('stocktake.detail.counted') }}: {{ editingCountedCount }} /
              {{ selectedStocktake.items.length }}
            </span>
            <div class="flex items-center gap-2">
              <AppButton variant="ghost" size="sm" :disabled="saving" @click="isEditing = false">
                {{ t('common.cancel') }}
              </AppButton>
              <AppButton
                variant="primary"
                size="sm"
                :loading="saving"
                :disabled="saving"
                @click="handleSaveItems"
              >
                {{ t('stocktake.action.save') }}
              </AppButton>
            </div>
          </div>

          <!-- 非编辑状态下的操作 -->
          <div
            v-else-if="
              selectedStocktake.status === 'draft' || selectedStocktake.status === 'counting'
            "
            class="mt-4 flex justify-end"
          >
            <AppButton variant="primary" size="sm" @click="startEditing">
              <template #icon-left>
                <AppIcon name="pencil" class="size-4" />
              </template>
              {{ t('stocktake.action.startEntry') }}
            </AppButton>
          </div>
        </template>
      </DashboardShell>
    </template>

    <!-- 确认对话框 -->
    <ConfirmDialog
      v-model="showAdjustConfirm"
      type="warning"
      :title="t('stocktake.confirm.adjustTitle')"
      :message="adjustConfirmMessage"
      :confirm-text="t('stocktake.action.confirmAdjust')"
      :loading="adjusting"
      @confirm="confirmAdjust"
    />
    <ConfirmDialog
      v-model="showCancelConfirm"
      type="danger"
      :title="t('stocktake.confirm.cancelTitle')"
      :message="t('stocktake.confirm.cancelMessage')"
      :confirm-text="t('stocktake.action.confirmCancel')"
      :loading="cancelling"
      @confirm="confirmCancel"
    />
  </div>
</template>

<script setup>
import { ref, computed, watch, onMounted, onActivated, onDeactivated, onUnmounted } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useAIPageContext } from '@/composables/useAIPageContext';
import { useToast } from '@/composables/useToast';
import { useAuth } from '@/composables/useAuth';
import { useAppRefreshBus } from '@/composables/useAppRefreshBus';
import { isDefiniteClientRejection } from '@/composables/useDomainCommand';
import { API } from '@/utils/constants';
import { ErrorCode } from '@/utils/error-codes';
import { classifyError, extractErrorMessage } from '@/utils/api-helpers';
import { createIdempotencyKeyTracker } from '@/utils/idempotency';
import DashboardShell from '@/design-system/patterns/DashboardShell.vue';
import StatGroup from '@/design-system/composed/StatGroup.vue';
import MetricTile from '@/design-system/composed/MetricTile.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppInput from '@/components/ui/AppInput.vue';
import AppTable from '@/components/ui/AppTable.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
import Pagination from '@/components/ui/Pagination.vue';
import Skeleton from '@/components/ui/Skeleton.vue';
import EmptyState from '@/components/ui/EmptyState.vue';
import PermissionDeniedState from '@/components/ui/PermissionDeniedState.vue';
import StatusBadge from '@/components/ui/StatusBadge.vue';
import { formatDate } from '@/utils/formatters';
import { formatStocktakeStatusLabel } from '@/utils/display-labels';

const { t } = useI18n();
const { addToast } = useToast();
const { authFetchJson } = useAuth();
const { publishDomainRefresh, subscribeModule, getTopicVersion } = useAppRefreshBus();

const STOCKTAKE_ITEM_BATCH_SIZE = 500;
const STOCKTAKE_MAX_ACTUAL_QTY = 999999;

// ─── 列表状态 ───────────────────────────────────────────

const stocktakes = ref([]);
const loadingList = ref(false);
const listError = ref('');
const listErrorCode = ref(null);
const creating = ref(false);
const currentPage = ref(1);
const totalCount = ref(0);
const currentFilter = ref('');
const pageSize = 20;
let listRequestId = 0;
let detailRequestId = 0;
const detailDirty = ref(false);

const totalPages = computed(() => Math.ceil(totalCount.value / pageSize) || 1);

const handlePageChange = (page) => {
  if (page === currentPage.value) return;
  currentPage.value = page;
  loadList();
};

// 概览统计必须基于全量数据（服务端聚合），不能基于当前页 20 条 ——
// 否则"盘点中/已调整/差异项"卡片会随翻页变化，与"总计"口径不一致
const serverSummary = ref(null);
const summary = computed(() => {
  if (serverSummary.value) {
    return {
      total: serverSummary.value.total ?? 0,
      counting: serverSummary.value.counting ?? 0,
      adjusted: serverSummary.value.adjusted ?? 0,
      diffItems: serverSummary.value.diffItems ?? 0,
    };
  }
  const items = stocktakes.value;
  return {
    total: totalCount.value,
    counting: items.filter((s) => s.status === 'counting').length,
    adjusted: items.filter((s) => s.status === 'adjusted').length,
    diffItems: items.reduce((sum, s) => sum + (s.diffItems || 0), 0),
  };
});

const statusFilters = computed(() => [
  { value: '', label: t('stocktake.filter.all') },
  { value: 'draft', label: t('stocktake.filter.draft') },
  { value: 'counting', label: t('stocktake.filter.counting') },
  { value: 'adjusted', label: t('stocktake.filter.adjusted') },
  { value: 'cancelled', label: t('stocktake.filter.cancelled') },
]);

const listColumns = computed(() => [
  { key: 'status', label: t('stocktake.table.status') },
  { key: 'itemCount', label: t('stocktake.table.itemCount') },
  { key: 'countedItems', label: t('stocktake.table.countedItems'), class: 'hidden md:table-cell' },
  { key: 'diffItems', label: t('stocktake.table.diffItems'), class: 'hidden md:table-cell' },
  { key: 'createdAt', label: t('stocktake.table.createdAt'), class: 'hidden lg:table-cell' },
  { key: 'notes', label: t('stocktake.table.notes'), class: 'hidden lg:table-cell' },
  { key: 'actions', label: '' },
]);

const detailColumns = computed(() => [
  { key: 'product', label: t('stocktake.detail.product') },
  { key: 'sku', label: t('stocktake.detail.sku'), class: 'hidden md:table-cell' },
  { key: 'systemQty', label: t('stocktake.detail.systemQty'), class: 'hidden md:table-cell' },
  { key: 'actualQty', label: t('stocktake.detail.actualQty') },
  { key: 'difference', label: t('stocktake.detail.difference') },
  { key: 'notes', label: t('stocktake.detail.notes'), class: 'hidden lg:table-cell' },
]);

// ─── 详情状态 ───────────────────────────────────────────

const selectedStocktake = ref(null);
useAIPageContext({
  path: '/admin/stocktakes',
  pageTitle: () => t('router.stocktakes', '库存盘点'),
  selectedId: () => (selectedStocktake.value?.id ? String(selectedStocktake.value.id) : null),
  selectedType: () => (selectedStocktake.value?.id ? 'stocktake' : null),
});
const isEditing = ref(false);
const editValues = ref({});
const saving = ref(false);
const adjusting = ref(false);
const cancelling = ref(false);
const showAdjustConfirm = ref(false);
const showCancelConfirm = ref(false);
const createStocktakeIdem = createIdempotencyKeyTracker();
const saveBatchIdemTrackers = new Map();
const adjustStocktakeIdem = createIdempotencyKeyTracker();
const cancelStocktakeIdem = createIdempotencyKeyTracker();

const resetSaveBatchTrackers = () => {
  saveBatchIdemTrackers.forEach((tracker) => tracker.reset());
  saveBatchIdemTrackers.clear();
};

const getSaveBatchTracker = (batchIndex) => {
  let tracker = saveBatchIdemTrackers.get(batchIndex);
  if (!tracker) {
    tracker = createIdempotencyKeyTracker();
    saveBatchIdemTrackers.set(batchIndex, tracker);
  }
  return tracker;
};

watch(showAdjustConfirm, (open) => {
  if (!open) adjustStocktakeIdem.reset();
});
watch(showCancelConfirm, (open) => {
  if (!open) cancelStocktakeIdem.reset();
});

const editingCountedCount = computed(() => {
  return Object.values(editValues.value).filter((v) => v !== '' && v != null).length;
});

const countedCount = computed(() => {
  if (!selectedStocktake.value) return 0;
  return selectedStocktake.value.items.filter((i) => i.actualQty != null).length;
});

const diffCount = computed(() => {
  if (!selectedStocktake.value) return 0;
  return selectedStocktake.value.items.filter((i) => i.difference != null && i.difference !== 0)
    .length;
});

// 调整库存确认文案：
// - 快照 0 差异时仍允许提交，以触发后端 INV-06 按 counted_at 水位重算盘后漂移并流转为 adjusted 终态；
// - 部分盘点也允许调整（后端只调整 actual_qty 非空的行且幂等标记 adjusted_at），
//   但必须让用户明确知道有多少项未盘、不会被调整，避免差异被静默固化。
const adjustConfirmMessage = computed(() => {
  if (!selectedStocktake.value) return t('stocktake.confirm.adjustMessage');
  const uncounted = selectedStocktake.value.items.length - countedCount.value;
  if (diffCount.value === 0) {
    if (uncounted <= 0) {
      return t(
        'stocktake.confirm.adjustNoDiffMessage',
        '当前快照无差异，提交后将按最新库存基线校验盘后变动并完结盘点单。此操作不可撤销，确定继续吗？'
      );
    }
    return t('stocktake.confirm.adjustNoDiffPartialMessage', {
      uncounted,
      counted: countedCount.value,
      total: selectedStocktake.value.items.length,
    });
  }
  if (uncounted <= 0) return t('stocktake.confirm.adjustMessage');
  return t('stocktake.confirm.adjustPartialMessage', {
    uncounted,
    counted: countedCount.value,
    total: selectedStocktake.value.items.length,
  });
});

// ─── 加载列表 ───────────────────────────────────────────

let lastInventoryVersion = getTopicVersion('inventory');

async function loadList() {
  const reqId = ++listRequestId;
  loadingList.value = true;
  listError.value = '';
  listErrorCode.value = null;
  try {
    const params = new URLSearchParams({
      page: String(currentPage.value),
      limit: String(pageSize),
    });
    if (currentFilter.value) params.set('status', currentFilter.value);

    const resp = await authFetchJson(`${API.MANAGE_STOCKTAKES}?${params}`);
    if (reqId !== listRequestId) return;
    stocktakes.value = resp.data || [];
    totalCount.value = Number(resp.pagination?.total ?? resp.total ?? 0);
    if (resp.summary) {
      serverSummary.value = resp.summary;
    }
    lastInventoryVersion = getTopicVersion('inventory');
  } catch (err) {
    if (reqId !== listRequestId) return;
    stocktakes.value = [];
    listErrorCode.value = classifyError(err);
    listError.value = extractErrorMessage(err, t('common.networkError'));
  } finally {
    if (reqId === listRequestId) {
      loadingList.value = false;
    }
  }
}

// ─── 创建盘点 ───────────────────────────────────────────

async function handleCreate() {
  if (creating.value) return;
  creating.value = true;
  try {
    const payload = { notes: null };
    const idempotencyKey = createStocktakeIdem.resolve({ action: 'create', payload });
    const resp = await authFetchJson(API.MANAGE_STOCKTAKES, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify(payload),
    });
    createStocktakeIdem.reset();
    addToast({ message: t('stocktake.toast.created'), type: 'success' });
    await loadList();
    if (resp.data?.id) {
      await openDetail(resp.data.id);
    }
  } catch (err) {
    if (isDefiniteClientRejection(err)) {
      createStocktakeIdem.reset();
    }
    addToast({ message: extractErrorMessage(err, t('common.operationFailed')), type: 'error' });
  } finally {
    creating.value = false;
  }
}

// ─── 打开详情与返回列表 ─────────────────────────────────

async function openDetail(id) {
  const reqId = ++detailRequestId;
  try {
    const resp = await authFetchJson(API.MANAGE_STOCKTAKE_BY_ID(id));
    if (reqId !== detailRequestId) return;
    selectedStocktake.value = resp.data;
    isEditing.value = false;
    editValues.value = {};
    resetSaveBatchTrackers();
  } catch (err) {
    if (reqId !== detailRequestId) return;
    addToast({ message: extractErrorMessage(err, t('common.loadFailed')), type: 'error' });
  }
}

async function handleBackToList() {
  detailRequestId += 1;
  selectedStocktake.value = null;
  isEditing.value = false;
  editValues.value = {};
  resetSaveBatchTrackers();
  if (detailDirty.value) {
    detailDirty.value = false;
    await loadList();
  }
}

// ─── 编辑明细 ───────────────────────────────────────────

function startEditing() {
  if (!selectedStocktake.value) return;
  // 只预填已录入实盘的行；预填全部行会让"已点 X/Y"恒等于总数，进度失真
  const values = {};
  for (const item of selectedStocktake.value.items) {
    if (item.actualQty != null) {
      values[item.id] = item.actualQty;
    }
  }
  editValues.value = values;
  resetSaveBatchTrackers();
  isEditing.value = true;
}

async function handleSaveItems() {
  if (saving.value || !selectedStocktake.value) return;
  saving.value = true;
  try {
    const entries = Object.entries(editValues.value).filter(([, qty]) => qty != null && qty !== '');
    const items = entries.map(([itemId, actualQty]) => ({
      itemId,
      actualQty: Number(actualQty),
    }));

    // 实盘数量须为非负整数且不超过后端校验上限
    if (
      items.some(
        (item) =>
          !Number.isFinite(item.actualQty) ||
          !Number.isInteger(item.actualQty) ||
          item.actualQty < 0 ||
          item.actualQty > STOCKTAKE_MAX_ACTUAL_QTY
      )
    ) {
      addToast({ message: t('stocktake.toast.invalidQty'), type: 'warning' });
      return;
    }

    if (items.length === 0) {
      // 全部为空时不能静默返回：退出编辑态并提示，否则像"点了没反应"
      isEditing.value = false;
      addToast({
        message: t('stocktake.toast.nothingCounted', '尚未填写任何实盘数量'),
        type: 'info',
      });
      return;
    }

    const stocktakeId = selectedStocktake.value.id;
    // 后端单次上限 500 条：自动切片串行提交并按批次独立跟踪幂等键
    for (
      let offset = 0, batchIndex = 0;
      offset < items.length;
      offset += STOCKTAKE_ITEM_BATCH_SIZE, batchIndex += 1
    ) {
      const batchItems = items.slice(offset, offset + STOCKTAKE_ITEM_BATCH_SIZE);
      const tracker = getSaveBatchTracker(batchIndex);
      const idempotencyKey = tracker.resolve({
        action: 'saveItems',
        stocktakeId,
        batchIndex,
        items: batchItems,
      });
      try {
        await authFetchJson(API.MANAGE_STOCKTAKE_ITEMS(stocktakeId), {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': idempotencyKey,
          },
          body: JSON.stringify({ items: batchItems }),
        });
      } catch (batchErr) {
        if (isDefiniteClientRejection(batchErr)) {
          tracker.reset();
        }
        throw batchErr;
      }
    }

    resetSaveBatchTrackers();
    detailDirty.value = true;
    addToast({ message: t('stocktake.toast.updated'), type: 'success' });
    isEditing.value = false;

    // 重新加载详情
    await openDetail(stocktakeId);
  } catch (err) {
    addToast({ message: extractErrorMessage(err, t('common.operationFailed')), type: 'error' });
  } finally {
    saving.value = false;
  }
}

// ─── 调整库存 ───────────────────────────────────────────

function handleAdjust() {
  showAdjustConfirm.value = true;
}

async function confirmAdjust() {
  if (adjusting.value || !selectedStocktake.value) return;
  adjusting.value = true;
  try {
    const stocktakeId = selectedStocktake.value.id;
    const idempotencyKey = adjustStocktakeIdem.resolve({
      action: 'adjust',
      stocktakeId,
    });
    await authFetchJson(API.MANAGE_STOCKTAKE_ADJUST(stocktakeId), {
      method: 'POST',
      headers: { 'Idempotency-Key': idempotencyKey },
    });
    adjustStocktakeIdem.reset();
    detailDirty.value = false;
    addToast({ message: t('stocktake.toast.adjusted'), type: 'success' });
    showAdjustConfirm.value = false;
    publishDomainRefresh('inventory');
    await openDetail(stocktakeId);
    await loadList();
  } catch (err) {
    if (isDefiniteClientRejection(err)) {
      adjustStocktakeIdem.reset();
    }
    // 透出后端业务错误（如"盘点调整正在执行中"），不能统一吞成固定文案
    addToast({
      message: extractErrorMessage(err, t('stocktake.toast.adjustFailed')),
      type: 'error',
    });
  } finally {
    adjusting.value = false;
  }
}

// ─── 取消盘点 ───────────────────────────────────────────

function handleCancel() {
  showCancelConfirm.value = true;
}

async function confirmCancel() {
  if (cancelling.value || !selectedStocktake.value) return;
  cancelling.value = true;
  try {
    const stocktakeId = selectedStocktake.value.id;
    const idempotencyKey = cancelStocktakeIdem.resolve({
      action: 'cancel',
      stocktakeId,
    });
    await authFetchJson(API.MANAGE_STOCKTAKE_CANCEL(stocktakeId), {
      method: 'POST',
      headers: { 'Idempotency-Key': idempotencyKey },
    });
    cancelStocktakeIdem.reset();
    detailDirty.value = false;
    addToast({ message: t('stocktake.toast.cancelled'), type: 'success' });
    showCancelConfirm.value = false;
    selectedStocktake.value = null;
    await loadList();
  } catch (err) {
    if (isDefiniteClientRejection(err)) {
      cancelStocktakeIdem.reset();
    }
    addToast({ message: extractErrorMessage(err, t('common.operationFailed')), type: 'error' });
  } finally {
    cancelling.value = false;
  }
}

// ─── 工具函数 ───────────────────────────────────────────

function statusTone(status) {
  const map = { draft: 'muted', counting: 'warning', adjusted: 'success', cancelled: 'muted' };
  return map[status] || 'muted';
}

function formatVariantLabel(optionsValues) {
  if (!optionsValues) return '';
  try {
    const parsed = typeof optionsValues === 'string' ? JSON.parse(optionsValues) : optionsValues;
    if (!parsed || typeof parsed !== 'object') return '';
    return Object.values(parsed)
      .map((val) => String(val ?? '').trim())
      .filter(Boolean)
      .join(' / ');
  } catch {
    return typeof optionsValues === 'string' ? optionsValues.trim() : '';
  }
}

// ─── 初始化与 Keep-Alive 版本脏标补刷 ────────────────────

let hasMountedOnce = false;
let stopInventorySubscription = null;

const startRefreshSubscription = () => {
  if (stopInventorySubscription) return;
  stopInventorySubscription = subscribeModule('inventory', () => {
    if (!selectedStocktake.value) {
      void loadList();
    }
  });
};

const stopRefreshSubscription = () => {
  stopInventorySubscription?.();
  stopInventorySubscription = null;
};

onMounted(() => {
  hasMountedOnce = true;
  startRefreshSubscription();
  void loadList();
});

onActivated(() => {
  startRefreshSubscription();
  if (!hasMountedOnce) return;
  if (getTopicVersion('inventory') !== lastInventoryVersion && !selectedStocktake.value) {
    void loadList();
  }
});

onDeactivated(() => {
  stopRefreshSubscription();
});

onUnmounted(() => {
  stopRefreshSubscription();
});
</script>
