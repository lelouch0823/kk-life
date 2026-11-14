<template>
  <div :data-sales-order-mode="salesOrderEntry">
    <div v-if="loading" class="flex h-64 items-center justify-center">
      <AppIcon name="spinner" class="text-primary size-8 animate-spin" />
    </div>
    <OrderDetail
      v-else-if="order"
      :order="order"
      mode="sales"
      :comment-error="commentError"
      :pending-comment="pendingComment"
      :comment-clear-key="commentClearKey"
      :commenting="commenting"
      @back="handleBack"
      @comment="handleComment"
      @refresh="handleRefresh"
      @duplicate="handleDuplicate"
    />
    <AsyncStatePanel
      v-else-if="detailError"
      state="error"
      :description="detailError"
      @retry="fetchOrder"
    />
    <div v-else class="flex min-h-[70vh] items-center justify-center px-4">
      <EmptyState
        icon="search"
        :title="t('common.orderNotFound')"
        :description="t('common.orderNotFoundDesc')"
      >
        <template #action>
          <router-link
            :to="`/sales/${token}`"
            class="bg-primary inline-flex items-center justify-center rounded-lg px-4 py-2 text-sm font-medium text-(--text-inverse) transition-all hover:bg-(--color-primary-hover) active:scale-95"
          >
            {{ t('order.detail.backToList') }}
          </router-link>
        </template>
      </EmptyState>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, inject, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useOrders } from '@/composables/useOrders';
import { useI18n } from '@/composables/useI18n'; // Assuming simple t function or similar
import {
  resolveOrderProductName,
  resolveOrderQuantity,
  resolveOrderSnapshotField,
} from '@/utils/order-display';
import OrderDetail from '@/components/order/OrderDetail.vue';
import EmptyState from '@/components/ui/EmptyState.vue';
import AsyncStatePanel from '@/components/common/AsyncStatePanel.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import { extractErrorMessage } from '@/utils/api-helpers';

const route = useRoute();
const router = useRouter();
const { t } = useI18n(); // You might need to adjust based on your useI18n implementation

const token = computed(() => route.params.token);
const orderId = computed(() => route.params.id);

// We use useOrders locally for single order fetching,
// OR we could use the one injected if we want to share cache,
// but Detail often needs fresh data.
const { getSalesOrder, addSalesComment } = useOrders();

const order = ref(null);
const loading = ref(true);
const detailError = ref('');
const commentError = ref('');
const pendingComment = ref('');
const commentClearKey = ref(0);
const commenting = ref(false);
let detailRequestId = 0;

// Inject for shared actions if needed, e.g. causing a list refresh
const salesContext = inject('salesContext', {});
const {
  loadOrders = async () => {},
  setPrefillData = () => {},
  salesOrderMode = ref('legacy'),
} = salesContext;
const salesOrderEntry = computed(() => salesOrderMode.value || 'legacy');

const fetchOrder = async () => {
  const requestId = ++detailRequestId;
  if (!token.value || !orderId.value) {
    order.value = null;
    detailError.value = '';
    loading.value = false;
    return false;
  }

  loading.value = true;
  detailError.value = '';
  try {
    const data = await getSalesOrder(token.value, orderId.value);
    if (requestId !== detailRequestId) return false;
    if (data) {
      order.value = data;
      return true;
    } else {
      order.value = null;
      detailError.value = t('common.loadFailed');
      return false;
    }
  } catch (e) {
    order.value = null;
    detailError.value = extractErrorMessage(e, t('common.loadFailed'));
    return false;
  } finally {
    if (requestId === detailRequestId) {
      loading.value = false;
    }
  }
};

const handleBack = () => {
  router.push(`/sales/${token.value}`);
};

const handleComment = async (comment) => {
  if (!order.value || commenting.value) return;
  commenting.value = true;
  pendingComment.value = comment;

  try {
    const success = await addSalesComment(token.value, order.value.id, comment);
    if (success) {
      commentError.value = '';
      commentClearKey.value += 1;
      await fetchOrder();
    } else {
      commentError.value = t('common.loadFailed');
    }
  } finally {
    commenting.value = false;
  }
};

const handleRefresh = async () => {
  await fetchOrder();
  // Optionally refresh the list in background
  if (loadOrders) loadOrders();
};

const handleDuplicate = (sourceOrder) => {
  // Logic extracted from Sales.vue
  const currentData = sourceOrder.currentData || {};
  const prefillFiles = (sourceOrder.files || []).map((f) => ({
    id: f.id,
    name: f.name,
    url: f.url,
    mimeType: f.mimeType,
    size: f.size,
    isLocal: false,
  }));

  const prefill = {
    name: resolveOrderProductName(sourceOrder),
    brand: resolveOrderSnapshotField(sourceOrder, 'brand'),
    series: resolveOrderSnapshotField(sourceOrder, 'series'),
    size: resolveOrderSnapshotField(sourceOrder, 'size'),
    color: resolveOrderSnapshotField(sourceOrder, 'color'),
    material: resolveOrderSnapshotField(sourceOrder, 'material'),
    quantity: resolveOrderQuantity(sourceOrder),
    remark: resolveOrderSnapshotField(sourceOrder, 'remark'),
    deadline: '',
    files: prefillFiles,
  };

  // Use setter from context
  if (setPrefillData) {
    setPrefillData(prefill);
    router.push(`/sales/${token.value}/create`);
  }
};

watch(
  [token, orderId],
  () => {
    fetchOrder();
  },
  { immediate: true }
);
</script>
