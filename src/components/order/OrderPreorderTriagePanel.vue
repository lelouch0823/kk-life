<template>
  <!-- 加载失败且无任何已加载数据：轻量错误卡 + 重试 -->
  <section
    v-if="!hasLoadedOnce && error"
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
      {{ t('order.precheck.triage.loadFailed', '预审信息加载失败') }} - {{ error }}
    </p>
    <AppButton
      type="button"
      size="sm"
      variant="surface"
      :loading="loading"
      data-testid="triage-precheck-retry"
      @click="load()"
    >
      {{ t('common.retry', '重试') }}
    </AppButton>
  </section>

  <!-- 初次加载中且尚无数据：不打断详情页 -->
  <section
    v-else-if="!hasLoadedOnce && loading"
    class="rounded-2xl border border-(--border-color) bg-(--bg-card) p-4"
    data-testid="order-preorder-triage-panel-loading"
  >
    <div class="flex items-center gap-2 text-xs text-(--text-secondary)">
      <AppIcon name="spinner" class="size-4 animate-spin" aria-hidden="true" />
      <span>{{ t('order.precheck.panelTitle', '智能预审与视觉归并') }}</span>
    </div>
  </section>

  <section
    v-else-if="hasLoadedOnce"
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
        @click="load()"
      >
        <template #icon-left>
          <AppIcon name="arrow-path" class="size-3.5" aria-hidden="true" />
        </template>
        {{ t('order.precheck.reload', '刷新预审') }}
      </AppButton>
    </div>

    <!-- 队列模式工具条：状态筛选 + 总数 + 刷新 -->
    <div
      v-if="!props.orderId"
      class="flex flex-wrap items-end justify-between gap-3 rounded-xl border border-(--border-color) p-3"
      data-testid="triage-queue-toolbar"
    >
      <div class="w-full sm:w-52" data-testid="triage-queue-status-filter">
        <Select
          :model-value="queueStatus"
          :options="queueStatusOptions"
          :label="t('order.precheck.triage.queueStatusLabel', '状态筛选')"
          size="sm"
          @update:model-value="handleQueueStatusChange"
        />
      </div>
      <div class="flex items-center gap-3">
        <span class="text-xs text-(--text-secondary)" data-testid="triage-queue-total">
          {{ t('order.precheck.triage.queueTotal', '共 {count} 条', { count: queueTotal }) }}
        </span>
        <AppButton
          type="button"
          size="sm"
          variant="surface"
          :loading="loading"
          data-testid="triage-queue-refresh"
          @click="load()"
        >
          {{ t('order.precheck.reload', '刷新预审') }}
        </AppButton>
      </div>
    </div>

    <p v-if="error" class="text-xs text-warning" data-testid="triage-inline-error">{{ error }}</p>

    <!-- 阶段一：确定性规则复核（仅订单内嵌模式展示） -->
    <PreorderRulePrecheckSummary
      v-if="props.orderId && precheckData"
      :result="precheckData"
      :adoptable="false"
    />

    <!-- 阶段二：视觉归并 -->
    <div v-if="showVisualTriage" class="space-y-3" data-testid="visual-triage-section">
      <div class="flex items-center gap-2 border-t border-(--border-color) pt-3">
        <AppIcon name="link" class="size-3.5 text-(--text-secondary)" aria-hidden="true" />
        <h4 class="text-xs font-semibold text-(--text-main)">
          {{ t('order.precheck.triage.stageTwoTitle', '阶段二 · 视觉归并与历史款匹配') }}
        </h4>
      </div>

      <p
        v-if="props.orderId && precheckData?.visualTriageSummary?.capped"
        class="rounded-lg border border-warning/30 bg-(--color-warning-bg) px-3 py-2 text-xs text-warning"
        data-testid="triage-capped-notice"
      >
        {{
          t(
            'order.precheck.triage.cappedNotice',
            '另有 {count} 行无标带图商品暂未生成自动预审卡片（单次处理预算上限保护）',
            { count: precheckData.visualTriageSummary.untrackedUnboundImageLines || 0 }
          )
        }}
      </p>

      <div
        v-if="displayTriageItems.length === 0"
        class="rounded-xl border border-dashed border-(--border-color) px-3 py-6 text-center text-xs text-(--text-secondary)"
        data-testid="triage-queue-empty"
      >
        {{ t('order.precheck.triage.queueEmpty', '暂无待处理视觉归并项') }}
      </div>

      <article
        v-for="item in preparedItems"
        :key="item.id"
        :data-testid="`triage-item-${item.id}`"
        class="space-y-3 rounded-xl border border-(--border-color) bg-(--bg-muted)/40 p-3.5"
      >
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="min-w-0">
            <p
              v-if="!props.orderId"
              class="text-xs font-semibold text-(--color-primary-text)"
              :data-testid="`triage-order-ref-${item.id}`"
            >
              {{
                t('order.precheck.triage.queueOrderLabel', '订单 {orderNo}', {
                  orderNo: item.orderNo || item.orderId || '-',
                })
              }}
              <span v-if="item.storeName" class="ml-1 font-normal text-(--text-secondary)">
                · {{ item.storeName }}
              </span>
            </p>
            <p class="truncate text-xs font-semibold text-(--text-main) sm:text-sm">
              {{
                item.line?.snapshotName ||
                item.line?.snapshotSku ||
                item.orderLineId ||
                t('order.precheck.unnamedLine', '未命名商品')
              }}
            </p>
            <p class="text-[11px] text-(--text-secondary)">
              <span v-if="item.line?.snapshotSku">{{ item.line.snapshotSku }} · </span>
              {{
                t('order.precheck.quantityUnit', '数量 {qty}', { qty: item.line?.orderedQty || 0 })
              }}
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

        <div
          v-if="item.clues?.sameImageOrderCount > 0"
          class="rounded-lg border border-(--border-color) bg-(--bg-muted) px-3 py-2 text-[11px] text-(--text-secondary)"
          :data-testid="`triage-same-image-${item.id}`"
        >
          {{
            t('order.precheck.triage.sameImageHint', '同图预订单共 {count} 笔', {
              count: item.clues.sameImageOrderCount,
            })
          }}
          <template v-if="sameImageOrderNos(item).length > 0">
            ({{ sameImageOrderNos(item).join(', ') }})
          </template>
        </div>

        <!-- pending：异步检索中 -->
        <div v-if="item.status === 'pending'" class="space-y-2.5">
          <div
            class="flex items-center gap-2 rounded-lg bg-(--bg-muted) px-3 py-2 text-xs text-(--text-secondary)"
          >
            <AppIcon name="clock" class="size-3.5 shrink-0" aria-hidden="true" />
            <span>{{
              t(
                'order.precheck.triage.pendingHint',
                '系统正在异步检索相似历史款，可稍后查看或手动重跑。'
              )
            }}</span>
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
                  t(
                    'order.precheck.triage.highConfidenceHint',
                    '高置信匹配历史款，Top 相似度 {score}%',
                    {
                      score: formatScore(item.topScore),
                    }
                  )
                }}
              </p>
              <p v-else-if="item.confidenceTier === 'medium'">
                {{
                  t(
                    'order.precheck.triage.mediumConfidenceHint',
                    '中等置信匹配，请肉眼对比以下候选款'
                  )
                }}
              </p>
              <template v-else>
                <p>
                  {{
                    t('order.precheck.triage.lowConfidenceHint', '低置信匹配，建议转新供应商寻源')
                  }}
                </p>
                <p
                  v-if="item.errorMessage"
                  class="text-[11px] opacity-90"
                  :data-testid="`triage-error-reason-${item.id}`"
                >
                  {{ errorReasonLabel(item.errorMessage) }}
                </p>
              </template>
            </div>
          </div>

          <div
            v-if="item.preparedCandidates.length > 0"
            class="grid grid-cols-1 gap-3"
            :class="item.confidenceTier === 'medium' ? 'md:grid-cols-3' : ''"
          >
            <div
              v-for="(candidate, index) in item.preparedCandidates"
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
                    {{ candidate.displaySku || '-' }}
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
                :model-value="candidate.activeVariantId"
                :options="variantOptions(candidate)"
                :label="t('order.precheck.triage.selectVariantLabel', '规格变体')"
                size="sm"
                :data-testid="`triage-variant-select-${item.id}-${candidate.productId}`"
                @update:model-value="(val) => setSelectedVariant(item, candidate, val)"
              />

              <div class="space-y-1 text-[11px] text-(--text-secondary)">
                <p>
                  <template v-if="candidate.activeClues?.purchase?.lastPurchasePrice != null">
                    {{
                      t('order.precheck.triage.lastPurchasePrice', '最近采购价 {price}', {
                        price: formatPrice(
                          candidate.activeClues.purchase.lastPurchasePrice,
                          candidate.activeClues.purchase.currency
                        ),
                      })
                    }}
                  </template>
                  <template v-else>
                    {{ t('order.precheck.triage.noPurchasePrice', '暂无历史采购价') }}
                  </template>
                  <template v-if="candidate.activeClues?.purchase?.minPurchasePrice != null">
                    ·
                    {{
                      t('order.precheck.triage.minPurchasePrice', '历史最低 {price}', {
                        price: formatPrice(
                          candidate.activeClues.purchase.minPurchasePrice,
                          candidate.activeClues.purchase.currency
                        ),
                      })
                    }}
                  </template>
                </p>
                <p>
                  {{
                    candidate.activeClues?.purchase?.supplierName ||
                    t('order.precheck.triage.unknownSupplier', '未知供应商')
                  }}
                  <span v-if="candidate.activeClues?.purchase?.supplierCode">
                    ({{ candidate.activeClues.purchase.supplierCode }})
                  </span>
                </p>
                <p>
                  {{
                    t(
                      'order.precheck.triage.stockClue',
                      '全局可用 {available} · 他店共享现货 {peer}',
                      {
                        available: candidate.activeClues?.inventory?.globalAvailable ?? 0,
                        peer: candidate.activeClues?.inventory?.peerStoreStock ?? 0,
                      }
                    )
                  }}
                </p>
                <p v-if="candidate.activeAvailableQty != null">
                  {{
                    t('order.precheck.triage.availableQtyLabel', '当前规格现货 {qty}', {
                      qty: candidate.activeAvailableQty,
                    })
                  }}
                </p>
                <p>
                  {{
                    t('order.precheck.triage.mergeClue', '{orders} 笔待采订单 · 共 {qty} 件待采', {
                      orders: candidate.activeClues?.merge?.orderCount ?? 0,
                      qty: candidate.activeClues?.merge?.totalUnmetQty ?? 0,
                    })
                  }}
                </p>
                <ul v-if="mergeSamples(candidate.activeClues).length > 0" class="space-y-0.5 pl-3">
                  <li
                    v-for="sample in mergeSamples(candidate.activeClues)"
                    :key="`${sample.orderId}-${sample.storeId}`"
                  >
                    {{ sample.orderNo
                    }}<span v-if="sample.storeName"> ({{ sample.storeName }})</span> ·
                    {{
                      t('order.precheck.quantityUnit', '数量 {qty}', { qty: sample.quantity || 0 })
                    }}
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

          <div v-if="canAct" class="flex flex-wrap gap-2">
            <AppButton
              type="button"
              :variant="item.confidenceTier === 'low' ? 'primary' : 'surface'"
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
          <p v-if="reviewedByDisplay(item.reviewedBy)">
            {{
              t('order.precheck.triage.reviewedByLabel', '处理人：{actor}', {
                actor: reviewedByDisplay(item.reviewedBy),
              })
            }}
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
            <span v-if="reviewedByDisplay(item.reviewedBy)">
              {{
                t('order.precheck.triage.reviewedByLabel', '处理人：{actor}', {
                  actor: reviewedByDisplay(item.reviewedBy),
                })
              }}
            </span>
            <span v-if="item.reviewedBy && item.reviewedAt"> · </span>
            <span v-if="item.reviewedAt">{{ formatReviewTime(item.reviewedAt) }}</span>
          </p>
          <p v-if="item.reviewNote">{{ item.reviewNote }}</p>
        </div>

        <AppInput
          v-if="canAct && (item.status === 'ready' || item.status === 'pending')"
          v-model="noteByResultId[item.id]"
          size="sm"
          :placeholder="t('order.precheck.triage.notePlaceholder', '备注（可选）')"
          :aria-label="t('order.precheck.triage.notePlaceholder', '备注（可选）')"
          :data-testid="`triage-note-${item.id}`"
        />
      </article>

      <!-- 队列模式分页 -->
      <div
        v-if="!props.orderId && queueTotal > queueLimit"
        class="flex items-center justify-between gap-2 pt-1 text-xs text-(--text-secondary)"
        data-testid="triage-queue-pagination"
      >
        <AppButton
          type="button"
          size="sm"
          variant="surface"
          :disabled="queuePage <= 1 || loading"
          data-testid="triage-queue-prev"
          @click="queuePage = Math.max(1, queuePage - 1)"
        >
          {{ t('order.precheck.triage.prevPage', '上一页') }}
        </AppButton>
        <span>{{ queuePage }} / {{ Math.max(1, Math.ceil(queueTotal / queueLimit)) }}</span>
        <AppButton
          type="button"
          size="sm"
          variant="surface"
          :disabled="queuePage * queueLimit >= queueTotal || loading"
          data-testid="triage-queue-next"
          @click="queuePage = queuePage + 1"
        >
          {{ t('order.precheck.triage.nextPage', '下一页') }}
        </AppButton>
      </div>
    </div>
  </section>
</template>

<script setup>
import {
  ref,
  reactive,
  computed,
  onMounted,
  onActivated,
  onDeactivated,
  onBeforeUnmount,
  watch,
} from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useToast } from '@/composables/useToast';
import { useRequestAdapters } from '@/composables/useRequestAdapters';
import { API } from '@/utils/constants';
import { extractErrorMessage } from '@/utils/api-helpers';
import { createIdempotencyKeyTracker } from '@/utils/idempotency';
import AppButton from '@/components/ui/AppButton.vue';
import AppInput from '@/components/ui/AppInput.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import Select from '@/components/ui/Select.vue';
import PreorderRulePrecheckSummary from './PreorderRulePrecheckSummary.vue';

const props = defineProps({
  orderId: { type: String, default: '' },
  orderUpdatedAt: { type: [Number, String], default: null },
  canManage: { type: Boolean, default: false },
});

const emit = defineEmits(['refresh-order']);

const { t, locale } = useI18n();
const { addToast } = useToast();
const { requestAuth } = useRequestAdapters();

const loading = ref(false);
const actionKey = ref('');
const error = ref('');
const precheckData = ref(null);
const hasLoadedOnce = ref(false);
const queueItems = ref([]);
const queueStatus = ref('');
const queuePage = ref(1);
const queueTotal = ref(0);
const queueLimit = 20;
const noteByResultId = reactive({});
const selectedVariantByCandidate = reactive({});
let loadSeq = 0;
let lastLocalLoadAt = 0;
let pollTimer = null;
let abortController = null;
let disposed = false;
let isDeactivated = false;
let pollFailCount = 0;
const writeKeyTracker = createIdempotencyKeyTracker();

const canAct = computed(() =>
  props.orderId
    ? Boolean(props.canManage || precheckData.value?.permissions?.canManageTriage)
    : true
);

const displayTriageItems = computed(() => {
  if (props.orderId) {
    return Array.isArray(precheckData.value?.visualTriage) ? precheckData.value.visualTriage : [];
  }
  return Array.isArray(queueItems.value) ? queueItems.value : [];
});

const showVisualTriage = computed(() => {
  if (!props.orderId) return true;
  return Boolean(
    precheckData.value &&
    precheckData.value.visualTriageVisible !== false &&
    (displayTriageItems.value.length > 0 || !props.orderId)
  );
});

const queueStatusOptions = computed(() => [
  { value: '', label: t('order.precheck.triage.queueAllStatus', '全部状态') },
  { value: 'pending', label: statusLabel('pending') },
  { value: 'ready', label: statusLabel('ready') },
  { value: 'linked', label: statusLabel('linked') },
  { value: 'sourcing_confirmed', label: statusLabel('sourcing_confirmed') },
]);

const variantMapKey = (item, candidate) => `${item.id}:${candidate.productId}`;

const syncSelectedVariants = (items) => {
  for (const item of items || []) {
    for (const candidate of item?.candidates || []) {
      const key = variantMapKey(item, candidate);
      if (!selectedVariantByCandidate[key]) {
        selectedVariantByCandidate[key] =
          candidate.variantId || candidate.variants?.[0]?.variantId || '';
      }
    }
  }
};

const getActiveCandidateVariant = (item, candidate) => {
  const variants = Array.isArray(candidate?.variants) ? candidate.variants : [];
  const selectedId =
    selectedVariantByCandidate[variantMapKey(item, candidate)] || candidate?.variantId;
  return variants.find((v) => v?.variantId === selectedId) || variants[0] || null;
};

const visibleCandidates = (item) => {
  const list = Array.isArray(item?.candidates) ? item.candidates : [];
  if (item?.confidenceTier === 'high') return list;
  return list.slice(0, 3);
};

const preparedItems = computed(() =>
  displayTriageItems.value.map((item) => ({
    ...item,
    preparedCandidates: visibleCandidates(item).map((candidate) => {
      const activeVariant = getActiveCandidateVariant(item, candidate);
      return {
        ...candidate,
        activeVariantId:
          selectedVariantByCandidate[variantMapKey(item, candidate)] ||
          candidate.variantId ||
          candidate.variants?.[0]?.variantId ||
          '',
        displaySku: activeVariant?.sku || candidate.sku || '',
        activeClues: activeVariant?.clues || candidate.clues || {},
        activeAvailableQty: activeVariant?.availableQuantity ?? candidate.availableQuantity ?? null,
      };
    }),
  }))
);

const parseJsonBody = async (res) => {
  return res && typeof res.json === 'function' ? await res.json().catch(() => null) : res;
};

const stopPolling = () => {
  if (pollTimer !== null) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
};

const getPollIntervalMs = () => Math.min(5000 * 2 ** Math.min(pollFailCount, 4), 60000);

const scheduleNextPoll = () => {
  stopPolling();
  if (isDeactivated || disposed) return;
  const hasPending = displayTriageItems.value.some((item) => item?.status === 'pending');
  if (!hasPending) return;
  pollTimer = setTimeout(() => {
    pollTimer = null;
    if (isDeactivated || disposed) return;
    // 用户主动加载/翻页在途时不发起抢占轮询，顺延一个周期再试
    if (loading.value) {
      scheduleNextPoll();
      return;
    }
    void load({ silent: true });
  }, getPollIntervalMs());
};

const syncPolling = () => {
  if (isDeactivated || disposed) {
    stopPolling();
    return;
  }
  scheduleNextPoll();
};

const load = async (options = {}) => {
  const silent = Boolean(options && typeof options === 'object' && options.silent === true);
  if (disposed || isDeactivated) return;
  const seq = ++loadSeq;
  if (abortController) abortController.abort();
  const controller = new AbortController();
  abortController = controller;
  if (!silent) loading.value = true;
  error.value = '';
  try {
    if (props.orderId) {
      const res = await requestAuth(API.MANAGE_ORDER_PRECHECK(props.orderId), {
        method: 'GET',
        signal: controller.signal,
      });
      const json = await parseJsonBody(res);
      if (seq !== loadSeq) return;
      if ((res && res.ok === false) || !json || json.success === false) {
        throw new Error(json?.error || json?.message || t('common.networkError', '网络错误'));
      }
      const data = json.data || null;
      precheckData.value = data;
      queueItems.value = [];
      if (Array.isArray(data?.visualTriage)) {
        syncSelectedVariants(data.visualTriage);
      }
    } else {
      const params = new URLSearchParams({
        page: String(queuePage.value),
        limit: String(queueLimit),
      });
      if (queueStatus.value) params.set('status', queueStatus.value);
      const res = await requestAuth(`${API.MANAGE_PREORDER_TRIAGE}?${params.toString()}`, {
        method: 'GET',
        signal: controller.signal,
      });
      const json = await parseJsonBody(res);
      if (seq !== loadSeq) return;
      if ((res && res.ok === false) || !json || json.success === false) {
        throw new Error(json?.error || json?.message || t('common.networkError', '网络错误'));
      }
      const payload = json.data || {};
      const items = Array.isArray(payload.items) ? payload.items : [];
      queueItems.value = items;
      queueTotal.value = Number(payload.total ?? items.length) || 0;
      precheckData.value = null;
      syncSelectedVariants(items);
    }
    hasLoadedOnce.value = true;
    pollFailCount = 0;
    syncPolling();
  } catch (err) {
    if (seq !== loadSeq || controller.signal.aborted) return;
    error.value = extractErrorMessage(err, t('common.networkError', '网络错误'));
    if (
      !isDeactivated &&
      !disposed &&
      displayTriageItems.value.some((item) => item?.status === 'pending')
    ) {
      // 连续静默轮询或手动刷新失败均维持指数退避（5s→10s→20s→40s→60s），成功后归零
      pollFailCount += 1;
      syncPolling();
    }
  } finally {
    // 最新一次加载（含静默轮询）结束必定释放 loading，防止非静默请求被抢占后永久卡死
    if (seq === loadSeq) loading.value = false;
  }
};

const handleQueueStatusChange = (val) => {
  const next = String(val || '');
  if (next === queueStatus.value) return;
  queueStatus.value = next;
  if (queuePage.value !== 1) queuePage.value = 1;
};

onMounted(() => {
  isDeactivated = false;
  void load();
});

// 直系 KeepAlive 首挂载时 isDeactivated 为 false 自动跳过；动态 v-if 子组件切离后首次切回必恢复
onActivated(() => {
  if (!isDeactivated) return;
  isDeactivated = false;
  if (hasLoadedOnce.value) {
    void load({ silent: true });
  } else {
    void load();
  }
});

onDeactivated(() => {
  isDeactivated = true;
  pollFailCount = 0;
  stopPolling();
  loadSeq += 1;
  if (abortController) {
    abortController.abort();
    abortController = null;
  }
  loading.value = false;
});

watch(
  () => props.orderId,
  (next, prev) => {
    if (next !== prev) {
      loadSeq += 1;
      pollFailCount = 0;
      stopPolling();
      if (abortController) {
        abortController.abort();
        abortController = null;
      }
      // 切换订单上下文时立即清空旧订单数据、错误、备注与变体选择，避免跨单串数据
      precheckData.value = null;
      queueItems.value = [];
      queueTotal.value = 0;
      error.value = '';
      hasLoadedOnce.value = false;
      Object.keys(noteByResultId).forEach((key) => delete noteByResultId[key]);
      Object.keys(selectedVariantByCandidate).forEach(
        (key) => delete selectedVariantByCandidate[key]
      );
      if (queuePage.value !== 1) queuePage.value = 1;
      void load();
    }
  }
);

watch(
  () => props.orderUpdatedAt,
  (next, prev) => {
    if (!props.orderId || next === prev) return;
    if (Date.now() - lastLocalLoadAt < 1500) return;
    void load({ silent: true });
  }
);

watch([queueStatus, queuePage], () => {
  if (!props.orderId) void load();
});

onBeforeUnmount(() => {
  disposed = true;
  isDeactivated = true;
  loadSeq += 1;
  stopPolling();
  if (abortController) {
    abortController.abort();
    abortController = null;
  }
});

const formatScore = (score) => (Number(score || 0) * 100).toFixed(1);

const formatPrice = (val, currency) => `${currency ? `${currency} ` : ''}${val}`;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const reviewedByDisplay = (value) => {
  const text = String(value || '').trim();
  if (!text || UUID_PATTERN.test(text)) return '';
  return text;
};

const formatReviewTime = (ts) => {
  const date = new Date(Number(ts));
  if (Number.isNaN(date.getTime())) return String(ts);
  const tag = String(locale?.value || 'zh-CN').startsWith('en') ? 'en-US' : 'zh-CN';
  return date.toLocaleString(tag, { hour12: false });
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
  if (code) {
    const key = `order.precheck.errorReason.${code}`;
    const text = t(key);
    if (text && text !== key) return text;
  }
  return t('order.precheck.errorReason.VISUAL_SEARCH_UNAVAILABLE');
};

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

const mergeSamples = (clues) => {
  const list = clues?.merge?.sampleOrders;
  return Array.isArray(list) ? list.slice(0, 3) : [];
};

const sameImageOrderNos = (item) => {
  const list = item?.clues?.sameImageOrders;
  if (!Array.isArray(list)) return [];
  return list
    .map((entry) => entry?.orderNo)
    .filter((no) => typeof no === 'string' && no.trim())
    .slice(0, 3);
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
        'Idempotency-Key': writeKeyTracker.resolve({ url, body: body || {} }),
      },
      body: JSON.stringify(body || {}),
    });
    const json = await parseJsonBody(res);
    if ((res && res.ok === false) || json?.success === false) {
      const status = Number(res?.status || 0);
      // 4xx 业务终态（如 409 状态已变更）下次视为新意图；5xx 保留键供原样重试
      if (status >= 400 && status < 500) writeKeyTracker.reset();
      throw new Error(json?.error || json?.message || t('common.operationFailed', '操作失败'));
    }
    // 写成功即结束本次逻辑操作，下次点击生成新幂等键
    writeKeyTracker.reset();
    addToast({ message: successMessage, type: 'success' });
    lastLocalLoadAt = Date.now();
    await load({ silent: true });
    if (props.orderId) emit('refresh-order');
  } catch (err) {
    const errStatus = Number(err?.status || err?.response?.status || 0);
    // 4xx 业务终态（含 requestAuth 抛出的 4xx AppError）下次视为新意图；5xx/网络异常保留键供重试
    if (errStatus >= 400 && errStatus < 500) writeKeyTracker.reset();
    addToast({
      message: extractErrorMessage(err, t('common.operationFailed', '操作失败')),
      type: 'error',
    });
  } finally {
    actionKey.value = '';
  }
};

const withNote = (item, extra) => {
  const note = String(noteByResultId[item.id] || '').trim();
  return note ? { ...extra, note } : { ...extra };
};

const confirmLink = (item, candidate) => {
  const variantId =
    selectedVariantByCandidate[variantMapKey(item, candidate)] ||
    candidate.variantId ||
    candidate.variants?.[0]?.variantId ||
    '';
  if (!candidate.productId || !variantId) {
    addToast({
      message: extractErrorMessage(
        new Error(t('common.operationFailed', '操作失败')),
        t('common.operationFailed', '操作失败')
      ),
      type: 'error',
    });
    return;
  }
  return runWriteAction(
    linkActionKey(item, candidate),
    API.MANAGE_PREORDER_TRIAGE_CONFIRM(item.id),
    withNote(item, { productId: candidate.productId, variantId }),
    t('order.precheck.triage.linkSuccess', '已确认关联历史款并重算需求')
  );
};

const confirmSourcing = (item) => {
  return runWriteAction(
    `${item.id}:sourcing`,
    API.MANAGE_PREORDER_TRIAGE_SOURCING(item.id),
    withNote(item, {}),
    t('order.precheck.triage.sourcingSuccess', '已确认转新供应商寻源')
  );
};

const rerunItem = (item) => {
  return runWriteAction(
    `${item.id}:rerun`,
    API.MANAGE_PREORDER_TRIAGE_RERUN(item.id),
    withNote(item, {}),
    t('order.precheck.triage.rerunSuccess', '已重新提交视觉检索')
  );
};
</script>
