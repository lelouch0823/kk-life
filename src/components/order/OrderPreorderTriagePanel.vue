<template>
  <!-- 加载失败且无任何缓存数据：轻量错误卡 + 重试 -->
  <section
    v-if="!precheckData && error"
    class="space-y-3 rounded-2xl border border-(--border-color) bg-(--bg-card) p-4"
    data-testid="order-preorder-triage-panel-error"
  >
    <div class="flex items-center gap-2">
      <AppIcon name="exclamation-triangle" class="size-4 text-warning" aria-hidden="true" />
      <h3 class="text-xs font-semibold text-(--text-main)">
        {{ t('order.precheck.panelTitle', '智能预审与视觉归并') }}
      </h3>
    </div>
    <p class="text-xs text-(--text-secondary)">
      {{ t('order.precheck.triage.loadFailed', '预审信息加载失败') }}：{{ error }}
    </p>
    <AppButton
      type="button"
      size="sm"
      variant="surface"
      :loading="loading"
      data-testid="triage-precheck-retry"
      @click="load"
    >
      {{ t('common.retry', '重试') }}
    </AppButton>
  </section>

  <!-- 初次加载中且尚无数据：不打断详情页 -->
  <section
    v-else-if="!precheckData && loading"
    class="rounded-2xl border border-(--border-color) bg-(--bg-card) p-4"
    data-testid="order-preorder-triage-panel-loading"
  >
    <div class="flex items-center gap-2 text-xs text-(--text-secondary)">
      <AppIcon name="spinner" class="size-4 animate-spin" aria-hidden="true" />
      <span>{{ t('order.precheck.panelTitle', '智能预审与视觉归并') }}</span>
    </div>
  </section>

  <section
    v-else-if="precheckData"
    class="space-y-4 rounded-2xl border border-(--border-color) bg-(--bg-card) p-4 sm:p-5"
    data-testid="order-preorder-triage-panel"
  >
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="flex items-center gap-2">
        <AppIcon name="sparkles" class="size-4 text-(--text-secondary)" aria-hidden="true" />
        <h3 class="text-sm font-semibold text-(--text-main)">
          {{ t('order.precheck.panelTitle', '智能预审与视觉归并') }}
        </h3>
      </div>
      <AppButton
        type="button"
        size="xs"
        variant="ghost"
        :loading="loading"
        :aria-label="t('order.precheck.reload', '刷新预审')"
        @click="load"
      >
        <template #icon-left>
          <AppIcon name="arrow-path" class="size-3.5" aria-hidden="true" />
        </template>
        {{ t('order.precheck.reload', '刷新预审') }}
      </AppButton>
    </div>

    <!-- 阶段一：确定性规则复核 -->
    <PreorderRulePrecheckSummary :result="precheckData" :adoptable="false" />

    <!-- 阶段二：视觉归并（仅对有成本/采购权限角色可见） -->
    <div v-if="showVisualTriage" class="space-y-3" data-testid="visual-triage-section">
      <div class="flex items-center gap-2 border-t border-(--border-color) pt-3">
        <AppIcon name="link" class="size-3.5 text-(--text-secondary)" aria-hidden="true" />
        <h4 class="text-xs font-semibold text-(--text-main)">
          {{ t('order.precheck.triage.stageTwoTitle', '阶段二 · 视觉归并与历史款匹配') }}
        </h4>
      </div>

      <article
        v-for="item in precheckData.visualTriage"
        :key="item.id"
        :data-testid="`triage-item-${item.id}`"
        class="space-y-3 rounded-xl border border-(--border-color) bg-(--bg-muted)/40 p-3.5"
      >
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="min-w-0">
            <p class="truncate text-xs font-semibold text-(--text-main) sm:text-sm">
              {{ item.line?.snapshotName || item.line?.snapshotSku || item.orderLineId }}
            </p>
            <p class="text-[11px] text-(--text-secondary)">
              <span v-if="item.line?.snapshotSku">{{ item.line.snapshotSku }} · </span>
              {{ t('order.precheck.quantityUnit', '数量 {qty}', { qty: item.line?.orderedQty || 0 }) }}
            </p>
          </div>
          <span
            :data-testid="`triage-status-${item.id}`"
            class="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium"
            :class="statusBadgeClass(item.status)"
          >
            {{ statusLabel(item.status) }}
          </span>
        </div>

        <!-- pending：异步检索中 -->
        <div v-if="item.status === 'pending'" class="space-y-2.5">
          <div
            class="flex items-center gap-2 rounded-lg bg-(--bg-muted) px-3 py-2 text-xs text-(--text-secondary)"
          >
            <AppIcon name="clock" class="size-3.5 shrink-0" aria-hidden="true" />
            <span>{{ t('order.precheck.triage.pendingHint', '系统正在异步检索相似历史款，可稍后查看或手动重跑。') }}</span>
          </div>
          <div v-if="canAct" class="flex flex-wrap gap-2">
            <AppButton
              type="button"
              size="sm"
              variant="surface"
              :loading="actionKey === `${item.id}:rerun`"
              :disabled="Boolean(actionKey)"
              :data-testid="`triage-rerun-${item.id}`"
              @click="rerunItem(item)"
            >
              {{ t('order.precheck.triage.rerun', '手动重跑') }}
            </AppButton>
          </div>
        </div>

        <!-- ready：人工三档分流确认 -->
        <div v-else-if="item.status === 'ready'" class="space-y-3">
          <div
            class="flex items-start gap-2 rounded-lg border px-3 py-2 text-xs"
            :class="confidenceBannerClass(item.confidenceTier)"
            :data-testid="`triage-banner-${item.id}`"
          >
            <AppIcon name="sparkles" class="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            <div class="space-y-1">
              <p v-if="item.confidenceTier === 'high'">
                {{
                  t('order.precheck.triage.highConfidenceHint', '高置信匹配历史款，Top 相似度 {score}%', {
                    score: formatScore(item.topScore),
                  })
                }}
              </p>
              <p v-else-if="item.confidenceTier === 'medium'">
                {{ t('order.precheck.triage.mediumConfidenceHint', '中等置信匹配，请肉眼对比以下候选款') }}
              </p>
              <template v-else>
                <p>
                  {{ t('order.precheck.triage.lowConfidenceHint', '低置信匹配，建议转新供应商寻源') }}
                </p>
                <p v-if="item.errorMessage" class="text-[11px] opacity-90" :data-testid="`triage-error-reason-${item.id}`">
                  {{ errorReasonLabel(item.errorMessage) }}
                </p>
              </template>
            </div>
          </div>

          <div
            v-if="visibleCandidates(item).length > 0"
            class="grid grid-cols-1 gap-3"
            :class="item.confidenceTier === 'medium' ? 'md:grid-cols-3' : ''"
          >
            <div
              v-for="(candidate, index) in visibleCandidates(item)"
              :key="candidate.productId"
              :data-testid="`triage-candidate-${item.id}-${candidate.productId}`"
              class="space-y-2.5 rounded-xl border border-(--border-color) bg-(--bg-card) p-3"
            >
              <div class="flex gap-2.5">
                <div
                  class="flex size-14 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-(--border-color) bg-(--bg-muted)"
                >
                  <img
                    v-if="candidate.imageUrl"
                    :src="candidate.imageUrl"
                    :alt="candidate.name || ''"
                    loading="lazy"
                    class="size-full object-cover"
                  />
                  <AppIcon
                    v-else
                    name="photo"
                    class="size-5 text-(--text-secondary)"
                    aria-hidden="true"
                  />
                </div>
                <div class="min-w-0 flex-1 space-y-0.5 text-xs">
                  <p class="line-clamp-2 font-medium text-(--text-main)">{{ candidate.name }}</p>
                  <p class="text-[11px] text-(--text-secondary)">
                    {{ candidate.sku || '-' }}
                    <span v-if="candidate.brand"> · {{ candidate.brand }}</span>
                  </p>
                  <p class="text-[11px] font-medium text-(--color-primary-text)">
                    {{
                      t('order.precheck.triage.similarity', '相似度 {score}%', {
                        score: formatScore(candidate.similarity),
                      })
                    }}
                  </p>
                </div>
              </div>

              <Select
                v-if="candidate.variants && candidate.variants.length > 0"
                :model-value="selectedVariantByCandidate[variantMapKey(item, candidate)] || ''"
                :options="variantOptions(candidate)"
                :label="t('order.precheck.triage.selectVariantLabel', '规格变体')"
                size="sm"
                @update:model-value="(val) => setSelectedVariant(item, candidate, val)"
              />

              <div class="space-y-1 text-[11px] text-(--text-secondary)">
                <p>
                  <template v-if="candidate.clues?.purchase?.lastPurchasePrice != null">
                    {{
                      t('order.precheck.triage.lastPurchasePrice', '最近采购价 {price}', {
                        price: formatPrice(
                          candidate.clues.purchase.lastPurchasePrice,
                          candidate.clues.purchase.currency
                        ),
                      })
                    }}
                  </template>
                  <template v-else>
                    {{ t('order.precheck.triage.noPurchasePrice', '暂无历史采购价') }}
                  </template>
                  <template v-if="candidate.clues?.purchase?.minPurchasePrice != null">
                    ·
                    {{
                      t('order.precheck.triage.minPurchasePrice', '历史最低 {price}', {
                        price: formatPrice(
                          candidate.clues.purchase.minPurchasePrice,
                          candidate.clues.purchase.currency
                        ),
                      })
                    }}
                  </template>
                </p>
                <p>
                  {{ candidate.clues?.purchase?.supplierName || t('order.precheck.triage.unknownSupplier', '未知供应商') }}
                  <span v-if="candidate.clues?.purchase?.supplierCode">
                    ({{ candidate.clues.purchase.supplierCode }})
                  </span>
                </p>
                <p>
                  {{
                    t('order.precheck.triage.stockClue', '全局可用 {available} · 他店共享现货 {peer}', {
                      available: candidate.clues?.inventory?.globalAvailable ?? 0,
                      peer: candidate.clues?.inventory?.peerStoreStock ?? 0,
                    })
                  }}
                </p>
                <p>
                  {{
                    t('order.precheck.triage.mergeClue', '{orders} 笔待采订单 · 共 {qty} 件待采', {
                      orders: candidate.clues?.merge?.orderCount ?? 0,
                      qty: candidate.clues?.merge?.totalUnmetQty ?? 0,
                    })
                  }}
                </p>
                <ul v-if="mergeSamples(candidate).length > 0" class="space-y-0.5 pl-3">
                  <li v-for="sample in mergeSamples(candidate)" :key="`${sample.orderId}-${sample.storeId}`">
                    {{ sample.orderNo }}<span v-if="sample.storeName">（{{ sample.storeName }}）</span> ·
                    {{ t('order.precheck.quantityUnit', '数量 {qty}', { qty: sample.quantity || 0 }) }}
                  </li>
                </ul>
              </div>

              <AppButton
                v-if="canAct"
                type="button"
                :variant="item.confidenceTier === 'high' && index === 0 ? 'primary' : 'surface'"
                size="sm"
                class="w-full"
                :loading="actionKey === linkActionKey(item, candidate)"
                :disabled="Boolean(actionKey)"
                :data-testid="`triage-link-${item.id}-${candidate.productId}`"
                @click="confirmLink(item, candidate)"
              >
                {{ linkButtonLabel(item, index) }}
              </AppButton>
            </div>
          </div>

          <div v-if="item.confidenceTier === 'low' && canAct" class="flex flex-wrap gap-2">
            <AppButton
              type="button"
              variant="primary"
              size="sm"
              :loading="actionKey === `${item.id}:sourcing`"
              :disabled="Boolean(actionKey)"
              :data-testid="`triage-sourcing-${item.id}`"
              @click="confirmSourcing(item)"
            >
              {{ t('order.precheck.triage.confirmSourcing', '确认转新供应商寻源') }}
            </AppButton>
            <AppButton
              type="button"
              variant="surface"
              size="sm"
              :loading="actionKey === `${item.id}:rerun`"
              :disabled="Boolean(actionKey)"
              :data-testid="`triage-rerun-${item.id}`"
              @click="rerunItem(item)"
            >
              {{ t('order.precheck.triage.rerunSearch', '重新检索') }}
            </AppButton>
          </div>
        </div>

        <!-- linked：已关联历史款 -->
        <div
          v-else-if="item.status === 'linked'"
          class="space-y-1 rounded-lg bg-(--color-success-bg) px-3 py-2 text-xs text-(--color-success-text)"
          :data-testid="`triage-linked-${item.id}`"
        >
          <p class="flex items-center gap-1.5 font-medium">
            <AppIcon name="check-circle" class="size-3.5" aria-hidden="true" />
            {{ t('order.precheck.triage.linkedBadge', '已关联历史款') }}
          </p>
          <p>
            {{
              t('order.precheck.triage.linkedVariantInfo', '绑定变体：{variantId}', {
                variantId: item.resolvedVariantId || '-',
              })
            }}
            <span v-if="item.reviewedAt"> · {{ formatReviewTime(item.reviewedAt) }}</span>
          </p>
          <p v-if="item.reviewedBy">
            {{ t('order.precheck.triage.reviewedByLabel', '处理人：{actor}', { actor: item.reviewedBy }) }}
          </p>
          <p v-if="item.reviewNote">{{ item.reviewNote }}</p>
        </div>

        <!-- sourcing_confirmed：已确认寻源 -->
        <div
          v-else-if="item.status === 'sourcing_confirmed'"
          class="space-y-1 rounded-lg bg-(--color-success-bg) px-3 py-2 text-xs text-(--color-success-text)"
          :data-testid="`triage-sourcing-confirmed-${item.id}`"
        >
          <p class="flex items-center gap-1.5 font-medium">
            <AppIcon name="check-circle" class="size-3.5" aria-hidden="true" />
            {{ t('order.precheck.triage.sourcingConfirmedBadge', '已确认转新供应商寻源') }}
          </p>
          <p v-if="item.reviewedBy || item.reviewedAt">
            <span v-if="item.reviewedBy">
              {{ t('order.precheck.triage.reviewedByLabel', '处理人：{actor}', { actor: item.reviewedBy }) }}
            </span>
            <span v-if="item.reviewedBy && item.reviewedAt"> · </span>
            <span v-if="item.reviewedAt">{{ formatReviewTime(item.reviewedAt) }}</span>
          </p>
          <p v-if="item.reviewNote">{{ item.reviewNote }}</p>
        </div>
      </article>
    </div>
  </section>
</template>

<script setup>
import { ref, reactive, computed, onMounted, watch } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useToast } from '@/composables/useToast';
import { useRequestAdapters } from '@/composables/useRequestAdapters';
import { API } from '@/utils/constants';
import { extractErrorMessage } from '@/utils/api-helpers';
import { createIdempotencyKey } from '@/utils/idempotency';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import Select from '@/components/ui/Select.vue';
import PreorderRulePrecheckSummary from './PreorderRulePrecheckSummary.vue';

const props = defineProps({
  orderId: { type: String, required: true },
  orderUpdatedAt: { type: [Number, String], default: null },
  canManage: { type: Boolean, default: false },
});

const emit = defineEmits(['refresh-order']);

const { t } = useI18n();
const { addToast } = useToast();
const { requestAuth } = useRequestAdapters();

const loading = ref(false);
const actionKey = ref('');
const error = ref('');
const precheckData = ref(null);
const selectedVariantByCandidate = reactive({});
let loadSeq = 0;

const canAct = computed(() =>
  Boolean(props.canManage || precheckData.value?.permissions?.canManageTriage)
);

const showVisualTriage = computed(() =>
  Boolean(
    precheckData.value?.visualTriageVisible &&
      Array.isArray(precheckData.value?.visualTriage) &&
      precheckData.value.visualTriage.length > 0
  )
);

const parseJsonBody = async (res) => {
  return res && typeof res.json === 'function' ? await res.json().catch(() => null) : res;
};

const load = async () => {
  if (!props.orderId) return;
  const seq = ++loadSeq;
  loading.value = true;
  error.value = '';
  try {
    const res = await requestAuth(API.MANAGE_ORDER_PRECHECK(props.orderId), { method: 'GET' });
    const json = await parseJsonBody(res);
    if (seq !== loadSeq) return;
    if ((res && res.ok === false) || !json || json.success === false) {
      throw new Error(json?.error || json?.message || t('common.networkError', '网络错误'));
    }
    const data = json.data || null;
    precheckData.value = data;
    if (Array.isArray(data?.visualTriage)) {
      for (const item of data.visualTriage) {
        for (const candidate of item.candidates || []) {
          const key = variantMapKey(item, candidate);
          if (!selectedVariantByCandidate[key]) {
            selectedVariantByCandidate[key] =
              candidate.variantId || candidate.variants?.[0]?.variantId || '';
          }
        }
      }
    }
  } catch (err) {
    if (seq !== loadSeq) return;
    error.value = extractErrorMessage(err, t('common.networkError', '网络错误'));
  } finally {
    if (seq === loadSeq) loading.value = false;
  }
};

onMounted(() => {
  void load();
});

watch(
  () => [props.orderId, props.orderUpdatedAt],
  (next, prev) => {
    if (!prev || next[0] !== prev[0] || next[1] !== prev[1]) {
      void load();
    }
  }
);

const formatScore = (score) => (Number(score || 0) * 100).toFixed(1);

const formatPrice = (val, currency) => `${currency ? `${currency} ` : ''}${val}`;

const formatReviewTime = (ts) => {
  const date = new Date(Number(ts));
  if (Number.isNaN(date.getTime())) return String(ts);
  return date.toLocaleString('zh-CN', { hour12: false });
};

const statusLabel = (status) => {
  if (status === 'ready') return t('order.precheck.triage.ready', '待确认');
  if (status === 'linked') return t('order.precheck.triage.linked', '已关联');
  if (status === 'sourcing_confirmed') {
    return t('order.precheck.triage.sourcing_confirmed', '已确认寻源');
  }
  return t('order.precheck.triage.pending', '检索中');
};

const statusBadgeClass = (status) => {
  if (status === 'ready') {
    return 'border-(--border-warning) bg-(--color-warning-bg) text-(--color-warning-text)';
  }
  if (status === 'linked' || status === 'sourcing_confirmed') {
    return 'border-(--border-success) bg-(--color-success-bg) text-(--color-success-text)';
  }
  return 'border-(--border-color) bg-(--bg-muted) text-(--text-secondary)';
};

const confidenceBannerClass = (tier) => {
  if (tier === 'high') {
    return 'border-(--border-success) bg-(--color-success-bg) text-(--color-success-text)';
  }
  if (tier === 'medium') {
    return 'border-warning/30 bg-(--color-warning-bg) text-(--color-warning-text)';
  }
  return 'border-(--border-color) bg-(--bg-muted) text-(--text-secondary)';
};

const errorReasonLabel = (code) => {
  const key = `order.precheck.errorReason.${code}`;
  return t(key, code);
};

const visibleCandidates = (item) => {
  const list = Array.isArray(item?.candidates) ? item.candidates : [];
  if (item?.confidenceTier === 'high') return list;
  return list.slice(0, 3);
};

const variantMapKey = (item, candidate) => `${item.id}:${candidate.productId}`;

const variantOptions = (candidate) => {
  return (candidate?.variants || []).map((v) => {
    const summary = Object.values(v.options || {})
      .filter((val) => typeof val === 'string' || typeof val === 'number')
      .filter(Boolean)
      .join(' / ');
    return {
      value: String(v.variantId),
      label: `${v.sku || v.variantId}${summary ? ` · ${summary}` : ''}`,
    };
  });
};

const setSelectedVariant = (item, candidate, val) => {
  selectedVariantByCandidate[variantMapKey(item, candidate)] = String(val || '');
};

const mergeSamples = (candidate) => {
  const list = candidate?.clues?.merge?.sampleOrders;
  return Array.isArray(list) ? list.slice(0, 3) : [];
};

const linkActionKey = (item, candidate) => `${item.id}:link:${candidate.productId}`;

const linkButtonLabel = (item, index) => {
  if (item.confidenceTier === 'high') {
    return index === 0
      ? t('order.precheck.triage.confirmLinkPrimary', '确认关联该历史款')
      : t('order.precheck.triage.confirmLinkThis', '确认关联此款');
  }
  if (item.confidenceTier === 'low') {
    return t('order.precheck.triage.stillLink', '仍然关联此款');
  }
  return t('order.precheck.triage.confirmLinkThis', '确认关联此款');
};

const runWriteAction = async (key, url, body, successMessage) => {
  if (actionKey.value) return;
  actionKey.value = key;
  try {
    const res = await requestAuth(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': createIdempotencyKey(),
      },
      body: JSON.stringify(body || {}),
    });
    const json = await parseJsonBody(res);
    if ((res && res.ok === false) || json?.success === false) {
      throw new Error(json?.error || json?.message || t('common.operationFailed', '操作失败'));
    }
    addToast({ message: successMessage, type: 'success' });
    await load();
    emit('refresh-order');
  } catch (err) {
    addToast({
      message: extractErrorMessage(err, t('common.operationFailed', '操作失败')),
      type: 'error',
    });
  } finally {
    actionKey.value = '';
  }
};

const confirmLink = (item, candidate) => {
  const variantId =
    selectedVariantByCandidate[variantMapKey(item, candidate)] ||
    candidate.variantId ||
    candidate.variants?.[0]?.variantId ||
    '';
  if (!candidate.productId || !variantId) {
    addToast({
      message: extractErrorMessage(new Error(t('common.operationFailed', '操作失败')), t('common.operationFailed', '操作失败')),
      type: 'error',
    });
    return;
  }
  return runWriteAction(
    linkActionKey(item, candidate),
    API.MANAGE_PREORDER_TRIAGE_CONFIRM(item.id),
    { productId: candidate.productId, variantId },
    t('order.precheck.triage.linkSuccess', '已确认关联历史款并重算需求')
  );
};

const confirmSourcing = (item) => {
  return runWriteAction(
    `${item.id}:sourcing`,
    API.MANAGE_PREORDER_TRIAGE_SOURCING(item.id),
    {},
    t('order.precheck.triage.sourcingSuccess', '已确认转新供应商寻源')
  );
};

const rerunItem = (item) => {
  return runWriteAction(
    `${item.id}:rerun`,
    API.MANAGE_PREORDER_TRIAGE_RERUN(item.id),
    {},
    t('order.precheck.triage.rerunSuccess', '已重新提交视觉检索')
  );
};
</script>
