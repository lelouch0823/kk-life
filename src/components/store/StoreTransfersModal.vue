<template>
  <Modal
    :model-value="modelValue"
    :title="t('member.transfersTitle', '门店调拨工作台')"
    size="xl"
    :closable="!creating && !busyTransferId"
    :close-on-backdrop="!creating && !busyTransferId"
    @update:model-value="!creating && !busyTransferId && $emit('update:modelValue', $event)"
  >
    <div class="space-y-4">
      <!-- 顶部筛选与发起调拨入口 -->
      <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div class="w-full sm:w-52">
          <Select
            v-model="statusFilter"
            :options="statusFilterOptions"
            size="sm"
            @update:model-value="reloadTransfers(1)"
          />
        </div>

        <div class="flex items-center gap-2">
          <AppButton
            variant="ghost"
            size="sm"
            :loading="transfersLoading"
            @click="reloadTransfers(currentPage)"
          >
            <template #icon-left>
              <AppIcon name="arrow-path" class="size-4" />
            </template>
            {{ t('common.refresh', '刷新') }}
          </AppButton>
          <AppButton
            v-if="canOperateTransfers"
            variant="primary"
            size="sm"
            :disabled="localInventoryStores.length < 2"
            @click="showCreateForm = !showCreateForm"
          >
            <template #icon-left>
              <AppIcon :name="showCreateForm ? 'x-mark' : 'plus'" class="size-4" />
            </template>
            {{
              showCreateForm
                ? t('common.cancel', '收起')
                : t('member.transferCreateBtn', '发起门店调拨')
            }}
          </AppButton>
        </div>
      </div>

      <div
        v-if="canOperateTransfers && localInventoryStores.length < 2"
        class="rounded-lg border border-(--border-color) bg-(--bg-muted) px-3 py-2 text-xs text-(--text-secondary)"
      >
        {{
          t(
            'member.transferNeedTwoStoresHint',
            '至少需要 2 家已开启「门店独立库存」的启用门店才可发起跨店调拨。'
          )
        }}
      </div>

      <!-- 发起调拨表单 -->
      <div
        v-if="showCreateForm && canOperateTransfers && localInventoryStores.length >= 2"
        class="space-y-3 rounded-xl border border-(--border-color) bg-(--bg-muted) p-4"
      >
        <div class="flex flex-col gap-2 sm:flex-row sm:items-end">
          <div class="flex-1">
            <AppInput
              v-model="variantSearchKeyword"
              :label="t('member.storeInventorySearchVariant', '查找商品规格')"
              :placeholder="
                t('member.storeInventorySearchVariantPlaceholder', '输入商品名或 SKU 后点击查找')
              "
              @keyup.enter.prevent="handleSearchVariants"
            />
          </div>
          <AppButton
            type="button"
            variant="white"
            size="sm"
            class="!min-h-10"
            :loading="searchingVariants"
            @click="handleSearchVariants"
          >
            <template #icon-left>
              <AppIcon name="magnifying-glass" class="size-4" />
            </template>
            {{ t('common.search', '查找') }}
          </AppButton>
        </div>

        <div
          v-if="variantSearchError || variantSearchFeedback"
          class="text-xs"
          :class="variantSearchError ? 'text-(--color-danger-text)' : 'text-(--text-muted)'"
        >
          {{ variantSearchError || variantSearchFeedback }}
        </div>

        <form class="space-y-3" @submit.prevent="handleCreateTransfer">
          <div v-if="variantOptions.length > 0">
            <Select
              v-model="createForm.variantId"
              :label="t('member.storeInventorySelectVariant', '选择商品规格')"
              :options="variantOptions"
              size="sm"
            />
          </div>

          <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Select
              v-model="createForm.fromStoreId"
              :label="t('member.transferFromStore', '调出门店')"
              :options="storeSelectOptions"
              size="sm"
            />
            <Select
              v-model="createForm.toStoreId"
              :label="t('member.transferToStore', '调入门店')"
              :options="storeSelectOptions"
              size="sm"
            />
            <AppInput
              v-model="createForm.quantity"
              type="number"
              numeric
              min="1"
              step="1"
              :label="t('member.transferQuantity', '调拨数量')"
              placeholder="1"
              required
            />
          </div>

          <p v-if="createFormError" class="text-xs text-(--color-danger-text)">
            {{ createFormError }}
          </p>

          <div class="flex flex-col gap-3 sm:flex-row sm:items-end">
            <div class="flex-1">
              <AppInput
                v-model="createForm.note"
                :label="t('member.storeInventoryNote', '备注（选填）')"
                :placeholder="t('member.transferNotePlaceholder', '例如 客户急单跨店调货')"
              />
            </div>
            <AppButton
              type="submit"
              variant="primary"
              size="sm"
              class="!min-h-10"
              :loading="creating"
              :disabled="
                creating ||
                !createForm.variantId ||
                !createForm.fromStoreId ||
                !createForm.toStoreId ||
                createForm.fromStoreId === createForm.toStoreId
              "
            >
              {{ t('member.transferSubmitBtn', '提交调拨申请') }}
            </AppButton>
          </div>
        </form>
      </div>

      <!-- 错误提示 -->
      <div
        v-if="transfersError"
        class="rounded-lg border border-(--border-danger) bg-(--color-danger-bg) px-3 py-2 text-xs text-(--color-danger-text)"
      >
        {{ transfersError }}
      </div>

      <!-- 调拨单列表 -->
      <div
        v-if="transfersLoading && transfers.length === 0"
        class="py-10 text-center text-sm text-(--text-muted)"
      >
        <AppIcon name="spinner" class="mr-2 inline-block size-4 animate-spin" />
        {{ t('common.loading', '加载中...') }}
      </div>

      <div
        v-else-if="transfers.length === 0"
        class="rounded-xl border border-dashed border-(--border-color) py-10 text-center text-sm text-(--text-muted)"
      >
        {{ t('member.transfersEmpty', '暂无门店调拨记录') }}
      </div>

      <div
        v-else
        class="divide-y divide-(--border-color) rounded-xl border border-(--border-color) bg-(--bg-card)"
      >
        <div
          v-for="item in transfers"
          :key="item.id"
          class="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between"
        >
          <div class="min-w-0 space-y-1">
            <div class="flex flex-wrap items-center gap-2">
              <span class="font-mono text-xs font-semibold text-(--text-main)">
                {{ item.transferNo }}
              </span>
              <span
                class="inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium"
                :class="statusBadgeClass(item.status)"
              >
                {{ statusLabel(item.status) }}
              </span>
            </div>

            <div class="flex flex-wrap items-center gap-1.5 text-sm font-medium text-(--text-main)">
              <span>{{ item.fromStoreName || item.fromStoreId }}</span>
              <AppIcon name="arrow-right" class="size-3.5 text-(--text-muted)" />
              <span>{{ item.toStoreName || item.toStoreId }}</span>
              <span class="font-mono text-primary">× {{ item.quantity }}</span>
            </div>

            <div class="flex flex-wrap items-center gap-2 text-xs text-(--text-secondary)">
              <span>{{ item.productName || item.variantId }}</span>
              <span
                v-if="item.variantSku"
                class="rounded bg-(--bg-muted) px-1.5 py-0.5 font-mono text-[11px]"
              >
                {{ item.variantSku }}
              </span>
              <span v-if="item.note" class="text-(--text-muted)">· {{ item.note }}</span>
            </div>
          </div>

          <div v-if="canOperateTransfers" class="flex flex-wrap items-center gap-1.5 sm:shrink-0">
            <AppButton
              v-if="item.status === 'requested' && canOperateFromStore(item)"
              variant="primary"
              size="sm"
              :loading="busyTransferId === item.id"
              :disabled="busyTransferId === item.id"
              @click="handleAction(item.id, 'approve')"
            >
              {{ t('member.transferActionApprove', '审批通过') }}
            </AppButton>
            <AppButton
              v-if="item.status === 'approved' && canOperateFromStore(item)"
              variant="primary"
              size="sm"
              :loading="busyTransferId === item.id"
              :disabled="busyTransferId === item.id"
              @click="handleAction(item.id, 'dispatch')"
            >
              {{ t('member.transferActionDispatch', '确认调出') }}
            </AppButton>
            <AppButton
              v-if="item.status === 'in_transit' && canOperateToStore(item)"
              variant="primary"
              size="sm"
              :loading="busyTransferId === item.id"
              :disabled="busyTransferId === item.id"
              @click="handleAction(item.id, 'receive')"
            >
              {{ t('member.transferActionReceive', '确认签收') }}
            </AppButton>
            <AppButton
              v-if="canCancelTransfer(item)"
              variant="ghost"
              size="sm"
              class="text-(--color-danger-text)"
              :disabled="busyTransferId === item.id"
              @click="requestCancelTransfer(item)"
            >
              {{
                item.status === 'in_transit'
                  ? t('member.transferActionCancelRefund', '取消并回滚')
                  : t('common.cancel', '取消')
              }}
            </AppButton>
          </div>
        </div>
      </div>

      <div v-if="transfersPagination.totalPages > 1" class="pt-2">
        <Pagination
          :current-page="currentPage"
          :total-pages="transfersPagination.totalPages"
          @change="reloadTransfers"
        />
      </div>
    </div>
  </Modal>

  <ConfirmDialog
    v-model="cancelConfirm.show"
    type="danger"
    :title="cancelConfirmTitle"
    :message="cancelConfirmMessage"
    :confirm-text="
      cancelConfirm.target?.status === 'in_transit'
        ? t('member.transferActionCancelRefund', '取消并回滚')
        : t('common.confirm', '确认')
    "
    :loading="Boolean(busyTransferId && busyTransferId === cancelConfirm.target?.id)"
    @confirm="confirmCancelTransfer"
  />
</template>

<script setup>
import {
  computed,
  onActivated,
  onDeactivated,
  onMounted,
  onUnmounted,
  reactive,
  ref,
  watch,
} from 'vue';
import { useAuth } from '@/composables/useAuth';
import { useStoreInventory } from '@/composables/useStoreInventory';
import { useAppRefreshBus } from '@/composables/useAppRefreshBus';
import { useI18n } from '@/composables/useI18n';
import { useAIPageContext } from '@/composables/useAIPageContext';
import Modal from '@/components/ui/Modal.vue';
import Pagination from '@/components/ui/Pagination.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppInput from '@/components/ui/AppInput.vue';
import Select from '@/components/ui/Select.vue';

const props = defineProps({
  modelValue: { type: Boolean, default: false },
  stores: { type: Array, default: () => [] },
  canOperateTransfers: { type: Boolean, default: false },
});

defineEmits(['update:modelValue']);

const { t } = useI18n();
const { currentUser } = useAuth();
const { subscribeModule, getTopicVersion } = useAppRefreshBus();
const {
  transfers,
  transfersLoading,
  transfersError,
  transfersPagination,
  transferPeers,
  variantSearchError,
  loadTransfers,
  loadTransferPeers,
  createTransfer,
  transitionTransfer,
  searchVariantOptions,
  resetTransferIdempotency,
} = useStoreInventory();

useAIPageContext({
  path: '/admin/stores',
  pageTitle: () => t('router.store_management', '门店管理'),
  selectedId: () => null,
  selectedType: () => (props.modelValue ? 'store_transfer' : 'store'),
});

const isGlobalWriteUser = computed(() => {
  const cap = currentUser.value?.capabilities;
  return Boolean(cap?.isGlobalAdmin || cap?.isGlobalManager);
});

const managedStoreIdSet = computed(
  () => new Set((currentUser.value?.managedStores || []).map((s) => s?.id).filter(Boolean))
);

const canOperateFromStore = (item) =>
  isGlobalWriteUser.value || managedStoreIdSet.value.has(item?.fromStoreId);

const canOperateToStore = (item) =>
  isGlobalWriteUser.value || managedStoreIdSet.value.has(item?.toStoreId);

const canCancelTransfer = (item) => {
  if (!item) return false;
  if (item.status === 'in_transit') return canOperateFromStore(item);
  if (item.status === 'requested' || item.status === 'approved') {
    return canOperateFromStore(item) || canOperateToStore(item);
  }
  return false;
};

const statusFilter = ref('');
const currentPage = ref(1);
const showCreateForm = ref(false);
const variantSearchKeyword = ref('');
const searchingVariants = ref(false);
const searchedVariants = ref([]);
const variantSearchFeedback = ref('');
const createFormError = ref('');
const creating = ref(false);
const busyTransferId = ref('');
const cancelConfirm = reactive({
  show: false,
  target: null,
});

const cancelConfirmTitle = computed(() =>
  cancelConfirm.target?.status === 'in_transit'
    ? t('inventoryDashboard.storeTransfer.cancelInTransitTitle', '确认取消在途调拨并回滚库存')
    : t('inventoryDashboard.storeTransfer.cancelTitle', '确认取消调拨单')
);

const cancelConfirmMessage = computed(() => {
  const target = cancelConfirm.target;
  if (!target) return '';
  if (target.status === 'in_transit') {
    return t(
      'inventoryDashboard.storeTransfer.cancelInTransitMessage',
      '调拨单 {transferNo} 已发出在途，取消后将把 {qty} 件库存回滚至调出门店「{fromStore}」，确认继续？',
      {
        transferNo: target.transferNo || target.id,
        qty: target.quantity,
        fromStore: target.fromStoreName || target.fromStoreId,
      }
    );
  }
  return t('inventoryDashboard.storeTransfer.cancelMessage', '确定要取消调拨单 {transferNo} 吗？', {
    transferNo: target.transferNo || target.id,
  });
});

const createForm = reactive({
  fromStoreId: '',
  toStoreId: '',
  variantId: '',
  quantity: '1',
  note: '',
});

const localInventoryStores = computed(() => {
  const source =
    Array.isArray(transferPeers.value) && transferPeers.value.length > 0
      ? transferPeers.value
      : props.stores || [];
  return source.filter((s) => s?.isActive !== false && Boolean(s?.hasLocalInventory));
});

const storeSelectOptions = computed(() =>
  localInventoryStores.value.map((s) => ({
    value: s.id,
    label: `${s.name} (${s.code})`,
  }))
);

const variantOptions = computed(() =>
  searchedVariants.value.map((opt) => ({
    value: opt.variantId,
    label: opt.label,
  }))
);

const statusFilterOptions = computed(() => [
  { value: '', label: t('member.transferStatusAll', '全部状态') },
  { value: 'requested', label: t('member.transferStatusRequested', '待审批') },
  { value: 'approved', label: t('member.transferStatusApproved', '已审批待调出') },
  { value: 'in_transit', label: t('member.transferStatusInTransit', '调拨在途') },
  { value: 'received', label: t('member.transferStatusReceived', '已签收') },
  { value: 'cancelled', label: t('member.transferStatusCancelled', '已取消') },
]);

const statusLabel = (status) => {
  const map = {
    requested: t('member.transferStatusRequested', '待审批'),
    approved: t('member.transferStatusApproved', '已审批待调出'),
    in_transit: t('member.transferStatusInTransit', '调拨在途'),
    received: t('member.transferStatusReceived', '已签收'),
    cancelled: t('member.transferStatusCancelled', '已取消'),
  };
  return map[status] || status;
};

const statusBadgeClass = (status) => {
  if (status === 'received') return 'bg-(--color-success-bg) text-(--color-success-text)';
  if (status === 'in_transit') return 'bg-(--color-primary-bg) text-primary';
  if (status === 'approved') return 'bg-(--color-warning-bg) text-(--color-warning-text)';
  if (status === 'cancelled') return 'bg-(--bg-muted) text-(--text-muted)';
  return 'bg-(--bg-muted) text-(--text-secondary)';
};

const reloadTransfers = async (page = currentPage.value) => {
  const targetPage = typeof page === 'number' && page >= 1 ? page : 1;
  currentPage.value = targetPage;
  await loadTransfers({
    status: statusFilter.value || undefined,
    page: targetPage,
    limit: 50,
  });
};

const handleSearchVariants = async () => {
  if (!variantSearchKeyword.value.trim() || searchingVariants.value) return;
  searchingVariants.value = true;
  variantSearchFeedback.value = '';
  try {
    const results = await searchVariantOptions(variantSearchKeyword.value);
    searchedVariants.value = results;
    if (results.length > 0) {
      createForm.variantId = results[0].variantId;
    } else if (!variantSearchError.value) {
      variantSearchFeedback.value = t(
        'member.storeInventoryNoVariantFound',
        '未找到匹配的商品规格，请更换商品名或 SKU 重试'
      );
    }
  } finally {
    searchingVariants.value = false;
  }
};

const handleCreateTransfer = async () => {
  if (creating.value) return;
  createFormError.value = '';
  const rawQty = String(createForm.quantity ?? '').trim();
  const parsedQty = rawQty === '' ? Number.NaN : Number(rawQty);
  if (
    rawQty === '' ||
    !Number.isFinite(parsedQty) ||
    !Number.isInteger(parsedQty) ||
    parsedQty <= 0
  ) {
    createFormError.value = t(
      'inventoryDashboard.storeTransfer.invalidQty',
      '请输入大于 0 的整数调拨数量'
    );
    return;
  }
  if (
    !createForm.fromStoreId ||
    !createForm.toStoreId ||
    createForm.fromStoreId === createForm.toStoreId
  ) {
    createFormError.value = t(
      'inventoryDashboard.storeTransfer.sameStoreError',
      '调出门店与调入门店不能相同'
    );
    return;
  }
  creating.value = true;
  try {
    const created = await createTransfer({
      fromStoreId: createForm.fromStoreId,
      toStoreId: createForm.toStoreId,
      variantId: createForm.variantId,
      quantity: parsedQty,
      note: createForm.note.trim() || undefined,
    });
    if (created) {
      showCreateForm.value = false;
      createForm.note = '';
      createForm.quantity = '1';
      await reloadTransfers(1);
    }
  } finally {
    creating.value = false;
  }
};

const handleAction = async (id, action) => {
  if (busyTransferId.value) return;
  busyTransferId.value = id;
  try {
    const updated = await transitionTransfer(id, action);
    if (updated) {
      await reloadTransfers(currentPage.value);
    }
  } finally {
    busyTransferId.value = '';
  }
};

const requestCancelTransfer = (item) => {
  if (busyTransferId.value) return;
  cancelConfirm.target = item;
  cancelConfirm.show = true;
};

const confirmCancelTransfer = async () => {
  const target = cancelConfirm.target;
  if (!target || busyTransferId.value) return;
  busyTransferId.value = target.id;
  try {
    const updated = await transitionTransfer(target.id, 'cancel');
    if (updated) {
      cancelConfirm.show = false;
      cancelConfirm.target = null;
      await reloadTransfers(currentPage.value);
    }
  } finally {
    busyTransferId.value = '';
  }
};

watch(
  () => props.modelValue,
  async (open) => {
    resetTransferIdempotency();
    createFormError.value = '';
    variantSearchFeedback.value = '';
    cancelConfirm.show = false;
    cancelConfirm.target = null;

    if (!open) {
      statusFilter.value = '';
      currentPage.value = 1;
      showCreateForm.value = false;
      variantSearchKeyword.value = '';
      searchedVariants.value = [];
      createForm.variantId = '';
      createForm.quantity = '1';
      createForm.note = '';
      return;
    }

    showCreateForm.value = false;
    currentPage.value = 1;
    await Promise.all([reloadTransfers(1), loadTransferPeers()]);
    lastStoresVersion = getTopicVersion?.('stores') ?? lastStoresVersion;
    if (localInventoryStores.value.length >= 2) {
      const ownFirst = localInventoryStores.value.find((s) => managedStoreIdSet.value.has(s.id));
      if (ownFirst) {
        const otherFirst = localInventoryStores.value.find((s) => s.id !== ownFirst.id);
        createForm.fromStoreId = otherFirst?.id || localInventoryStores.value[0].id;
        createForm.toStoreId = ownFirst.id;
      } else {
        createForm.fromStoreId = localInventoryStores.value[0].id;
        createForm.toStoreId = localInventoryStores.value[1].id;
      }
    }
  }
);

let lastStoresVersion = getTopicVersion?.('stores') ?? 0;
let stopTransfersRefreshSubscription = null;

const startTransfersRefreshSubscription = () => {
  if (stopTransfersRefreshSubscription || typeof subscribeModule !== 'function') return;
  stopTransfersRefreshSubscription = subscribeModule('stores', () => {
    const version = getTopicVersion?.('stores') ?? 0;
    if (version === lastStoresVersion) return;
    lastStoresVersion = version;
    // 收到 AI 调拨写入等 module_refresh（module='stores'）时自动无感刷新已打开的调拨列表
    if (props.modelValue && !busyTransferId.value) {
      void reloadTransfers(currentPage.value);
    }
  });
};

const stopTransfersRefreshSubscriptionSafe = () => {
  stopTransfersRefreshSubscription?.();
  stopTransfersRefreshSubscription = null;
};

onMounted(() => {
  startTransfersRefreshSubscription();
});

onActivated(() => {
  startTransfersRefreshSubscription();
});

onDeactivated(() => {
  stopTransfersRefreshSubscriptionSafe();
});

onUnmounted(() => {
  stopTransfersRefreshSubscriptionSafe();
});
</script>
