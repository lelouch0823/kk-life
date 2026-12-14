<template>
  <div class="rounded-2xl border border-(--border-color) bg-(--bg-card) p-4">
    <div class="mb-3 flex items-center justify-between">
      <h3 class="text-primary text-sm font-medium">
        {{ t('order.logistics.title', '物流跟踪') }}
      </h3>
      <AppButton
        v-if="mode === 'admin' && canManage"
        variant="ghost"
        size="sm"
        @click="showEditForm = !showEditForm"
      >
        <template #icon-left>
          <AppIcon name="pencil" class="size-4" />
        </template>
        {{ showEditForm ? t('common.cancel') : t('common.edit') }}
      </AppButton>
    </div>

    <!-- 物流信息编辑表单 (仅具备写权限的管理员) -->
    <div
      v-if="showEditForm && mode === 'admin' && canManage"
      class="mb-4 space-y-3 rounded-xl border border-(--border-color) p-3"
    >
      <div class="space-y-1">
        <label class="text-secondary text-xs font-medium">
          {{ t('order.logistics.carrier', '快递公司') }}
        </label>
        <Select
          v-model="editForm.carrier"
          :options="carrierOptions"
          size="sm"
        />
      </div>
      <div class="space-y-1">
        <label class="text-secondary text-xs font-medium">
          {{ t('order.logistics.trackingNo', '运单号') }}
        </label>
        <AppInput
          v-model="editForm.trackingNo"
          :placeholder="t('order.logistics.trackingNoPlaceholder', '输入运单号')"
        />
      </div>
      <AppButton
        variant="primary"
        size="sm"
        :loading="saving"
        :loading-text="t('common.saving', '保存中...')"
        @click="saveLogistics"
      >
        {{ t('common.save') }}
      </AppButton>
    </div>

    <!-- 无物流信息 -->
    <div v-if="!trackingNo && !showEditForm" class="py-4 text-center">
      <AppIcon name="truck" class="mx-auto mb-2 size-8 text-(--text-muted)" />
      <p class="text-sm text-(--text-secondary)">
        {{ t('order.logistics.noTracking', '暂无物流信息') }}
      </p>
      <p v-if="mode === 'admin' && canManage" class="mt-1 text-xs text-(--text-muted)">
        {{ t('order.logistics.clickToSet', '点击编辑按钮添加运单号') }}
      </p>
    </div>

    <!-- 物流轨迹时间线 -->
    <div v-if="trackingNo && !showEditForm">
      <div class="mb-3 flex flex-wrap items-center gap-2">
        <span class="sales-editorial-mono text-xs text-(--text-secondary)">
          {{ carrierName }} · {{ trackingNo }}
        </span>
        <AppButton v-if="mode === 'admin'" variant="link" size="sm" @click="refreshTracking">
          {{ t('common.refresh') }}
        </AppButton>
      </div>

      <div v-if="loading" class="flex items-center justify-center py-6">
        <AppIcon name="spinner" class="size-5 animate-spin text-primary" />
      </div>

      <div v-else-if="trackingEvents.length === 0" class="py-4 text-center">
        <p class="text-sm text-(--text-secondary)">
          {{ t('order.logistics.noEvents', '暂无轨迹信息') }}
        </p>
      </div>

      <div v-else class="relative space-y-0">
        <div
          v-for="(event, index) in trackingEvents"
          :key="event.id"
          class="relative flex gap-3 pb-4 last:pb-0"
        >
          <!-- 连接线 -->
          <div
            v-if="index < trackingEvents.length - 1"
            class="absolute top-5 left-[7px] h-full w-px bg-(--border-color)"
          />

          <!-- 状态圆点 -->
          <div
            class="relative z-10 mt-1 size-[15px] shrink-0 rounded-full border-2"
            :class="
              index === 0
                ? 'border-(--color-primary) bg-(--color-primary)'
                : 'border-(--border-color) bg-(--bg-card)'
            "
          />

          <!-- 内容 -->
          <div class="min-w-0 flex-1">
            <p
              class="text-sm font-medium"
              :class="index === 0 ? 'text-(--text-main)' : 'text-(--text-secondary)'"
            >
              {{ event.statusText }}
            </p>
            <p class="mt-0.5 text-xs text-(--text-muted)">
              {{ event.description }}
            </p>
            <div class="mt-1 flex items-center gap-2 text-xs text-(--text-muted)">
              <span>{{ formatDate(event.timestamp) }}</span>
              <span v-if="event.location">· {{ event.location }}</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, watch } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useToast } from '@/composables/useToast';
import { useAuth } from '@/composables/useAuth';
import { useAppRefreshBus } from '@/composables/useAppRefreshBus';
import { API } from '@/utils/constants';
import { extractErrorMessage } from '@/utils/api-helpers';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppInput from '@/components/ui/AppInput.vue';
import Select from '@/components/ui/Select.vue';
import { formatDate } from '@/utils/formatters';
import { formatReadableLabel } from '@/utils/event-display';

const props = defineProps({
  orderId: { type: String, required: true },
  mode: { type: String, default: 'admin' },
  initialTrackingNo: { type: String, default: '' },
  initialCarrier: { type: String, default: 'express' },
  canManage: { type: Boolean, default: true },
});

const emit = defineEmits(['logistics-updated']);

const { t } = useI18n();
const { addToast } = useToast();
const { authFetch } = useAuth();
const { publishDomainRefresh } = useAppRefreshBus();

const trackingNo = ref(props.initialTrackingNo);
const carrier = ref(props.initialCarrier);
const trackingEvents = ref([]);
const carriers = ref([]);
const loading = ref(false);
const saving = ref(false);
const showEditForm = ref(false);
let trackingRequestId = 0;

const editForm = ref({
  trackingNo: props.initialTrackingNo,
  carrier: props.initialCarrier,
});

const carrierName = computed(() => {
  const found = carriers.value.find((c) => c.code === carrier.value);
  return found?.name || formatReadableLabel(carrier.value);
});

const carrierOptions = computed(() =>
  carriers.value.map((c) => ({ value: c.code, label: c.name }))
);

function getOrderLogisticsEndpoint(id) {
  return `${API.MANAGE_ORDER_BY_ID(id)}/logistics`;
}

async function loadTracking() {
  // 销售端暂无独立物流查询接口，跳过管理端 /api/manage 接口避免 401 报错
  const targetOrderId = props.orderId;
  if (!targetOrderId || props.mode !== 'admin') return;
  const requestId = ++trackingRequestId;
  loading.value = true;
  try {
    const response = await authFetch(getOrderLogisticsEndpoint(targetOrderId));
    const res = await response.json();
    if (requestId !== trackingRequestId || props.orderId !== targetOrderId) return;
    if (res.success) {
      trackingNo.value = res.data?.trackingNo || '';
      carrier.value = res.data?.carrier || 'express';
      editForm.value = {
        trackingNo: trackingNo.value,
        carrier: carrier.value,
      };
      trackingEvents.value = Array.isArray(res.data?.tracking?.events)
        ? res.data.tracking.events
        : [];
      carriers.value = Array.isArray(res.data?.carriers) ? res.data.carriers : [];
    }
  } catch (err) {
    if (requestId !== trackingRequestId || props.orderId !== targetOrderId) return;
    console.error('加载物流信息失败:', err);
  } finally {
    if (requestId === trackingRequestId) {
      loading.value = false;
    }
  }
}

async function refreshTracking() {
  await loadTracking();
}

async function saveLogistics() {
  const targetOrderId = props.orderId;
  if (!props.canManage || !targetOrderId || saving.value) return;
  saving.value = true;
  try {
    const payload = {
      trackingNo: editForm.value.trackingNo,
      carrier: editForm.value.carrier,
    };
    const response = await authFetch(getOrderLogisticsEndpoint(targetOrderId), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const res = await response.json();
    if (res.success) {
      if (props.orderId === targetOrderId) {
        trackingNo.value = payload.trackingNo;
        carrier.value = payload.carrier;
        showEditForm.value = false;
        await loadTracking();
      }
      publishDomainRefresh('orders', { action: 'logistics_update', orderId: targetOrderId });
      emit('logistics-updated');
      addToast({
        message: t('order.logistics.saveSuccess', '物流信息已更新'),
        type: 'success',
      });
    } else {
      // 服务端校验失败（如运单号非法）必须反馈，否则用户以为已保存
      addToast({
        message: res.error || res.message || t('order.logistics.saveFailed', '保存物流信息失败'),
        type: 'error',
      });
    }
  } catch (err) {
    addToast({
      message: extractErrorMessage(err, t('order.logistics.saveFailed', '保存物流信息失败')),
      type: 'error',
    });
  } finally {
    saving.value = false;
  }
}

// 切单立即清空旧物流轨迹与表单状态，防止跨订单串单，并在管理端拉取新单轨迹
watch(
  () => props.orderId,
  (newId, oldId) => {
    if (oldId !== undefined && newId !== oldId) {
      trackingRequestId += 1;
      loading.value = false;
      showEditForm.value = false;
      trackingEvents.value = [];
      trackingNo.value = props.initialTrackingNo;
      carrier.value = props.initialCarrier;
      editForm.value = {
        trackingNo: props.initialTrackingNo,
        carrier: props.initialCarrier,
      };
    }
    if (newId && props.mode === 'admin') {
      void loadTracking();
    }
  },
  { immediate: true }
);

watch(
  () => props.initialTrackingNo,
  (val) => {
    trackingNo.value = val;
    editForm.value.trackingNo = val;
  }
);

watch(
  () => props.initialCarrier,
  (val) => {
    carrier.value = val;
    editForm.value.carrier = val;
  }
);
</script>
