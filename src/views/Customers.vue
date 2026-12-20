<template>
  <ManagementListShell
    :title="t('customer.manage.title')"
    :description="t('customer.manage.subtitle')"
  >
    <template #actions>
      <!-- 导入客户 -->
      <AppButton variant="outline" size="sm" class="!h-9" @click="showImportModal = true">
        <template #icon-left>
          <AppIcon name="arrow-up-tray" class="size-4" />
        </template>
        {{ t('customer.manage.importCustomers') }}
      </AppButton>

      <!-- 导出下拉菜单（统一迁移至 DropdownMenu 原语） -->
      <DropdownMenu
        placement="bottom-end"
        :disabled="exporting"
        :items="exportMenuItems"
        :aria-label="t('customer.manage.exportAll')"
      >
        <template #trigger="{ open, triggerAttrs }">
          <AppButton
            variant="outline"
            size="sm"
            class="!h-9"
            :disabled="exporting"
            v-bind="triggerAttrs"
          >
            <template #icon-left>
              <AppIcon
                :name="exporting ? 'spinner' : 'arrow-down-tray'"
                :class="['size-4', { 'animate-spin': exporting }]"
              />
            </template>
            {{ t('customer.manage.exportAll') }}
            <template #icon-right>
              <AppIcon
                name="chevron-down"
                class="size-3.5 transition-transform duration-150 motion-reduce:transition-none"
                :class="{ 'rotate-180': open }"
              />
            </template>
          </AppButton>
        </template>
      </DropdownMenu>

      <AppButton
        variant="primary"
        size="sm"
        class="!h-9"
        :text="t('customer.manage.addCustomer')"
        @click="openCreateModal"
      >
        <template #icon-left>
          <AppIcon name="plus" class="size-4" />
        </template>
      </AppButton>
    </template>

    <template #filters>
      <SearchInput
        v-model="searchQuery"
        :placeholder="t('customer.manage.searchPlaceholder')"
        :debounce="300"
        class="w-full sm:w-64"
        @search="handleSearch"
      />
    </template>

    <template #content>
      <div class="flex h-full min-h-[28rem] overflow-hidden">
        <div
          v-if="errorCode === ErrorCode.FORBIDDEN"
          class="flex w-full items-center justify-center p-8"
        >
          <PermissionDeniedState
            :title="t('customer.manage.permissionDenied')"
            :description="error || t('customer.manage.permissionDeniedDesc')"
            home-to="/admin/forbidden"
            :home-text="t('common.viewDetails')"
            @retry="loadCustomers"
          />
        </div>
        <template v-else>
          <!-- Left Side: Main Content -->
          <div class="flex min-w-0 flex-1 flex-col">
            <!-- 非 403 加载失败提示条（提供重试，避免与空态混淆） -->
            <div
              v-if="error && !loading"
              class="flex items-center justify-between gap-2 border-b border-(--border-danger) bg-(--color-danger-bg) px-4 py-2.5 text-xs text-(--color-danger-text)"
            >
              <span>{{ error }}</span>
              <AppButton variant="ghost" size="sm" @click="loadCustomers">
                {{ t('common.action.retry', '重试') }}
              </AppButton>
            </div>

            <!-- 客户列表 -->
            <div class="flex-1 overflow-auto p-4 lg:p-0">
              <!-- 桌面端表格 (lg+) -->
              <div class="hidden size-full lg:block">
                <AppTable
                  :columns="columns"
                  :data="customers"
                  :loading="loading"
                  :aria-label="t('customer.manage.title')"
                  table-min-width="920px"
                  :empty-text="t('customer.manage.empty')"
                  :row-class="getRowClass"
                  :virtual="customers.length > 50"
                  no-border
                  clickable
                  @row-click="openDetail"
                >
                  <!-- 复选框列头 -->
                  <template #header-selection>
                    <div class="flex items-center justify-center">
                      <AppCheckbox
                        :checked="isAllSelected"
                        :indeterminate="isPartialSelected"
                        :aria-label="t('common.selectAll', '全选')"
                        @change="toggleSelectAll"
                      />
                    </div>
                  </template>

                  <!-- 复选框列内容 -->
                  <template #cell-selection="{ row }">
                    <div class="flex items-center justify-center" @click.stop>
                      <AppCheckbox
                        :checked="isIdSelected(row.id)"
                        :aria-label="t('common.selectRow', '选择该行')"
                        @change="toggleSelect(row.id)"
                      />
                    </div>
                  </template>

                  <template #cell-name="{ row }">
                    <span class="font-medium text-(--text-main)">{{ row.name }}</span>
                  </template>

                  <template #cell-contact="{ row }">
                    <div class="flex flex-col gap-1 text-(--text-secondary)">
                      <!-- 电话 -->
                      <div v-if="row.phone" class="flex items-center gap-1">
                        <AppIcon name="phone" class="size-3 shrink-0" />
                        <span>{{ row.phone }}</span>
                      </div>
                      <!-- 邮箱 -->
                      <div v-if="row.email" class="flex items-center gap-1">
                        <AppIcon name="envelope" class="size-3 shrink-0" />
                        <span class="max-w-[180px] truncate" :title="row.email">{{
                          row.email
                        }}</span>
                      </div>
                      <!-- 无联系方式 -->
                      <span v-if="!row.phone && !row.email" class="text-(--text-muted)">-</span>
                    </div>
                  </template>

                  <template #cell-company="{ value }">
                    <span class="text-(--text-secondary)">{{ value || '-' }}</span>
                  </template>

                  <template #cell-segment="{ row }">
                    <StatusBadge
                      v-if="row.segment && row.segment !== 'new'"
                      :variant="segmentVariantMap[row.segment] || 'info'"
                      dot
                    >
                      {{ formatCustomerSegmentLabel(t, row.segment) }}
                    </StatusBadge>
                    <span v-else class="text-xs text-(--text-muted)">-</span>
                  </template>

                  <template #cell-tags="{ value }">
                    <div class="flex flex-wrap gap-1">
                      <StatusBadge v-for="tag in value" :key="tag" variant="primary">
                        {{ tag }}
                      </StatusBadge>
                    </div>
                  </template>

                  <template #cell-createdAt="{ value }">
                    <span class="text-xs text-(--text-secondary)">{{ formatDate(value) }}</span>
                  </template>

                  <template #cell-actions="{ row }">
                    <div class="flex justify-end pr-4" @click.stop>
                      <AppButton
                        variant="ghost"
                        size="sm"
                        class="p-1.5! opacity-70 group-hover:opacity-100 group-focus-within:opacity-100"
                        :aria-label="t('common.edit')"
                        :title="t('common.edit')"
                        @click="openEditModal(row)"
                      >
                        <template #icon-left>
                          <AppIcon name="pencil-square" class="size-4" />
                        </template>
                      </AppButton>
                    </div>
                  </template>

                  <!-- 分页 -->
                  <template #footer>
                    <div
                      v-if="pagination.totalPages > 1"
                      class="flex w-full items-center justify-between"
                    >
                      <span class="text-sm text-(--text-secondary)">
                        {{ t('common.total') }}: {{ pagination.total }}
                      </span>
                      <Pagination
                        :current-page="pagination.page"
                        :total-pages="pagination.totalPages"
                        @change="changePage"
                      />
                    </div>
                  </template>
                </AppTable>
              </div>

              <!-- 移动端列表 (<lg) -->
              <div class="lg:hidden">
                <CustomerCards
                  :data="customers"
                  :loading="loading"
                  @detail="openDetail"
                  @edit="openEditModal"
                />
                <!-- 移动端分页 -->
                <div v-if="pagination.totalPages > 1" class="mt-4 flex justify-center pb-4">
                  <Pagination
                    :current-page="pagination.page"
                    :total-pages="pagination.totalPages"
                    @change="changePage"
                  />
                </div>
              </div>
            </div>
          </div>

          <!-- Right Side: Detail Panel (Desktop Push — 严格按断点单实例挂载，杜绝桌面后台偷开 Teleport Modal) -->
          <div
            v-if="showDetailPanel && isDesktop"
            class="flex w-96 shrink-0 flex-col border-l border-(--border-color) bg-(--bg-card) transition-[width,opacity] duration-300 ease-out-expo motion-reduce:transition-none"
          >
            <CustomerDetailContent
              :customer="viewingCustomer"
              @close="showDetailPanel = false"
              @refresh="loadCustomers"
              @edit="openEditModal"
            />
          </div>

          <!-- Mobile Overlay Panel（仅窄屏挂载） -->
          <CustomerDetailPanel
            v-else-if="showDetailPanel && !isDesktop"
            v-model="showDetailPanel"
            :customer="viewingCustomer"
            @refresh="loadCustomers"
            @edit="openEditModal"
          />
        </template>
      </div>
    </template>

    <!-- 客户表单弹窗 -->
    <Modal
      v-model="showFormModal"
      :title="editingId ? t('customer.manage.editTitle') : t('customer.manage.createTitle')"
      :closable="!formSubmitting"
      :close-on-backdrop="!formSubmitting"
    >
      <CustomerForm
        v-if="showFormModal"
        :initial-data="editingCustomer"
        :submitting="formSubmitting"
        @submit="handleFormSubmit"
        @cancel="showFormModal = false"
      />
    </Modal>

    <!-- 批量添加标签弹窗 -->
    <Modal
      v-model="showTagModal"
      :title="t('customer.manage.batchAddTag')"
      :closable="!batchTagProcessing"
      :close-on-backdrop="!batchTagProcessing"
    >
      <div class="space-y-4 p-4">
        <p class="text-sm text-(--text-secondary)">
          {{
            t('customer.manage.batchAddTagConfirm', {
              count: selectedIds.length,
              tag: newTag || '...',
            })
          }}
        </p>
        <div>
          <AppInput
            v-model="newTag"
            :label="t('customer.form.tags')"
            :placeholder="t('customer.manage.tagInputPlaceholder')"
            @keydown.enter="handleBatchAddTag"
          />
        </div>
        <div class="flex justify-end gap-2">
          <AppButton variant="ghost" size="sm" @click="showTagModal = false">
            {{ t('common.cancel') }}
          </AppButton>
          <AppButton
            variant="primary"
            size="sm"
            :disabled="!newTag.trim() || batchTagProcessing"
            @click="handleBatchAddTag"
          >
            <template #icon-left>
              <AppIcon v-if="batchTagProcessing" name="spinner" class="size-4 animate-spin" />
            </template>
            {{ t('common.confirm') }}
          </AppButton>
        </div>
      </div>
    </Modal>

    <!-- 客户导入弹窗 -->
    <CustomerImportModal v-model="showImportModal" @imported="handleCustomersImported" />

    <!-- 批量操作浮动栏 -->
    <FloatingSelectionBar :visible="selectedIds.length > 0">
      <template #summary>
        <span class="text-sm font-medium text-(--text-main)">
          {{ t('customer.manage.selectedCount', { count: selectedIds.length }) }}
        </span>
        <AppButton variant="link" size="sm" @click="clearBatchSelection">
          {{ t('customer.manage.cancelSelect') }}
        </AppButton>
      </template>

      <template #default>
        <!-- 批量添加标签 -->
        <AppButton
          variant="primary"
          size="sm"
          :disabled="batchTagProcessing || batchExporting"
          @click="showTagModal = true"
        >
          <template #icon-left>
            <AppIcon name="tag" class="size-4" />
          </template>
          {{ t('customer.manage.batchAddTag') }}
        </AppButton>

        <!-- 批量导出 -->
        <AppButton
          variant="outline"
          size="sm"
          :disabled="batchTagProcessing || batchExporting"
          @click="handleBatchExport"
        >
          <template #icon-left>
            <AppIcon
              :name="batchExporting ? 'spinner' : 'document-arrow-down'"
              :class="['size-4', { 'animate-spin': batchExporting }]"
            />
          </template>
          {{ t('customer.manage.batchExport') }}
        </AppButton>

        <!-- 分隔线 -->
        <div class="h-6 w-px bg-(--border-color)" />

        <!-- 取消选择 -->
        <AppButton
          variant="ghost"
          size="sm"
          :disabled="batchTagProcessing || batchExporting"
          @click="clearBatchSelection"
        >
          {{ t('customer.manage.cancelSelect') }}
        </AppButton>
      </template>
    </FloatingSelectionBar>
  </ManagementListShell>
</template>

<script setup>
import { ref, computed, onMounted, onActivated, onDeactivated, onUnmounted, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useKeepAliveRouteQuery } from '@/composables/useRouteQueryScope';
import { useI18n } from '@/composables/useI18n';
import { useToast } from '@/composables/useToast';
import { useAuth } from '@/composables/useAuth';
import { useAI } from '@/composables/useAI';
import { useAppRefreshBus } from '@/composables/useAppRefreshBus';
import { usePagination } from '@/composables/usePagination';
import { useSearchState } from '@/composables/useSearchState';
import { formatDate, toDateShort } from '@/utils/formatters';
import { API } from '@/utils/constants';
import { useManagedListSelection } from '@/composables/useManagedListSelection';
import SearchInput from '@/components/ui/SearchInput.vue';
import AppTable from '@/components/ui/AppTable.vue';
import AppCheckbox from '@/components/ui/AppCheckbox.vue';
import Pagination from '@/components/ui/Pagination.vue';
import Modal from '@/components/ui/Modal.vue';
import CustomerForm from '@/components/customer/CustomerForm.vue';
import CustomerDetailPanel from '@/components/customer/CustomerDetailPanel.vue';
import CustomerDetailContent from '@/components/customer/CustomerDetailContent.vue';
import CustomerCards from '@/components/customer/CustomerCards.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppInput from '@/components/ui/AppInput.vue';
import DropdownMenu from '@/components/ui/DropdownMenu.vue';
import PermissionDeniedState from '@/components/ui/PermissionDeniedState.vue';
import StatusBadge from '@/components/ui/StatusBadge.vue';
import FloatingSelectionBar from '@/design-system/composed/FloatingSelectionBar.vue';
import ManagementListShell from '@/design-system/patterns/ManagementListShell.vue';
import CustomerImportModal from '@/components/customer/CustomerImportModal.vue';
import { ErrorCode, isAuthError } from '@/utils/error-codes';
import { classifyError, extractErrorMessage } from '@/utils/api-helpers';
import { createIdempotencyKeyTracker } from '@/utils/idempotency';
import { isDefiniteClientRejection } from '@/composables/useDomainCommand';
import { triggerBlobDownload } from '@/utils/download';
import {
  completeDownloadTask,
  failDownloadTask,
  readResponseBlobWithProgress,
  startDownloadTask,
  updateDownloadTask,
} from '@/composables/useDownloadProgress';
import { useRecentViews } from '@/composables/useRecentViews';
import { formatCustomerSegmentLabel } from '@/utils/display-labels';

const route = useRoute();
const router = useRouter();
const { t } = useI18n();
const { addToast } = useToast();
const { authFetch } = useAuth();
const { setContext } = useAI();
const { subscribeModule, publishDomainRefresh, getTopicVersion } = useAppRefreshBus();
const { addView: addRecentView } = useRecentViews();

// 响应式桌面断点（>=1024px）：用于严格单实例挂载桌面推入侧栏 vs 移动 Modal
const resolveIsDesktop = () => {
  if (typeof window === 'undefined') return true;
  if (typeof window.matchMedia === 'function') {
    const mq = window.matchMedia('(min-width: 1024px)');
    if (mq && typeof mq.matches === 'boolean') {
      // jsdom 未模拟 CSS media query 时默认 matches=false 但 innerWidth=1024，按宽度兜底
      return mq.matches || (window.innerWidth >= 1024 && mq.media === '(min-width: 1024px)' && !mq.onchange);
    }
  }
  return window.innerWidth >= 1024;
};
const isDesktop = ref(resolveIsDesktop());
let desktopMediaQuery = null;
const handleDesktopMediaChange = (event) => {
  isDesktop.value = Boolean(event?.matches);
};

const loading = ref(false);
const error = ref('');
const errorCode = ref(null);
const customers = ref([]);
const { searchQuery } = useSearchState();
const { pagination, setFromResponse, resetToFirst } = usePagination();

const showFormModal = ref(false);
const editingId = ref(null);
const editingCustomer = ref(null);
const showDetailPanel = ref(false);
const viewingCustomer = ref(null);
let stopCustomersRefreshSubscription = null;
let seenCustomersVersion = getTopicVersion?.('customers') || 0;
let seenGlobalVersion = getTopicVersion?.('') || 0;
let isCustomersDeactivated = false;

const customerFormIdem = createIdempotencyKeyTracker();
const batchTagIdem = createIdempotencyKeyTracker();

// 批量选择状态
const selectedIds = ref([]);
const showTagModal = ref(false);
const newTag = ref('');
const batchTagProcessing = ref(false);
const batchExporting = ref(false);

// 导入/导出状态
const showImportModal = ref(false);
const exporting = ref(false);

const segmentVariantMap = {
  vip: 'warning',
  active: 'success',
  'at-risk': 'danger',
  lost: 'neutral',
  new: 'info',
};

const columns = computed(() => [
  { key: 'selection', label: '', align: 'center', width: '48px', class: 'px-0' },
  { key: 'name', label: t('customer.form.name') },
  { key: 'contact', label: t('customer.form.contact') },
  { key: 'company', label: t('customer.form.company') },
  { key: 'segment', label: t('customer.detail.segment'), width: '100px' },
  { key: 'tags', label: t('customer.form.tags') },
  { key: 'createdAt', label: t('common.createdAt', 'Created At') },
  { key: 'actions', label: '' },
]);

const { clearSelection, getRowClass, handleCreated, selectItem } = useManagedListSelection();

// 批量选择计算属性（严格按当前页 ID 交集判定，避免翻页/搜索后误判全选）
const currentPageSelectedCount = computed(() => {
  if (customers.value.length === 0 || selectedIds.value.length === 0) return 0;
  const selectedSet = new Set(selectedIds.value);
  return customers.value.reduce((count, c) => (selectedSet.has(c.id) ? count + 1 : count), 0);
});

const isAllSelected = computed(
  () => customers.value.length > 0 && currentPageSelectedCount.value === customers.value.length
);

const isPartialSelected = computed(
  () =>
    currentPageSelectedCount.value > 0 && currentPageSelectedCount.value < customers.value.length
);

const isIdSelected = (id) => selectedIds.value.includes(id);

const toggleSelect = (id) => {
  const index = selectedIds.value.indexOf(id);
  if (index === -1) {
    selectedIds.value = [...selectedIds.value, id];
  } else {
    selectedIds.value = selectedIds.value.filter((i) => i !== id);
  }
};

const toggleSelectAll = () => {
  if (isAllSelected.value) {
    selectedIds.value = [];
  } else {
    selectedIds.value = customers.value.map((c) => c.id);
  }
};

const clearBatchSelection = () => {
  selectedIds.value = [];
};

// 请求序号守卫：快速翻页/搜索时旧响应不得覆盖新响应
let customersRequestId = 0;

const loadCustomers = async (params = {}) => {
  const requestId = ++customersRequestId;
  loading.value = true;
  error.value = '';
  errorCode.value = null;
  try {
    const query = new URLSearchParams({
      page: params.page || pagination.page,
      limit: pagination.limit,
      search: searchQuery.value,
    });

    const res = await authFetch(`${API.MANAGE_CUSTOMER}?${query}`);
    const result = await res.json();
    if (requestId !== customersRequestId) return;

    if (result.success) {
      const nextList = Array.isArray(result.data)
        ? result.data
        : Array.isArray(result.data?.list)
          ? result.data.list
          : [];
      customers.value = nextList;
      if (result.pagination) {
        setFromResponse(result.pagination);
      } else if (result.data && typeof result.data === 'object' && !Array.isArray(result.data)) {
        setFromResponse(result.data);
      }
      // 同步刷新当前已打开详情的客户快照（如在标签 Tab 增删标签后同步到概览 Tab）
      if (viewingCustomer.value?.id) {
        const refreshedViewing = nextList.find((c) => c.id === viewingCustomer.value.id);
        if (refreshedViewing) {
          viewingCustomer.value = refreshedViewing;
        }
      }
      seenCustomersVersion = getTopicVersion?.('customers') || seenCustomersVersion;
      seenGlobalVersion = getTopicVersion?.('') || seenGlobalVersion;
      return;
    }
    if ((result.error || result.message || '').includes('权限不足')) {
      errorCode.value = ErrorCode.FORBIDDEN;
      error.value = result.error || result.message || t('common.error.forbidden');
      return;
    }
    error.value = result.error || result.message || t('common.loadFailed');
    addToast({ message: error.value, type: 'error' });
  } catch (_e) {
    if (requestId !== customersRequestId) return;
    const code = classifyError(_e);
    errorCode.value = code;
    error.value = extractErrorMessage(_e, t('common.loadFailed'));
    if (!isAuthError(code)) {
      addToast({ message: error.value, type: 'error' });
    }
  } finally {
    if (requestId === customersRequestId) {
      loading.value = false;
    }
  }
};

const handleSearch = () => {
  clearBatchSelection();
  resetToFirst();
  loadCustomers();
};

const changePage = (page) => {
  clearBatchSelection();
  loadCustomers({ page });
};

const handleCustomersImported = () => {
  clearBatchSelection();
  publishDomainRefresh?.('customers', { action: 'import' });
  loadCustomers();
};

const openCreateModal = () => {
  editingId.value = null;
  editingCustomer.value = null;
  customerFormIdem.reset();
  showFormModal.value = true;
};

const openEditModal = (customer) => {
  editingId.value = customer.id;
  editingCustomer.value = { ...customer }; // Clone
  customerFormIdem.reset();
  showFormModal.value = true;
};

const openDetail = (customer) => {
  selectItem(customer);
  viewingCustomer.value = customer;
  showDetailPanel.value = true;
  // 记录最近访问
  addRecentView('customer', customer.id, customer.name || t('customer.fallbackName', '客户 {id}', { id: customer.id }));
};

// 表单提交中标记：emit 是同步的，CustomerForm 内部自建 loading 只亮一帧；
// 由父级驱动并在入口做重入保护，双击/慢网连点不会创建重复客户
const formSubmitting = ref(false);

const handleFormSubmit = async (formData) => {
  if (formSubmitting.value) return;
  formSubmitting.value = true;
  try {
    const isEdit = Boolean(editingId.value);
    const url = isEdit ? `${API.MANAGE_CUSTOMER}/${editingId.value}` : API.MANAGE_CUSTOMER;
    const method = isEdit ? 'PUT' : 'POST';
    const idempotencyKey = customerFormIdem.resolve({
      action: isEdit ? 'update' : 'create',
      id: editingId.value || null,
      formData,
    });

    const res = await authFetch(url, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify(formData),
    });

    const result = await res.json();

    if (result.success) {
      customerFormIdem.reset();
      addToast({
        message: isEdit ? t('common.updateSuccess') : t('common.createSuccess'),
        type: 'success',
      });
      showFormModal.value = false;
      publishDomainRefresh?.('customers', {
        action: isEdit ? 'update' : 'create',
        customerId: editingId.value || result.data?.id || null,
      });

      if (isEdit) {
        loadCustomers();

        if (viewingCustomer.value && viewingCustomer.value.id === editingId.value) {
          viewingCustomer.value = { ...viewingCustomer.value, ...formData };
        }
        return;
      }

      await handleCreated({
        createdId: result.data?.id,
        resetToFirstPage: resetToFirst,
        reload: () => loadCustomers({ page: 1 }),
        getItems: () => customers.value,
        openDetail,
        autoOpen: true,
        onHiddenByFilters: () => {
          addToast({
            message: t(
              'customer.manage.createdHiddenByFilters',
              '客户已创建，但当前筛选条件未显示该客户'
            ),
            type: 'info',
          });
        },
      });
    } else {
      customerFormIdem.reset();
      addToast({
        message: result.error || result.message || t('common.operationFailed'),
        type: 'error',
      });
    }
  } catch (_e) {
    if (isDefiniteClientRejection(_e)) {
      customerFormIdem.reset();
    }
    // 后端 4xx（重复手机号、校验失败等）会抛 AppError，
    // 必须透出业务错误文案而不是一律显示"网络错误"
    addToast({ message: extractErrorMessage(_e, t('common.networkError')), type: 'error' });
  } finally {
    formSubmitting.value = false;
  }
};

/**
 * 批量添加标签
 */
const handleBatchAddTag = async () => {
  if (batchTagProcessing.value || selectedIds.value.length === 0 || !newTag.value.trim()) return;

  batchTagProcessing.value = true;
  try {
    const payload = {
      ids: [...selectedIds.value],
      tag: newTag.value.trim(),
    };
    const idempotencyKey = batchTagIdem.resolve({ action: 'batchAddTag', payload });
    const res = await authFetch(API.MANAGE_CUSTOMER_BATCH_TAGS, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify(payload),
    });
    const result = await res.json();

    if (result.success) {
      batchTagIdem.reset();
      addToast({
        message: t('customer.manage.batchAddTagSuccess'),
        type: 'success',
      });
      showTagModal.value = false;
      newTag.value = '';
      clearBatchSelection();
      publishDomainRefresh?.('customers', { action: 'batchAddTag' });
      loadCustomers();
    } else {
      batchTagIdem.reset();
      addToast({
        message: result.message || result.error || t('common.operationFailed'),
        type: 'error',
      });
    }
  } catch (e) {
    if (isDefiniteClientRejection(e)) {
      batchTagIdem.reset();
    }
    console.error('Batch add tag error:', e);
    addToast({ message: extractErrorMessage(e, t('common.networkError')), type: 'error' });
  } finally {
    batchTagProcessing.value = false;
  }
};

/**
 * 批量导出客户
 */
const handleBatchExport = async () => {
  if (batchExporting.value || selectedIds.value.length === 0) return;

  batchExporting.value = true;
  const fallbackName = `customers_${toDateShort()}.csv`;
  const taskId = startDownloadTask({
    kind: 'excel',
    title: t('downloadTask.excelCustomersTitle', '正在导出客户数据'),
    subtitle: t('downloadTask.excelQuerying', '正在拉取筛选范围内的明细数据'),
    progress: 18,
    indeterminate: true,
    stage: 'preparing',
  });

  try {
    const res = await authFetch(API.MANAGE_CUSTOMER_BATCH_EXPORT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: selectedIds.value }),
    });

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
    const usedName = triggerBlobDownload(blob, res.headers.get('Content-Disposition'), fallbackName);

    completeDownloadTask(taskId, {
      title: t('downloadTask.excelDoneTitle', '报表已生成并开始下载'),
      subtitle: usedName || fallbackName,
    });
    addToast({ message: t('customer.manage.batchExportSuccess'), type: 'success' });
  } catch (e) {
    console.error('Batch export error:', e);
    failDownloadTask(taskId, {
      title: t('customer.manage.batchExportFailed', '导出失败'),
      subtitle: fallbackName,
    });
    addToast({ message: t('customer.manage.batchExportFailed'), type: 'error' });
  } finally {
    batchExporting.value = false;
  }
};

/**
 * 导出全部客户
 */
const handleExport = async (format) => {
  if (exporting.value) return;
  exporting.value = true;
  const fallbackName = `customers_${toDateShort()}.${format}`;
  const taskId = startDownloadTask({
    kind: 'excel',
    title: t('downloadTask.excelCustomersTitle', '正在导出客户数据'),
    subtitle: t('downloadTask.excelQuerying', '正在拉取筛选范围内的明细数据'),
    progress: 18,
    indeterminate: true,
    stage: 'preparing',
  });

  try {
    const query = new URLSearchParams({ format });
    if (searchQuery.value) query.set('search', searchQuery.value);

    const res = await authFetch(`${API.MANAGE_CUSTOMER_EXPORT}?${query}`);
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
    const usedName = triggerBlobDownload(
      blob,
      res.headers.get('Content-Disposition'),
      fallbackName
    );

    completeDownloadTask(taskId, {
      title: t('downloadTask.excelDoneTitle', '报表已生成并开始下载'),
      subtitle: usedName || fallbackName,
    });
    addToast({ message: t('customer.manage.batchExportSuccess'), type: 'success' });
  } catch (e) {
    console.error('Export error:', e);
    failDownloadTask(taskId, {
      title: t('customer.manage.batchExportFailed', '导出失败'),
      subtitle: fallbackName,
    });
    addToast({ message: t('customer.manage.batchExportFailed'), type: 'error' });
  } finally {
    exporting.value = false;
  }
};

const exportMenuItems = computed(() => [
  {
    key: 'csv',
    label: t('customer.manage.exportCsv'),
    icon: 'document-text',
    disabled: exporting.value,
    onSelect: () => handleExport('csv'),
  },
  {
    key: 'xlsx',
    label: t('customer.manage.exportXlsx'),
    icon: 'document-chart-bar',
    disabled: exporting.value,
    onSelect: () => handleExport('xlsx'),
  },
]);

const startCustomersRefreshSubscription = () => {
  if (stopCustomersRefreshSubscription) return;
  stopCustomersRefreshSubscription = subscribeModule('customers', () => {
    if (!showFormModal.value) {
      loadCustomers();
    }
  });
};

const stopCustomersRefreshSubscriptionSafe = () => {
  stopCustomersRefreshSubscription?.();
  stopCustomersRefreshSubscription = null;
};

onMounted(() => {
  isCustomersDeactivated = false;
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    desktopMediaQuery = window.matchMedia('(min-width: 1024px)');
    desktopMediaQuery?.addEventListener?.('change', handleDesktopMediaChange);
  }
  startCustomersRefreshSubscription();

  loadCustomers();
});

// keep-alive 下首次进入 onMounted 与 onActivated 都会触发，
// 用 deactivated + 版本化脏标精准决定补刷，避免丢事件或重复请求
onActivated(() => {
  startCustomersRefreshSubscription();
  if (!isCustomersDeactivated) {
    return;
  }
  isCustomersDeactivated = false;
  const currentCustomersVersion = getTopicVersion?.('customers') || 0;
  const currentGlobalVersion = getTopicVersion?.('') || 0;
  const isDirty =
    currentCustomersVersion !== seenCustomersVersion ||
    currentGlobalVersion !== seenGlobalVersion;
  if (isDirty || customers.value.length === 0) {
    loadCustomers();
  }
});

onDeactivated(() => {
  isCustomersDeactivated = true;
  stopCustomersRefreshSubscriptionSafe();
});

onUnmounted(() => {
  desktopMediaQuery?.removeEventListener?.('change', handleDesktopMediaChange);
  desktopMediaQuery = null;
  stopCustomersRefreshSubscriptionSafe();
});

watch(showFormModal, (open) => {
  if (!open) customerFormIdem.reset();
});
watch(showTagModal, (open) => {
  if (!open) batchTagIdem.reset();
});

watch([showDetailPanel, viewingCustomer], ([isOpen, customer]) => {
  if (!isOpen) {
    clearSelection();
  }
  if (isOpen && customer?.id) {
    setContext({
      selectedId: customer.id,
      selectedType: 'customer',
    });
    return;
  }
  setContext({
    selectedId: null,
    selectedType: null,
  });
});

const routeQueryScope = useKeepAliveRouteQuery({
  routePath: '/admin/customers',
  route,
  router,
});
let queryDetailRequestId = 0;

// SOTA: 仅在当前客户视图活跃且路径匹配时消费 ?id= 深链，杜绝失活视图弹出僵尸详情与 404 请求风暴
routeQueryScope.watchQueryParam(
  'id',
  async (resolvedId) => {
    if (!resolvedId || !routeQueryScope.isScopeActive.value) return;
    const reqId = ++queryDetailRequestId;
    if (customers.value.length > 0) {
      const customer = customers.value.find((c) => c.id === resolvedId);
      if (customer) {
        openDetail(customer);
        return;
      }
    }
    // 当前页找不到：尝试按 id 从服务端拉取该客户
    try {
      const res = await authFetch(`${API.MANAGE_CUSTOMER}/${resolvedId}`);
      const result = await res.json();
      if (reqId !== queryDetailRequestId || !routeQueryScope.isScopeActive.value) return;
      if (result.success && result.data) {
        openDetail(result.data);
      }
    } catch (_err) {
      // 拉取失败保持静默（页面仍有常规错误通道），不打断浏览
    }
  },
  { immediate: true, ignoreEmpty: true }
);

// SOTA: 详情面板关闭时仅在当前路由活跃态清理 URL 中的 id 参数
routeQueryScope.bindModalQueryCleanup(showDetailPanel, 'id');
</script>
