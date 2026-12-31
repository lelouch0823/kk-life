<template>
  <section
    data-testid="procurement-advice-card"
    class="space-y-4 rounded-2xl border border-(--border-color) bg-(--bg-card) p-4 sm:p-5"
  >
    <div class="flex flex-wrap items-start justify-between gap-3">
      <div class="flex min-w-0 items-start gap-3">
        <div
          class="flex size-9 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary"
        >
          <AppIcon name="sparkles" class="size-5" />
        </div>
        <div class="min-w-0">
          <h3 class="text-sm font-semibold text-(--text-main) sm:text-base">
            {{ props.title || t('purchaseOrder.advice.title') }}
          </h3>
          <p class="mt-0.5 text-xs text-(--text-secondary)">
            {{ t('purchaseOrder.advice.subtitle') }}
          </p>
        </div>
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <AppButton
          type="button"
          size="sm"
          variant="surface"
          data-testid="procurement-advice-refresh"
          :loading="refreshing"
          :disabled="loading || refreshing || !hasValidCurrentItem"
          @click="load({ refresh: true })"
        >
          <template #icon-left>
            <AppIcon name="arrow-path" class="size-3.5" />
          </template>
          {{ t('purchaseOrder.advice.refresh') }}
        </AppButton>
        <AppButton
          type="button"
          size="sm"
          variant="ghost"
          data-testid="procurement-advice-toggle"
          :aria-expanded="String(!collapsed)"
          @click="collapsed = !collapsed"
        >
          {{ collapsed ? t('purchaseOrder.advice.expand') : t('purchaseOrder.advice.collapse') }}
          <template #icon-right>
            <AppIcon :name="collapsed ? 'chevron-down' : 'chevron-up'" class="size-3.5" />
          </template>
        </AppButton>
      </div>
    </div>

    <div
      v-if="props.items.length > 1 && !collapsed"
      data-testid="procurement-advice-item-selector"
      class="max-w-md"
    >
      <Select
        v-model="selectedItemModel"
        :options="itemOptions"
        :label="t('purchaseOrder.advice.selectorLabel')"
        size="sm"
      />
    </div>

    <div v-if="!collapsed" data-testid="procurement-advice-body" class="space-y-4">
      <div
        v-if="loading && !adviceData"
        data-testid="procurement-advice-loading"
        class="flex items-center gap-2 rounded-xl bg-(--bg-muted) px-4 py-5 text-xs text-(--text-secondary)"
      >
        <AppIcon name="spinner" class="size-4 animate-spin text-primary" />
        <span>{{ t('purchaseOrder.advice.loading') }}</span>
      </div>

      <div
        v-else-if="error && !adviceData"
        data-testid="procurement-advice-error"
        class="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-(--border-color) bg-(--bg-muted) px-4 py-3"
      >
        <p class="text-xs text-(--text-secondary)">{{ error }}</p>
        <AppButton
          type="button"
          size="sm"
          variant="surface"
          data-testid="procurement-advice-retry"
          @click="load()"
        >
          {{ t('purchaseOrder.advice.retry') }}
        </AppButton>
      </div>

      <div
        v-else-if="!loading && !error && !adviceData && !currentItem"
        data-testid="procurement-advice-empty"
        class="rounded-xl bg-(--bg-muted) px-4 py-4 text-center text-xs text-(--text-muted)"
      >
        {{ t('purchaseOrder.advice.empty') }}
      </div>

      <template v-if="adviceData">
        <div
          v-if="error"
          data-testid="procurement-advice-inline-error"
          class="rounded-lg bg-(--bg-muted) px-3 py-2 text-xs text-(--text-secondary)"
        >
          {{ error }}
        </div>

        <!-- 区块 A：内部确定性基线 -->
        <div v-if="baseline" data-testid="procurement-advice-baseline" class="space-y-3">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex items-center gap-2">
              <AppIcon name="calculator" class="size-4 text-(--text-secondary)" />
              <h4 class="text-xs font-semibold text-(--text-main)">
                {{ t('purchaseOrder.advice.baselineTitle') }}
              </h4>
            </div>
            <span
              class="rounded-full bg-(--bg-muted) px-2.5 py-0.5 text-[11px] font-medium text-(--text-secondary)"
            >
              {{ t('purchaseOrder.advice.baselineBadge') }}
            </span>
          </div>

          <div class="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div class="rounded-xl bg-(--bg-muted) p-3">
              <p class="text-xs text-(--text-secondary)">
                {{ t('purchaseOrder.advice.suggestedBaseline') }}
              </p>
              <p
                data-testid="procurement-advice-baseline-qty"
                class="mt-1 font-mono font-semibold tabular-nums text-(--text-main)"
                :class="isBaselineInfeasible ? 'text-xs leading-5' : 'text-lg'"
              >
                <template v-if="isBaselineInfeasible">
                  {{ t('purchaseOrder.advice.infeasibleBaseline') }}
                </template>
                <template v-else>
                  {{ baseline.baselineQty }}
                  <span class="text-xs font-normal text-(--text-secondary)">
                    {{ t('purchaseOrder.advice.unit') }}
                  </span>
                </template>
              </p>
              <p
                v-if="!isBaselineInfeasible && baseline.rawBaselineQty !== baseline.baselineQty"
                class="mt-1 text-[11px] leading-4 text-(--text-muted)"
              >
                {{ t('purchaseOrder.advice.rawAlignedNote', { raw: baseline.rawBaselineQty }) }}
              </p>
            </div>

            <div class="rounded-xl bg-(--bg-muted) p-3">
              <p class="text-xs text-(--text-secondary)">
                {{ t('purchaseOrder.advice.safetyStock') }}
              </p>
              <p
                data-testid="procurement-advice-safety-stock"
                class="mt-1 font-mono text-lg font-semibold tabular-nums text-(--text-main)"
              >
                {{ baseline.safetyStock }}
                <span class="text-xs font-normal text-(--text-secondary)">
                  {{ t('purchaseOrder.advice.unit') }}
                </span>
              </p>
            </div>

            <div class="rounded-xl bg-(--bg-muted) p-3">
              <p class="text-xs text-(--text-secondary)">
                {{ t('purchaseOrder.advice.currentCoverage') }}
              </p>
              <p
                data-testid="procurement-advice-coverage"
                class="mt-1 font-mono text-lg font-semibold tabular-nums text-(--text-main)"
              >
                {{ coverageText }}
              </p>
            </div>

            <div class="rounded-xl bg-(--bg-muted) p-3">
              <p class="text-xs text-(--text-secondary)">
                {{ t('purchaseOrder.advice.netShortage') }}
              </p>
              <p
                data-testid="procurement-advice-shortage"
                class="mt-1 font-mono text-lg font-semibold tabular-nums text-(--text-main)"
              >
                {{ baseline.shortage }}
                <span class="text-xs font-normal text-(--text-secondary)">
                  {{ t('purchaseOrder.advice.unit') }}
                </span>
              </p>
              <p class="mt-1 text-[11px] text-(--text-muted)">
                {{ t('purchaseOrder.advice.inTransitShort', { count: baseline.inTransitQty }) }}
              </p>
            </div>
          </div>

          <div>
            <AppButton
              type="button"
              variant="link"
              size="sm"
              data-testid="procurement-advice-breakdown-toggle"
              :aria-expanded="String(showBreakdown)"
              @click="showBreakdown = !showBreakdown"
            >
              {{
                showBreakdown
                  ? t('purchaseOrder.advice.hideBreakdown')
                  : t('purchaseOrder.advice.showBreakdown')
              }}
            </AppButton>

            <div
              v-if="showBreakdown"
              data-testid="procurement-advice-breakdown"
              class="mt-2 space-y-2 rounded-xl border border-(--border-color) bg-(--bg-card) p-3 text-xs text-(--text-secondary)"
            >
              <p class="font-medium text-(--text-main)">
                {{ t('purchaseOrder.advice.stockSection') }}
              </p>
              <p>
                {{
                  t('purchaseOrder.advice.availableLabel', {
                    available: baseline.available,
                    onHand: baseline.onHand,
                    reserved: baseline.reserved,
                  })
                }}
              </p>
              <p>
                {{ t('purchaseOrder.advice.inTransitLabel') }}:
                <span class="font-mono tabular-nums">{{ baseline.inTransitQty }}</span>
                · {{ t('purchaseOrder.advice.demandLabel') }}:
                <span class="font-mono tabular-nums">{{ baseline.totalDemand }}</span>
              </p>

              <p class="pt-1 font-medium text-(--text-main)">
                {{ t('purchaseOrder.advice.salesSection') }}
              </p>
              <p>
                {{ t('purchaseOrder.advice.sold30Global') }}:
                <span class="font-mono tabular-nums">{{ baseline.sales?.sold30dGlobal }}</span>
                · {{ t('purchaseOrder.advice.sold60Global') }}:
                <span class="font-mono tabular-nums">{{ baseline.sales?.sold60dGlobal }}</span>
              </p>
              <p v-if="hasStoreSales">
                {{ t('purchaseOrder.advice.sold30Store') }}:
                <span class="font-mono tabular-nums">{{ baseline.sales?.sold30dStore }}</span>
                · {{ t('purchaseOrder.advice.sold60Store') }}:
                <span class="font-mono tabular-nums">{{ baseline.sales?.sold60dStore }}</span>
              </p>
              <p>
                {{ t('purchaseOrder.advice.blendedDaily') }}:
                <span class="font-mono tabular-nums">{{ blendedDailyText }}</span>
              </p>

              <template v-if="baseline.seasonality">
                <p class="pt-1 font-medium text-(--text-main)">
                  {{ t('purchaseOrder.advice.seasonSection') }}
                </p>
                <p>
                  {{
                    t('purchaseOrder.advice.seasonSummary', {
                      label: seasonCategoryLabel,
                      factor: baseline.seasonality.factor,
                      days: baseline.targetCoverageDays,
                      base: baseline.baseTargetCoverageDays,
                    })
                  }}
                </p>
              </template>

              <template v-if="baseline.breakdown?.constraints">
                <p class="pt-1 font-medium text-(--text-main)">
                  {{ t('purchaseOrder.advice.constraintsSection') }}
                </p>
                <p>
                  {{
                    t('purchaseOrder.advice.constraintsSummary', {
                      moq: baseline.breakdown.constraints.moq,
                      step: baseline.breakdown.constraints.orderStep,
                      pack: baseline.breakdown.constraints.packSize,
                    })
                  }}
                </p>
              </template>

              <template v-if="localFormulaNotes.length > 0">
                <p class="pt-1 font-medium text-(--text-main)">
                  {{ t('purchaseOrder.advice.formulaNotesTitle') }}
                </p>
                <ul class="list-disc space-y-1 pl-4" data-testid="procurement-advice-formula-notes">
                  <li v-for="(note, noteIdx) in localFormulaNotes" :key="noteIdx">{{ note }}</li>
                </ul>
              </template>
            </div>
          </div>
        </div>

        <!-- 区块 B：海外跨语种一手情报 -->
        <div
          v-if="intel"
          data-testid="procurement-advice-intel"
          class="space-y-3 border-t border-(--border-color) pt-4"
        >
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex items-center gap-2">
              <AppIcon name="globe" class="size-4 text-(--text-secondary)" />
              <h4 class="text-xs font-semibold text-(--text-main)">
                {{ t('purchaseOrder.advice.intelTitle') }}
              </h4>
            </div>
            <span
              v-if="intel.cacheHit"
              data-testid="procurement-advice-cache-badge"
              class="rounded-full bg-(--bg-muted) px-2.5 py-0.5 text-[11px] font-medium text-(--text-secondary)"
            >
              {{ t('purchaseOrder.advice.cacheBadge') }}
            </span>
          </div>

          <div
            data-testid="procurement-advice-intel-status"
            :data-status="intel.intelStatus"
            class="space-y-1 rounded-xl border p-3 text-xs leading-5"
            :class="intelBannerClass"
          >
            <p class="font-medium">{{ intelStatusTitle }}</p>
            <p v-if="intel.reasonCode" class="text-(--text-secondary)">
              {{ resolveReasonLabel(intel.reasonCode) }}
            </p>
            <p
              v-if="Number(intel.provenanceDroppedCount || 0) > 0"
              data-testid="procurement-advice-dropped-notice"
              class="text-warning"
            >
              {{
                t('purchaseOrder.advice.droppedNotice', {
                  count: intel.provenanceDroppedCount,
                })
              }}
            </p>
          </div>

          <div v-if="intelItems.length > 0" class="space-y-2.5">
            <div
              v-for="(item, itemIdx) in intelItems"
              :key="`${item.sourceUrl}-${itemIdx}`"
              data-testid="procurement-advice-intel-item"
              class="space-y-2 rounded-xl border border-(--border-color) bg-(--bg-card) p-3.5"
            >
              <div class="flex flex-wrap items-center gap-2 text-[11px]">
                <span class="rounded-full bg-primary/10 px-2 py-0.5 font-medium text-primary">
                  {{ resolveSignalLabel(item.signalType) }}
                </span>
                <span
                  class="rounded bg-(--bg-muted) px-1.5 py-0.5 font-mono font-semibold text-(--text-secondary)"
                >
                  {{ String(item.language || 'en').toUpperCase() }}
                </span>
                <span v-if="item.sourceName" class="text-(--text-muted)">
                  {{ item.sourceName }}
                </span>
              </div>

              <p class="text-xs font-semibold text-(--text-main)">{{ item.title }}</p>
              <p class="text-xs leading-5 text-(--text-secondary)">{{ item.summary }}</p>

              <div v-if="item.priceText || item.discountText" class="flex flex-wrap gap-2">
                <span
                  v-if="item.priceText"
                  class="rounded-md bg-(--bg-muted) px-2 py-0.5 font-mono text-xs text-(--text-main)"
                >
                  {{ item.priceText }}
                </span>
                <span
                  v-if="item.discountText"
                  class="rounded-md bg-(--color-success-bg) px-2 py-0.5 text-xs font-medium text-success"
                >
                  {{ item.discountText }}
                </span>
              </div>

              <blockquote
                v-if="item.originalQuote"
                class="border-l-2 border-primary/40 pl-3 text-xs italic leading-5 text-(--text-secondary)"
              >
                {{ item.originalQuote }}
              </blockquote>

              <div>
                <a
                  v-if="safeSourceUrl(item.sourceUrl)"
                  :href="safeSourceUrl(item.sourceUrl)"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="inline-flex items-center gap-1 text-sm font-medium text-primary hover:underline"
                  data-testid="procurement-advice-source-link"
                  @click.prevent="handleOpenSource(item.sourceUrl)"
                >
                  <span>{{
                    t('purchaseOrder.advice.viewSource', { source: item.sourceName || '' })
                  }}</span>
                  <AppIcon name="arrow-top-right-on-square" class="size-3.5" aria-hidden="true" />
                </a>
                <span v-else class="text-xs text-(--text-muted)">
                  {{ item.sourceName || item.title }}
                </span>
              </div>
            </div>
          </div>

          <p data-testid="procurement-advice-source-stats" class="text-[11px] text-(--text-muted)">
            {{
              t('purchaseOrder.advice.sourceStats', {
                count: verifiedSourceCount,
                dropped: intel.provenanceDroppedCount || 0,
              })
            }}
          </p>
        </div>
      </template>
    </div>
  </section>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import Select from '@/components/ui/Select.vue';
import { useI18n } from '@/composables/useI18n';
import { useRequestAdapters } from '@/composables/useRequestAdapters';
import { API } from '@/utils/constants';
import { openInNewTab } from '@/utils/browser';
import { extractErrorMessage } from '@/utils/api-helpers';
import { isAbortError } from '@/utils/app-error';

const props = defineProps({
  items: { type: Array, default: () => [] },
  defaultCollapsed: { type: Boolean, default: false },
  title: { type: String, default: '' },
});

const { t } = useI18n();
const { requestAuth } = useRequestAdapters();

const selectedIndex = ref(0);
const collapsed = ref(props.defaultCollapsed);
const loading = ref(false);
const refreshing = ref(false);
const error = ref('');
const adviceData = ref(null);
const showBreakdown = ref(false);

let reqSeq = 0;
let abortController = null;
let unmounted = false;

const getItemKey = (item) =>
  item && (item.productId || item.variantId)
    ? `${item.productId || ''}:${item.variantId || ''}`
    : '';

const currentItem = computed(() => props.items[selectedIndex.value] || null);
const currentItemKey = computed(() => getItemKey(currentItem.value));
const hasValidCurrentItem = computed(() => {
  const item = currentItem.value;
  return Boolean(item && (item.productId || item.variantId));
});

const selectedItemModel = computed({
  get: () => String(selectedIndex.value),
  set: (val) => {
    selectedIndex.value = Number(val) || 0;
  },
});

const itemOptions = computed(() =>
  props.items.map((it, idx) => {
    const name = it?.name || '';
    const sku = it?.sku || '';
    const label = name
      ? sku
        ? `${name} · ${sku}`
        : name
      : sku || t('purchaseOrder.advice.selectorLabel');
    return { value: String(idx), label };
  })
);

const baseline = computed(() => adviceData.value?.baseline || null);
const intel = computed(() => adviceData.value?.intel || null);

// 约束无解：baselineQty 为 null 或 constraints.feasible === false 时不展示误导性的 0 件
const isBaselineInfeasible = computed(() => {
  const b = baseline.value;
  if (!b) return false;
  return b.baselineQty == null || b.breakdown?.constraints?.feasible === false;
});

const coverageText = computed(() => {
  const days = baseline.value?.currentCoverageDays;
  if (days !== null && days !== undefined) {
    return t('purchaseOrder.advice.coverageDays', { days });
  }
  return t('purchaseOrder.advice.noVelocity');
});

const hasStoreSales = computed(() => {
  const sales = baseline.value?.sales;
  if (!sales) return false;
  return (
    (sales.sold30dStore !== null && sales.sold30dStore !== undefined) ||
    (sales.sold60dStore !== null && sales.sold60dStore !== undefined)
  );
});

const blendedDailyText = computed(() => {
  const raw = Number(baseline.value?.sales?.blendedDailySales);
  return Number.isFinite(raw) ? raw.toFixed(2) : '0.00';
});

const seasonCategoryLabel = computed(() => {
  const group = baseline.value?.seasonality?.categoryGroup || 'all_season';
  const text = t(`purchaseOrder.advice.seasonCategories.${group}`);
  const prefix = 'purchaseOrder.advice.seasonCategories.';
  return text && text !== `${prefix}${group}`
    ? text
    : t('purchaseOrder.advice.seasonCategories.all_season');
});

const localFormulaNotes = computed(() => {
  const b = baseline.value;
  if (!b) return [];
  const components = b.breakdown?.components || {};
  const constraints = b.breakdown?.constraints || {};
  const available = b.available ?? 0;
  const inTransit = b.inTransitQty ?? 0;
  return [
    t('purchaseOrder.advice.notes.velocity', {
      s30: b.sales?.sold30dGlobal ?? 0,
      s60: b.sales?.sold60dGlobal ?? 0,
      blended: blendedDailyText.value,
    }),
    t('purchaseOrder.advice.notes.seasonality', {
      category: seasonCategoryLabel.value,
      factor: b.seasonality?.factor ?? 1,
      base: b.baseTargetCoverageDays ?? 0,
      days: b.targetCoverageDays ?? 0,
    }),
    t('purchaseOrder.advice.notes.safetyStock', {
      lead: b.safetyBufferDays ?? b.leadTimeDays ?? 0,
      factor: b.seasonality?.factor ?? 1,
      safety: b.safetyStock ?? 0,
    }),
    t('purchaseOrder.advice.notes.effectiveSupply', {
      available,
      inTransit,
      supply: b.effectiveSupply ?? available + inTransit,
      need: components.velocityReplenishmentNeed ?? 0,
    }),
    b.baselineQty == null || constraints.feasible === false
      ? t('purchaseOrder.advice.notes.constraintsInfeasible', {
          moq: constraints.moq ?? 1,
          step: constraints.orderStep ?? 1,
          pack: constraints.packSize ?? 1,
        })
      : t('purchaseOrder.advice.notes.constraints', {
          moq: constraints.moq ?? 1,
          step: constraints.orderStep ?? 1,
          pack: constraints.packSize ?? 1,
          raw: b.rawBaselineQty ?? 0,
          qty: b.baselineQty ?? 0,
        }),
  ];
});

const intelItems = computed(() => (Array.isArray(intel.value?.items) ? intel.value.items : []));

const verifiedSourceCount = computed(() => {
  const data = intel.value;
  if (!data) return 0;
  if (Array.isArray(data.sourceUrls) && data.sourceUrls.length > 0) {
    return data.sourceUrls.length;
  }
  return Number(data.sourcesSucceeded || 0);
});

const intelBannerClass = computed(() => {
  const status = intel.value?.intelStatus;
  if (status === 'ok') {
    return 'border-success/20 bg-(--color-success-bg) text-success';
  }
  if (status === 'degraded') {
    return 'border-warning/20 bg-(--color-warning-bg) text-warning';
  }
  return 'border-(--border-color) bg-(--bg-muted) text-(--text-secondary)';
});

const intelStatusTitle = computed(() => {
  const status = intel.value?.intelStatus;
  if (status === 'ok') return t('purchaseOrder.advice.statusOk');
  if (status === 'degraded') return t('purchaseOrder.advice.statusDegraded');
  return t('purchaseOrder.advice.statusUnavailable');
});

const resolveReasonLabel = (code) => {
  if (!code) return '';
  const key = `purchaseOrder.advice.reasons.${code}`;
  const text = t(key);
  return text && text !== key ? text : t('purchaseOrder.advice.genericReason');
};

const resolveSignalLabel = (signalType) => {
  const key = `purchaseOrder.advice.signals.${signalType || 'other'}`;
  const text = t(key);
  return text && text !== key ? text : t('purchaseOrder.advice.signals.other');
};

const safeSourceUrl = (rawUrl) => {
  try {
    const parsed = new URL(String(rawUrl || '').trim());
    return parsed.protocol === 'https:' ? parsed.toString() : '';
  } catch {
    return '';
  }
};

const handleOpenSource = (url) => {
  const safeUrl = safeSourceUrl(url);
  if (!safeUrl) return;
  openInNewTab(safeUrl);
};

const load = async ({ refresh = false } = {}) => {
  if (unmounted || (collapsed.value && !refresh)) return;
  reqSeq += 1;
  const seq = reqSeq;

  if (abortController) {
    abortController.abort();
    abortController = null;
  }

  const item = currentItem.value;
  if (!item || (!item.productId && !item.variantId)) {
    adviceData.value = null;
    error.value = '';
    loading.value = false;
    refreshing.value = false;
    return;
  }

  const controller = new AbortController();
  abortController = controller;

  if (!refresh) {
    adviceData.value = null;
  }
  error.value = '';
  loading.value = !refresh;
  refreshing.value = refresh;

  const params = new URLSearchParams();
  if (item.productId) params.set('productId', String(item.productId));
  if (item.variantId) params.set('variantId', String(item.variantId));
  if (refresh) params.set('refresh', '1');

  const url = `${API.MANAGE_PROCUREMENT_ADVICE}?${params.toString()}`;

  try {
    const res = await requestAuth(url, {
      method: 'GET',
      signal: controller.signal,
    });
    const json = res && typeof res.json === 'function' ? await res.json().catch(() => null) : res;

    if (res?.ok !== false && json?.success !== false && json?.data) {
      if (seq === reqSeq) {
        adviceData.value = json.data;
        error.value = '';
      }
    } else if (seq === reqSeq) {
      error.value = json?.error || json?.message || t('purchaseOrder.advice.loadFailed');
    }
  } catch (err) {
    if (isAbortError(err) || controller.signal.aborted) {
      return;
    }
    if (seq === reqSeq) {
      error.value = extractErrorMessage(err, t('purchaseOrder.advice.loadFailed'));
    }
  } finally {
    if (seq === reqSeq) {
      loading.value = false;
      refreshing.value = false;
    }
  }
};

watch(
  () => props.items,
  (nextItems, prevItems) => {
    const nextList = Array.isArray(nextItems) ? nextItems : [];
    const prevList = Array.isArray(prevItems) ? prevItems : [];
    if (nextItems === prevItems) {
      if (selectedIndex.value >= nextList.length && selectedIndex.value !== 0) {
        selectedIndex.value = 0;
      }
      return;
    }
    const prevKey = getItemKey(prevList[selectedIndex.value]);
    if (prevKey) {
      const matchedIndex = nextList.findIndex((it) => getItemKey(it) === prevKey);
      if (matchedIndex >= 0) {
        if (selectedIndex.value !== matchedIndex) {
          selectedIndex.value = matchedIndex;
        }
        return;
      }
    }
    if (selectedIndex.value !== 0) {
      selectedIndex.value = 0;
    }
  }
);

watch(currentItemKey, (nextKey, prevKey) => {
  if (nextKey === prevKey) return;
  reqSeq += 1;
  if (abortController) {
    abortController.abort();
    abortController = null;
  }
  // 清空旧商品建议并释放 loading，重新展开时若 adviceData 为空会触发重新加载
  adviceData.value = null;
  error.value = '';
  loading.value = false;
  refreshing.value = false;
  if (!collapsed.value && !unmounted) {
    load({ refresh: false });
  }
});

watch(collapsed, (isCollapsed) => {
  if (!isCollapsed && !adviceData.value && !loading.value && !refreshing.value && !unmounted) {
    load({ refresh: false });
  }
});

onMounted(() => {
  if (!collapsed.value) {
    load({ refresh: false });
  }
});

onBeforeUnmount(() => {
  unmounted = true;
  reqSeq += 1;
  if (abortController) {
    abortController.abort();
    abortController = null;
  }
});
</script>
