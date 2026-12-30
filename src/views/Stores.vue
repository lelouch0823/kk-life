<template>
  <ManagementListShell
    :title="t('member.storesTitle', '门店管理')"
    :description="
      t('member.storesSubtitle', '维护多门店组织架构，以及各门店独立库存与跨店库存可见性动态开关')
    "
  >
    <template #actions>
      <div class="flex flex-wrap items-center gap-2">
        <AppButton variant="white" size="sm" class="!min-h-10" @click="showTransfersModal = true">
          <template #icon-left>
            <AppIcon name="arrows-right-left" class="size-4" />
          </template>
          {{ t('member.transfersBtn', '门店调拨') }}
        </AppButton>
        <AppButton
          v-if="canManageStores"
          variant="primary"
          size="sm"
          class="!min-h-10 shadow-sm"
          @click="openCreateModal"
        >
          <template #icon-left>
            <AppIcon name="plus" class="size-4" />
          </template>
          {{ t('member.storeCreate', '新建门店') }}
        </AppButton>
      </div>
    </template>

    <template #filters>
      <SearchInput
        v-model="searchQuery"
        :placeholder="t('member.storeSearchPlaceholder', '搜索门店名称、编码或区域')"
        class="w-full sm:w-72"
        @search="handleSearch"
      />
    </template>

    <template #content>
      <div v-if="errorCode === ErrorCode.FORBIDDEN" class="p-2 sm:p-4">
        <PermissionDeniedState
          :title="t('member.storePermissionDenied', '无权查看门店列表')"
          :description="
            error || t('member.storePermissionDeniedDesc', '您当前的角色没有查看门店管理的权限')
          "
          required-permission="stores:read"
          @retry="reloadStores()"
        />
      </div>

      <template v-else>
        <div
          v-if="error"
          class="flex items-center justify-between gap-2 border-b border-(--border-danger) bg-(--color-danger-bg) px-4 py-2.5 text-xs text-(--color-danger-text)"
        >
          <span>{{ error }}</span>
          <AppButton variant="ghost" size="sm" @click="reloadStores()">
            {{ t('common.retry', '重试') }}
          </AppButton>
        </div>

        <!-- 全局跨店库存可见性动态开关条 -->
        <div
          class="mb-4 rounded-xl border border-(--border-color)/70 bg-(--bg-muted)/50 px-4 py-3.5 sm:px-5"
        >
          <div class="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
            <div class="min-w-0">
              <div class="flex items-center gap-2">
                <AppIcon
                  :name="visibilityMode === 'off' ? 'eye-slash' : 'eye'"
                  class="size-4 shrink-0 text-primary"
                />
                <span class="text-sm font-semibold text-(--text-main)">
                  {{ t('member.globalVisibilityTitle', '全局跨店库存可见性开关') }}
                </span>
                <span
                  v-if="!canManageStores"
                  class="rounded-full bg-(--bg-card) px-2 py-0.5 text-[11px] font-medium text-(--text-secondary)"
                >
                  {{ currentVisibilityLabel }}
                </span>
              </div>
              <p class="mt-0.5 text-xs text-(--text-muted)">
                {{ currentVisibilityDesc }}
              </p>
            </div>

            <div v-if="canManageStores" class="flex flex-wrap items-center gap-1.5">
              <AppButton
                v-for="opt in visibilityModeOptions"
                :key="opt.value"
                :variant="visibilityMode === opt.value ? 'primary' : 'white'"
                size="sm"
                class="!min-h-9 text-xs"
                :disabled="policySaving || policyLoading"
                @click="handleChangeVisibilityMode(opt.value)"
              >
                {{ opt.label }}
              </AppButton>
            </div>
          </div>
        </div>

        <!-- 桌面端表格 (lg+) -->
        <div class="hidden lg:block">
          <AppTable
            :columns="tableColumns"
            :data="stores"
            :loading="loading"
            :aria-label="t('member.storesTitle')"
            table-min-width="820px"
            no-border
            :fill-sparse-space="false"
            :min-rows="4"
            :empty-text="t('member.storeEmpty', '暂无门店记录，点击右上角新建首家门店')"
          >
            <template #cell-store="{ row }">
              <div class="min-w-0">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="font-medium whitespace-nowrap text-(--text-main)">{{
                    row.name
                  }}</span>
                  <span
                    class="shrink-0 rounded-md border border-(--border-color) bg-(--bg-muted) px-1.5 py-0.5 font-mono text-[11px] whitespace-nowrap text-(--text-secondary)"
                  >
                    {{ row.code }}
                  </span>
                </div>
                <div v-if="row.region || row.address" class="mt-0.5 text-xs text-(--text-muted)">
                  {{ [row.region, row.address].filter(Boolean).join(' · ') }}
                </div>
              </div>
            </template>

            <template #cell-inventory="{ row }">
              <div class="flex flex-wrap items-center gap-1.5">
                <span
                  class="inline-flex shrink-0 items-center rounded-full px-2.5 py-0.5 text-xs font-medium whitespace-nowrap"
                  :class="
                    row.hasLocalInventory
                      ? 'bg-(--color-primary-bg) text-primary'
                      : 'bg-(--bg-muted) text-(--text-secondary)'
                  "
                >
                  {{
                    row.hasLocalInventory
                      ? t('member.storeInventoryLocalBadge', '独立库存')
                      : t('member.storeInventoryHqBadge', '共享总仓')
                  }}
                </span>
                <span class="text-xs whitespace-nowrap text-(--text-muted)">
                  {{ formatCrossView(row.allowCrossStoreInventoryView) }}
                </span>
              </div>
            </template>

            <template #cell-stats="{ row }">
              <div
                class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs whitespace-nowrap text-(--text-secondary)"
              >
                <span>{{
                  t('member.storeStatsMembers', '{count} 名成员', { count: row.memberCount || 0 })
                }}</span>
                <span>{{
                  t('member.storeStatsSales', '{count} 名销售', { count: row.salesCount || 0 })
                }}</span>
                <span>{{
                  t('member.storeStatsOrders', '{count} 笔订单', { count: row.orderCount || 0 })
                }}</span>
              </div>
            </template>

            <template #cell-status="{ row }">
              <span
                class="inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium whitespace-nowrap"
                :class="
                  row.isActive
                    ? 'bg-(--color-success-bg) text-(--color-success-text)'
                    : 'bg-(--bg-muted) text-(--text-muted)'
                "
              >
                <span
                  class="size-1.5 shrink-0 rounded-full"
                  :class="row.isActive ? 'bg-(--color-success-text)' : 'bg-(--text-muted)'"
                />
                {{
                  row.isActive
                    ? t('member.statusActive', '启用中')
                    : t('member.statusDisabled', '已停用')
                }}
              </span>
            </template>

            <template #cell-actions="{ row }">
              <div class="flex items-center justify-end gap-1">
                <AppButton
                  v-if="row.hasLocalInventory"
                  variant="ghost"
                  size="sm"
                  @click="openInventoryModal(row)"
                >
                  {{ t('member.storeInventoryBtn', '门店现货') }}
                </AppButton>
                <AppButton
                  v-if="canManageStores"
                  variant="ghost"
                  size="sm"
                  @click="openEditModal(row)"
                >
                  {{ t('member.actionEdit', '编辑') }}
                </AppButton>
                <AppButton
                  v-if="canManageStores"
                  variant="ghost"
                  size="sm"
                  class="text-(--color-danger-text)"
                  @click="confirmDelete(row)"
                >
                  {{ t('common.delete', '删除') }}
                </AppButton>
              </div>
            </template>
          </AppTable>
        </div>

        <!-- 移动端单层无嵌套列表 (<lg) -->
        <div class="lg:hidden">
          <div
            v-if="loading && stores.length === 0"
            class="flex items-center justify-center py-12 text-sm text-(--text-muted)"
          >
            <AppIcon name="spinner" class="mr-2 size-4 animate-spin" />
            {{ t('common.loading', '加载中...') }}
          </div>
          <div
            v-else-if="stores.length === 0"
            class="py-12 text-center text-sm text-(--text-muted)"
          >
            {{ t('member.storeEmpty', '暂无门店记录，点击右上角新建首家门店') }}
          </div>
          <div v-else class="divide-y divide-(--border-color)">
            <div v-for="store in stores" :key="store.id" class="px-4 py-4">
              <div class="flex items-start justify-between gap-2">
                <div class="min-w-0">
                  <div class="flex flex-wrap items-center gap-2">
                    <span class="text-base font-semibold text-(--text-main)">{{ store.name }}</span>
                    <span
                      class="rounded-md border border-(--border-color) bg-(--bg-muted) px-1.5 py-0.5 font-mono text-[11px] text-(--text-secondary)"
                    >
                      {{ store.code }}
                    </span>
                  </div>
                  <div
                    v-if="store.region || store.address"
                    class="mt-1 text-xs text-(--text-muted)"
                  >
                    {{ [store.region, store.address].filter(Boolean).join(' · ') }}
                  </div>
                </div>
                <span
                  class="inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[11px] font-medium"
                  :class="
                    store.isActive
                      ? 'bg-(--color-success-bg) text-(--color-success-text)'
                      : 'bg-(--bg-muted) text-(--text-muted)'
                  "
                >
                  {{
                    store.isActive
                      ? t('member.statusActive', '启用中')
                      : t('member.statusDisabled', '已停用')
                  }}
                </span>
              </div>

              <div class="mt-2 flex flex-wrap items-center gap-2 text-xs text-(--text-secondary)">
                <span
                  class="rounded-full px-2 py-0.5 text-[11px] font-medium"
                  :class="
                    store.hasLocalInventory
                      ? 'bg-(--color-primary-bg) text-primary'
                      : 'bg-(--bg-muted) text-(--text-secondary)'
                  "
                >
                  {{
                    store.hasLocalInventory
                      ? t('member.storeInventoryLocalBadge', '独立库存')
                      : t('member.storeInventoryHqBadge', '共享总仓')
                  }}
                </span>
                <span>{{
                  t('member.storeStatsMembers', '{count} 名成员', { count: store.memberCount || 0 })
                }}</span>
                <span>{{
                  t('member.storeStatsOrders', '{count} 笔订单', { count: store.orderCount || 0 })
                }}</span>
              </div>

              <div
                v-if="canManageStores || store.hasLocalInventory"
                class="mt-3 flex flex-wrap gap-2"
              >
                <AppButton
                  v-if="store.hasLocalInventory"
                  variant="white"
                  size="sm"
                  class="min-w-0 flex-1 !min-h-11 !rounded-xl text-xs font-medium"
                  @click="openInventoryModal(store)"
                >
                  <template #icon-left>
                    <AppIcon name="cube" class="size-4" />
                  </template>
                  {{ t('member.storeInventoryBtn', '门店现货') }}
                </AppButton>
                <AppButton
                  v-if="canManageStores"
                  variant="white"
                  size="sm"
                  class="min-w-0 flex-1 !min-h-11 !rounded-xl text-xs font-medium"
                  @click="openEditModal(store)"
                >
                  <template #icon-left>
                    <AppIcon name="pencil" class="size-4" />
                  </template>
                  {{ t('member.actionEdit', '编辑') }}
                </AppButton>
                <AppButton
                  v-if="canManageStores"
                  variant="white"
                  size="sm"
                  class="min-w-0 flex-1 !min-h-11 !rounded-xl text-xs font-medium text-(--color-danger-text)"
                  @click="confirmDelete(store)"
                >
                  <template #icon-left>
                    <AppIcon name="trash" class="size-4" />
                  </template>
                  {{ t('common.delete', '删除') }}
                </AppButton>
              </div>
            </div>
          </div>
        </div>
        <div v-if="pagination.totalPages > 1" class="mt-4 border-t border-(--border-color)/70 pt-4">
          <Pagination
            :current-page="currentPage"
            :total-pages="pagination.totalPages"
            @change="handlePageChange"
          />
        </div>
      </template>

      <!-- 门店新建 / 编辑弹窗 -->
      <Modal
        v-model="showFormModal"
        :title="
          editingStore ? t('member.storeEdit', '编辑门店') : t('member.storeCreate', '新建门店')
        "
        size="md"
        :closable="!submitting"
        :close-on-backdrop="!submitting"
      >
        <form class="space-y-4" @submit.prevent="handleSubmit">
          <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <AppInput
              v-model="form.name"
              :label="t('member.storeName', '门店名称')"
              :placeholder="t('member.storeNamePlaceholder', '例如 杭州天目里')"
              required
            />
            <AppInput
              v-model="form.code"
              :label="t('member.storeCode', '门店编码')"
              :placeholder="t('member.storeCodePlaceholder', '例如 HZ-TML')"
              required
            />
            <AppInput
              v-model="form.region"
              :label="t('member.storeRegion', '所在区域')"
              :placeholder="t('member.storeRegionPlaceholder', '例如 浙江·杭州（选填）')"
            />
            <AppInput v-model="form.phone" :label="t('member.storePhone', '联系电话')" />
          </div>
          <AppInput v-model="form.address" :label="t('member.storeAddress', '门店地址')" />

          <!-- 库存协作策略开关 -->
          <div class="space-y-3 rounded-xl border border-(--border-color) bg-(--bg-muted) p-3.5">
            <label class="flex cursor-pointer items-start gap-2.5">
              <AppCheckbox v-model="form.hasLocalInventory" class="mt-0.5" />
              <div>
                <div class="text-sm font-medium text-(--text-main)">
                  {{ t('member.storeLocalInventory', '启用门店独立库存') }}
                </div>
                <div class="text-xs text-(--text-muted)">
                  {{
                    t(
                      'member.storeLocalInventoryHint',
                      '开启后该门店可独立维护现货库位，与总部公共目录解耦'
                    )
                  }}
                </div>
              </div>
            </label>

            <label class="flex cursor-pointer items-center gap-2.5">
              <AppCheckbox v-model="form.shareInventoryToPeers" />
              <span class="text-sm text-(--text-main)">
                {{ t('member.storeShareInventory', '允许同级门店调拨查询') }}
              </span>
            </label>

            <Select
              v-model="form.crossViewMode"
              :label="t('member.storeCrossViewLabel', '跨店库存可见性')"
              :options="crossViewOptions"
              size="sm"
            />

            <label v-if="editingStore" class="flex cursor-pointer items-center gap-2.5 pt-1">
              <AppCheckbox v-model="form.isActive" />
              <span class="text-sm text-(--text-main)">{{
                t('member.statusActive', '启用中')
              }}</span>
            </label>
          </div>

          <div class="flex justify-end gap-2 border-t border-(--border-color) pt-4">
            <AppButton type="button" variant="ghost" @click="showFormModal = false">
              {{ t('common.cancel', '取消') }}
            </AppButton>
            <AppButton type="submit" variant="primary" :loading="submitting" :disabled="submitting">
              {{ t('common.save', '保存') }}
            </AppButton>
          </div>
        </form>
      </Modal>

      <StoreInventoryModal
        v-model="showInventoryModal"
        :store="activeInventoryStore"
        :can-manage-inventory="canManageOrders"
      />

      <StoreTransfersModal
        v-model="showTransfersModal"
        :stores="stores"
        :can-operate-transfers="canManageOrders"
      />

      <ConfirmDialog
        v-model="deleteConfirm.show"
        type="danger"
        :title="t('member.storeDeleteConfirmTitle', '确认删除门店')"
        :message="
          t(
            'member.storeDeleteConfirmMessage',
            '确定要删除门店「{name}」吗？有关联成员或订单的门店请改为停用。',
            { name: deleteConfirm.target?.name || '' }
          )
        "
        :loading="deleteConfirm.loading"
        @confirm="executeDelete"
      />
    </template>
  </ManagementListShell>
</template>

<script setup>
import { computed, onActivated, onDeactivated, onMounted, onUnmounted, reactive, ref } from 'vue';
import { useStores } from '@/composables/useStores';
import { useStoreInventory } from '@/composables/useStoreInventory';
import { useAccessControl } from '@/composables/useAccessControl';
import { useAppRefreshBus } from '@/composables/useAppRefreshBus';
import { useAIPageContext } from '@/composables/useAIPageContext';
import { useI18n } from '@/composables/useI18n';
import { ErrorCode } from '@/utils/error-codes';
import ManagementListShell from '@/design-system/patterns/ManagementListShell.vue';
import AppTable from '@/components/ui/AppTable.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppInput from '@/components/ui/AppInput.vue';
import AppCheckbox from '@/components/ui/AppCheckbox.vue';
import SearchInput from '@/components/ui/SearchInput.vue';
import Select from '@/components/ui/Select.vue';
import Modal from '@/components/ui/Modal.vue';
import Pagination from '@/components/ui/Pagination.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
import PermissionDeniedState from '@/components/ui/PermissionDeniedState.vue';
import StoreInventoryModal from '@/components/store/StoreInventoryModal.vue';
import StoreTransfersModal from '@/components/store/StoreTransfersModal.vue';

const { t } = useI18n();
const { hasPermission } = useAccessControl();
const { subscribeModule, getTopicVersion } = useAppRefreshBus();
const {
  stores,
  loading,
  error,
  errorCode,
  pagination,
  loadStores,
  createStore,
  updateStore,
  deleteStore,
} = useStores();
const {
  visibilityMode,
  policyLoading,
  policySaving,
  loadVisibilityPolicy,
  updateVisibilityPolicy,
} = useStoreInventory();

const canManageStores = computed(() => hasPermission('stores:manage'));
const canManageOrders = computed(() => hasPermission('orders:manage'));
const searchQuery = ref('');
const currentPage = ref(1);
const showInventoryModal = ref(false);
const activeInventoryStore = ref(null);
const showTransfersModal = ref(false);
useAIPageContext({
  path: '/admin/stores',
  pageTitle: () => t('router.store_management', '门店管理'),
  selectedId: () => {
    if (showTransfersModal.value) return null;
    if (showInventoryModal.value && activeInventoryStore.value?.id) {
      return String(activeInventoryStore.value.id);
    }
    return null;
  },
  selectedType: () => {
    if (showTransfersModal.value) return 'store_transfer';
    if (showInventoryModal.value && activeInventoryStore.value?.id) return 'store';
    return 'store';
  },
});
let hasMountedOnce = false;
let lastStoresVersion = getTopicVersion('stores');
let stopStoresSubscription = null;

const visibilityModeOptions = computed(() => [
  {
    value: 'off',
    label: t('member.visibilityModeOff', '严格隔离'),
    desc: t('member.visibilityModeOffDesc', '门店仅可见本店与总部公共库存，无法看到其他门店现货'),
  },
  {
    value: 'availability_only',
    label: t('member.visibilityModeAvailability', '仅示有货门店'),
    desc: t(
      'member.visibilityModeAvailabilityDesc',
      '销售端可看到哪些兄弟门店有现货以方便联系调货，隐藏具体件数'
    ),
  },
  {
    value: 'exact_quantity',
    label: t('member.visibilityModeExact', '显示精确件数'),
    desc: t(
      'member.visibilityModeExactDesc',
      '销售端可实时查看兄弟门店的具体现货件数，便于快速协同调拨'
    ),
  },
]);

const currentVisibilityOption = computed(
  () =>
    visibilityModeOptions.value.find((opt) => opt.value === visibilityMode.value) ||
    visibilityModeOptions.value[0]
);
const currentVisibilityLabel = computed(() => currentVisibilityOption.value.label);
const currentVisibilityDesc = computed(() => currentVisibilityOption.value.desc);

const handleChangeVisibilityMode = async (mode) => {
  if (policySaving.value || visibilityMode.value === mode) return;
  await updateVisibilityPolicy(mode);
};

const openInventoryModal = (store) => {
  activeInventoryStore.value = store;
  showInventoryModal.value = true;
};

const tableColumns = computed(() => [
  { key: 'store', label: t('member.storeName', '门店名称'), minWidth: '210px' },
  { key: 'inventory', label: t('member.storeCrossViewLabel', '库存与跨店策略'), minWidth: '175px' },
  { key: 'stats', label: t('member.colActivity', '规模与订单'), minWidth: '190px' },
  { key: 'status', label: t('member.colStatus', '状态'), kind: 'status', minWidth: '96px' },
  {
    key: 'actions',
    label: t('member.colActions', '操作'),
    align: 'right',
    nowrap: true,
    minWidth: '140px',
  },
]);

const crossViewOptions = computed(() => [
  { value: 'default', label: t('member.storeCrossViewDefault', '跟随全局开关') },
  { value: 'allow', label: t('member.storeCrossViewAllow', '允许查看其他门店库存') },
  { value: 'deny', label: t('member.storeCrossViewDeny', '仅看本店与总仓') },
]);

const formatCrossView = (val) => {
  if (val === true) return t('member.storeCrossViewAllow', '允许查看其他门店库存');
  if (val === false) return t('member.storeCrossViewDeny', '仅看本店与总仓');
  return t('member.storeCrossViewDefault', '跟随全局开关');
};

const reloadStores = async (page = currentPage.value) => {
  currentPage.value = page;
  await loadStores({ page, search: searchQuery.value, includeInactive: true, limit: 50 });
  lastStoresVersion = getTopicVersion('stores');
};

const handleSearch = () => {
  void reloadStores(1);
};

const handlePageChange = (page) => {
  void reloadStores(page);
};

const showFormModal = ref(false);
const editingStore = ref(null);
const submitting = ref(false);

const form = reactive({
  name: '',
  code: '',
  region: '',
  address: '',
  phone: '',
  isActive: true,
  hasLocalInventory: false,
  shareInventoryToPeers: true,
  crossViewMode: 'default',
});

const openCreateModal = () => {
  editingStore.value = null;
  form.name = '';
  form.code = '';
  form.region = '';
  form.address = '';
  form.phone = '';
  form.isActive = true;
  form.hasLocalInventory = false;
  form.shareInventoryToPeers = true;
  form.crossViewMode = 'default';
  showFormModal.value = true;
};

const openEditModal = (store) => {
  editingStore.value = store;
  form.name = store.name || '';
  form.code = store.code || '';
  form.region = store.region || '';
  form.address = store.address || '';
  form.phone = store.phone || '';
  form.isActive = store.isActive !== false;
  form.hasLocalInventory = Boolean(store.hasLocalInventory);
  form.shareInventoryToPeers = store.shareInventoryToPeers !== false;
  form.crossViewMode =
    store.allowCrossStoreInventoryView === true
      ? 'allow'
      : store.allowCrossStoreInventoryView === false
        ? 'deny'
        : 'default';
  showFormModal.value = true;
};

const handleSubmit = async () => {
  if (!form.name.trim() || !form.code.trim() || submitting.value) return;
  submitting.value = true;
  try {
    const payload = {
      name: form.name.trim(),
      code: form.code.trim().toUpperCase(),
      region: form.region.trim() || null,
      address: form.address.trim() || null,
      phone: form.phone.trim() || null,
      isActive: form.isActive,
      hasLocalInventory: form.hasLocalInventory,
      shareInventoryToPeers: form.shareInventoryToPeers,
      allowCrossStoreInventoryView:
        form.crossViewMode === 'allow' ? true : form.crossViewMode === 'deny' ? false : null,
    };
    const saved = editingStore.value?.id
      ? await updateStore(editingStore.value.id, payload)
      : await createStore(payload);
    if (saved) {
      showFormModal.value = false;
      await reloadStores();
    }
  } finally {
    submitting.value = false;
  }
};

const deleteConfirm = reactive({
  show: false,
  target: null,
  loading: false,
});

const confirmDelete = (store) => {
  deleteConfirm.target = store;
  deleteConfirm.show = true;
};

const executeDelete = async () => {
  if (!deleteConfirm.target) return;
  deleteConfirm.loading = true;
  try {
    const ok = await deleteStore(deleteConfirm.target.id);
    if (ok) {
      deleteConfirm.show = false;
      await reloadStores();
    }
  } finally {
    deleteConfirm.loading = false;
  }
};

const startStoresSubscription = () => {
  if (stopStoresSubscription) return;
  stopStoresSubscription = subscribeModule('stores', () => {
    if (!showFormModal.value) {
      void Promise.all([reloadStores(currentPage.value), loadVisibilityPolicy()]);
    }
  });
};

const stopStoresSubscriptionSafe = () => {
  stopStoresSubscription?.();
  stopStoresSubscription = null;
};

onMounted(async () => {
  hasMountedOnce = true;
  startStoresSubscription();
  await Promise.all([reloadStores(1), loadVisibilityPolicy()]);
});

onActivated(() => {
  startStoresSubscription();
  if (!hasMountedOnce) return;
  if (getTopicVersion('stores') !== lastStoresVersion) {
    void Promise.all([reloadStores(currentPage.value), loadVisibilityPolicy()]);
  }
});

onDeactivated(() => {
  stopStoresSubscriptionSafe();
});

onUnmounted(() => {
  stopStoresSubscriptionSafe();
});
</script>
