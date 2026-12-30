<template>
  <div class="space-y-6">
    <!-- 标题 -->
    <PageHeader
      :title="t('order.receivables.title')"
      :description="t('order.receivables.subtitle')"
    />

    <!-- 加载状态 -->
    <div v-if="loading" class="py-12 text-center">
      <div
        class="border-primary mx-auto h-8 w-8 animate-spin rounded-full border-2 border-t-transparent"
      />
    </div>

    <template v-else>
      <!-- 加载失败：财务数据绝不能把失败伪装成"没有欠款" -->
      <div v-if="loadError" class="rounded-2xl border border-(--border-color) bg-(--bg-card) p-8">
        <EmptyState
          icon="exclamation-triangle"
          :title="t('common.error.network_error')"
          :description="loadError"
        >
          <template #action>
            <AppButton
              variant="secondary"
              :text="t('common.action.retry')"
              @click="loadReceivables"
            />
          </template>
        </EmptyState>
      </div>

      <template v-else>
        <!-- 汇总卡片 -->
        <div class="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
          <div class="min-w-0 rounded-2xl border border-(--border-color) bg-(--bg-card) p-5">
            <div class="text-sm text-(--text-secondary)">
              {{ t('order.receivables.totalOutstanding') }}
            </div>
            <div
              class="text-danger mt-2 text-2xl leading-tight font-bold break-words tabular-nums xl:text-3xl"
            >
              {{ formatCurrency(summary.totalOutstanding) }}
            </div>
            <div class="mt-1 text-xs text-(--text-secondary)">
              {{ summary.orderCount }} {{ t('order.receivables.orderCount') }}
            </div>
          </div>

          <div class="min-w-0 rounded-2xl border border-(--border-color) bg-(--bg-card) p-5">
            <div class="text-sm text-(--text-secondary)">
              {{ t('order.receivables.totalPaid') }}
            </div>
            <div
              class="text-success mt-2 text-2xl leading-tight font-bold break-words tabular-nums xl:text-3xl"
            >
              {{ formatCurrency(summary.totalPaid) }}
            </div>
          </div>

          <div class="min-w-0 rounded-2xl border border-(--border-color) bg-(--bg-card) p-5">
            <div class="text-sm text-(--text-secondary)">
              {{ t('order.receivables.orderCount') }}
            </div>
            <div
              class="mt-2 text-2xl leading-tight font-bold text-(--text-main) tabular-nums xl:text-3xl"
            >
              {{ summary.orderCount }}
            </div>
          </div>
        </div>

        <!-- 账龄分析 -->
        <div class="rounded-2xl border border-(--border-color) bg-(--bg-card) p-5">
          <h3 class="mb-4 text-sm font-medium text-(--text-main)">
            {{ t('order.receivables.aging') }}
          </h3>

          <div class="space-y-4 sm:space-y-3">
            <div
              v-for="bucket in summary.aging"
              :key="bucket.label"
              class="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-4"
            >
              <div class="flex items-center justify-between gap-2 sm:w-20 sm:shrink-0">
                <span class="text-sm font-medium text-(--text-secondary) sm:font-normal">
                  {{ getAgingLabel(bucket.label) }}
                </span>
                <div class="flex items-baseline gap-2 sm:hidden">
                  <span class="font-mono text-sm font-semibold text-(--text-main) tabular-nums">
                    {{ formatCurrency(bucket.outstanding) }}
                  </span>
                  <span class="text-xs text-(--text-muted)">
                    ({{ bucket.orderCount }} {{ t('order.receivables.orderCount') }})
                  </span>
                </div>
              </div>
              <div class="min-w-0 flex-1">
                <div class="h-3 overflow-hidden rounded-full bg-(--bg-secondary) sm:h-6">
                  <div
                    class="h-full rounded-full transition-all duration-500"
                    :class="getAgingColor(bucket.label)"
                    :style="{ width: getAgingPercent(bucket.outstanding) + '%' }"
                  />
                </div>
                <div class="mt-1 text-right text-xs text-(--text-muted) sm:hidden">
                  {{
                    t('order.receivables.paidShort', { amount: formatCurrency(bucket.totalPaid) })
                  }}
                </div>
              </div>
              <div class="hidden w-32 shrink-0 text-right sm:block">
                <div class="font-mono text-sm font-medium break-words tabular-nums">
                  {{ formatCurrency(bucket.outstanding) }}
                </div>
                <div class="text-xs break-words text-(--text-muted)">
                  {{
                    t('order.receivables.paidShort', { amount: formatCurrency(bucket.totalPaid) })
                  }}
                </div>
              </div>
              <div
                class="hidden w-20 shrink-0 text-right text-xs whitespace-nowrap text-(--text-secondary) sm:block"
              >
                {{ bucket.orderCount }} {{ t('order.receivables.orderCount') }}
              </div>
            </div>
          </div>
        </div>

        <!-- 欠款客户排行 -->
        <div class="rounded-2xl border border-(--border-color) bg-(--bg-card) p-5">
          <h3 class="mb-4 text-sm font-medium text-(--text-main)">
            {{ t('order.receivables.topDebtors') }}
          </h3>

          <div v-if="summary.topDebtors.length > 0" class="overflow-x-auto">
            <table class="w-full text-sm">
              <thead>
                <tr class="border-b border-(--border-color)">
                  <th class="px-4 py-3 text-left text-(--text-secondary)">
                    {{ t('order.receivables.customer') }}
                  </th>
                  <th class="px-4 py-3 text-left text-(--text-secondary)">
                    {{ t('order.receivables.company') }}
                  </th>
                  <th class="px-4 py-3 text-right whitespace-nowrap text-(--text-secondary)">
                    {{ t('order.receivables.orderCountShort') }}
                  </th>
                  <th class="px-4 py-3 text-right whitespace-nowrap text-(--text-secondary)">
                    {{ t('order.receivables.outstandingAmount') }}
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="debtor in summary.topDebtors"
                  :key="debtor.customerId"
                  class="border-b border-(--border-color) last:border-0"
                >
                  <td class="px-4 py-3">{{ debtor.customerName }}</td>
                  <td class="px-4 py-3 text-(--text-secondary)">
                    {{ debtor.customerCompany || '-' }}
                  </td>
                  <td class="px-4 py-3 text-right whitespace-nowrap">{{ debtor.orderCount }}</td>
                  <td class="text-danger px-4 py-3 text-right font-medium whitespace-nowrap">
                    {{ formatCurrency(debtor.outstanding) }}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <div v-else class="py-8 text-center text-sm text-(--text-secondary)">
            {{ t('order.receivables.noDebtors') }}
          </div>
        </div>
      </template>
    </template>
  </div>
</template>

<script setup>
import { ref } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useAuth } from '@/composables/useAuth';
import { useKeepAliveRefresh } from '@/composables/useAsyncView';
import { useAIPageContext } from '@/composables/useAIPageContext';
import { isAbortError } from '@/utils/app-error';
import { API } from '@/utils/constants';
import { formatReadableLabel } from '@/utils/event-display';
import { formatCurrency } from '@/utils/formatters';
import EmptyState from '@/components/ui/EmptyState.vue';
import AppButton from '@/components/ui/AppButton.vue';
import PageHeader from '@/design-system/composed/PageHeader.vue';

const { t } = useI18n();
useAIPageContext({
  path: '/admin/receivables',
  pageTitle: () => t('router.receivables', '应收账款'),
});
const { authFetch } = useAuth();

const loading = ref(true);
const loadError = ref('');
const summary = ref({
  orderCount: 0,
  totalQuantity: 0,
  totalPaid: 0,
  totalOutstanding: 0,
  aging: [],
  topDebtors: [],
});

let loadSeq = 0;
let activeController = null;

function abortPendingLoad() {
  loadSeq += 1;
  if (activeController) {
    activeController.abort();
    activeController = null;
  }
}

/**
 * 加载应收账款数据（含请求序号与 AbortController 并发守卫）
 */
async function loadReceivables() {
  const seq = ++loadSeq;
  if (activeController) {
    activeController.abort();
  }
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  activeController = controller;

  loading.value = true;
  loadError.value = '';
  try {
    const res = await authFetch(
      API.MANAGE_RECEIVABLES,
      controller ? { signal: controller.signal } : undefined
    );
    const data = await res.json();
    if (seq !== loadSeq || controller?.signal.aborted) return;

    if (data.success) {
      summary.value = data.data;
    } else {
      loadError.value = data.message || t('common.loadFailed');
    }
  } catch (err) {
    if (seq !== loadSeq || isAbortError(err)) return;
    loadError.value = err?.message || t('common.networkError');
  } finally {
    if (activeController === controller) {
      activeController = null;
    }
    if (seq === loadSeq) {
      loading.value = false;
    }
  }
}

/**
 * 获取账龄标签
 */
function getAgingLabel(label) {
  const labels = {
    '0-30': t('order.receivables.agingLabels.0-30'),
    '31-60': t('order.receivables.agingLabels.31-60'),
    '61-90': t('order.receivables.agingLabels.61-90'),
    '90+': t('order.receivables.agingLabels.90+'),
  };
  return labels[label] || formatReadableLabel(label);
}

/**
 * 获取账龄颜色
 */
function getAgingColor(label) {
  const colors = {
    '0-30': 'bg-success',
    '31-60': 'bg-warning',
    '61-90': 'bg-danger/75',
    '90+': 'bg-danger',
  };
  return colors[label] || 'bg-primary';
}

/**
 * 计算账龄百分比
 */
function getAgingPercent(amount) {
  const maxAmount = Math.max(...summary.value.aging.map((b) => Number(b.outstanding) || 0), 1);
  return Math.min(100, ((Number(amount) || 0) / maxAmount) * 100);
}

useKeepAliveRefresh({
  topics: ['receivables', 'orders'],
  load: () => {
    void loadReceivables();
  },
  onDeactivate: () => {
    abortPendingLoad();
  },
});
</script>
