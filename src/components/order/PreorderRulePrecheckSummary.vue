<template>
  <section
    v-if="visible"
    data-testid="preorder-rule-precheck"
    class="rounded-2xl border border-(--border-color) bg-(--bg-card) space-y-3"
    :class="compact ? 'p-3.5' : 'p-4 sm:p-5'"
  >
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="flex min-w-0 flex-wrap items-center gap-2">
        <AppIcon
          name="shield-check"
          class="size-4 shrink-0 text-(--text-secondary)"
          aria-hidden="true"
        />
        <h3 class="text-xs font-semibold text-(--text-main) sm:text-sm">
          {{ title || t('order.precheck.title', '智能预审提示') }}
        </h3>
        <span
          data-testid="precheck-severity-badge"
          class="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium"
          :class="severityMeta.badgeClass"
        >
          <AppIcon :name="severityMeta.icon" class="size-3" aria-hidden="true" />
          {{ severityMeta.label }}
        </span>
      </div>
      <AppIcon
        v-if="loading"
        name="spinner"
        class="size-4 shrink-0 animate-spin text-(--text-secondary)"
        aria-hidden="true"
      />
    </div>

    <p class="sr-only" aria-live="polite" data-testid="precheck-live-summary">
      {{
        t('order.precheck.liveSummary', '{severity}：MOQ 提醒 {moq} 项，交期预警 {deadline} 项', {
          severity: severityMeta.label,
          moq: summary?.moqWarningCount || 0,
          deadline: summary?.deadlineWarningCount || 0,
        })
      }}
    </p>

    <div v-if="summary" class="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-(--text-secondary)">
      <span>{{
        t('order.precheck.stats.transfer', '可调拨 {count} 行', {
          count: summary.transferableLineCount || 0,
        })
      }}</span>
      <span>{{
        t('order.precheck.stats.moq', 'MOQ 提醒 {count}', { count: summary.moqWarningCount || 0 })
      }}</span>
      <span>{{
        t('order.precheck.stats.deadline', '交期预警 {count}', {
          count: summary.deadlineWarningCount || 0,
        })
      }}</span>
    </div>

    <div
      v-if="summary?.truncated === true"
      data-testid="precheck-truncated-notice"
      class="rounded-lg bg-(--color-warning-bg) px-2.5 py-1.5 text-xs text-(--color-warning-text)"
    >
      {{
        t('order.precheck.summaryTruncated', '输入共 {total} 行，仅预检前 {shown} 行', {
          total: summary.totalInputLines ?? summary.totalLines,
          shown: summary.totalLines,
        })
      }}
    </div>

    <ul class="space-y-2.5" :class="compact ? 'text-xs' : 'text-xs sm:text-sm'">
      <li
        v-for="line in lines"
        :key="line.lineKey"
        :data-testid="`precheck-line-${line.lineKey}`"
        class="space-y-2 rounded-xl border border-(--border-color) p-3"
        :class="compact ? 'bg-transparent' : 'bg-(--bg-muted)/40'"
      >
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="min-w-0">
            <p
              class="truncate font-medium text-(--text-main)"
              :data-testid="`precheck-line-name-${line.lineKey}`"
            >
              {{ line.name || line.sku || t('order.precheck.unnamedLine', '未命名商品') }}
            </p>
            <p
              v-if="line.sku && line.sku !== (line.name || '')"
              class="text-[11px] text-(--text-secondary)"
            >
              {{ line.sku }}
            </p>
          </div>
          <span class="shrink-0 text-xs text-(--text-secondary)">
            {{ t('order.precheck.quantityUnit', '数量 {qty}', { qty: line.quantity }) }}
          </span>
        </div>

        <!-- ① 跨店可调拨现货 -->
        <div
          v-if="showTransfer(line)"
          class="flex items-start gap-2 rounded-lg px-2.5 py-1.5 text-xs"
          :class="
            line.transfer.status === 'available'
              ? 'bg-(--color-success-bg)/60 text-(--color-success-text)'
              : 'text-(--text-secondary)'
          "
        >
          <AppIcon
            :name="line.transfer.status === 'available' ? 'check-circle' : 'information-circle'"
            class="mt-0.5 size-3.5 shrink-0"
            aria-hidden="true"
          />
          <div class="min-w-0 flex-1 space-y-1">
            <template v-if="line.transfer.status === 'available'">
              <p class="font-medium">
                {{ t('order.precheck.transfer.availableTitle', '他店共享现货可调拨') }}
              </p>
              <div class="flex flex-wrap gap-1.5">
                <span
                  v-for="store in line.transfer.stores || []"
                  :key="store.storeId"
                  class="inline-flex items-center gap-1 rounded border border-(--border-color) bg-(--bg-card) px-1.5 py-0.5 text-[11px] text-(--text-main)"
                >
                  <span>{{ store.storeName || store.storeCode }}</span>
                  <span class="text-(--text-secondary)">
                    {{
                      canShowExactStock(line.transfer) && store.onHand != null
                        ? t('order.precheck.transfer.stockQty', '{count} 件', {
                            count: store.onHand,
                          })
                        : t('order.precheck.transfer.inStock', '有现货')
                    }}
                  </span>
                </span>
              </div>
              <p class="text-[11px] opacity-90">
                {{
                  canShowExactStock(line.transfer) && line.transfer.totalAvailableQty != null
                    ? t('order.precheck.transfer.totalExact', '他店可调拨合计 {count} 件', {
                        count: line.transfer.totalAvailableQty,
                      })
                    : t(
                        'order.precheck.transfer.totalAvailableOnly',
                        '{count} 家他店有现货可调拨',
                        {
                          count: line.transfer.peerStoreCount || 0,
                        }
                      )
                }}
              </p>
            </template>
            <p v-else>{{ t('order.precheck.transfer.none', '暂无他店共享现货') }}</p>
          </div>
        </div>

        <!-- ② MOQ / 步长 / 箱规 -->
        <div
          v-if="line.quantityRule"
          class="rounded-lg px-2.5 py-1.5 text-xs"
          :class="quantityRowClass(line.quantityRule)"
        >
          <div class="flex items-start gap-2">
            <AppIcon
              :name="quantityIcon(line.quantityRule)"
              class="mt-0.5 size-3.5 shrink-0"
              aria-hidden="true"
            />
            <div class="min-w-0 flex-1 space-y-1.5">
              <p>
                {{ quantityRuleLabel(line.quantityRule) }}
                <template v-if="line.quantityRule.status === 'warning'">
                  <span class="mx-1">·</span>
                  {{
                    t(
                      'order.precheck.quantity.constraintDetail',
                      'MOQ {moq} · 步长 {step} · 箱规 {pack}',
                      {
                        moq: line.quantityRule.moq ?? '-',
                        step: line.quantityRule.orderStep ?? '-',
                        pack: line.quantityRule.packSize ?? '-',
                      }
                    )
                  }}
                </template>
              </p>
              <p
                v-if="
                  line.quantityRule.status === 'warning' &&
                  line.quantityRule.suggestedQuantity == null
                "
                data-testid="precheck-moq-infeasible"
                class="font-medium"
              >
                {{
                  t(
                    'order.precheck.quantity.noFeasibleSolution',
                    '约束组合无整数解，请调整 MOQ/步长/箱规'
                  )
                }}
              </p>
              <div
                v-if="
                  line.quantityRule.status === 'warning' &&
                  line.quantityRule.suggestedQuantity != null
                "
                class="flex flex-wrap items-center gap-2"
              >
                <span class="font-semibold">
                  {{
                    t('order.precheck.quantity.suggested', '建议数量 {qty}', {
                      qty: line.quantityRule.suggestedQuantity,
                    })
                  }}
                </span>
                <AppButton
                  v-if="showAdopt(line)"
                  type="button"
                  size="xs"
                  variant="surface"
                  :data-testid="`${adoptKeyPrefix}-${line.lineKey}`"
                  @click="handleAdopt(line)"
                >
                  {{ t('order.precheck.quantity.adoptSuggested', '采纳建议数量') }}
                </AppButton>
              </div>
            </div>
          </div>
        </div>

        <!-- ③ 交期红线 -->
        <div
          v-if="line.deadline"
          class="flex items-start gap-2 rounded-lg px-2.5 py-1.5 text-xs"
          :class="deadlineRowClass(line.deadline)"
        >
          <AppIcon
            :name="line.deadline.status === 'ok' ? 'check-circle' : 'exclamation-triangle'"
            class="mt-0.5 size-3.5 shrink-0"
            aria-hidden="true"
          />
          <div class="min-w-0 flex-1 space-y-0.5">
            <p v-if="line.deadline.remainingDays != null" class="font-medium">
              {{
                t('order.precheck.deadline.summary', '剩余 {remaining} 天 · 前置期 {lead} 天', {
                  remaining: line.deadline.remainingDays,
                  lead: line.deadline.leadTimeDays,
                })
              }}
            </p>
            <p :data-testid="`precheck-deadline-reason-${line.lineKey}`">
              {{ deadlineReasonLabel(line.deadline) }}
            </p>
          </div>
        </div>
      </li>
    </ul>
  </section>
</template>

<script setup>
import { computed } from 'vue';
import { useI18n } from '@/composables/useI18n';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';

const props = defineProps({
  result: { type: Object, default: null },
  loading: { type: Boolean, default: false },
  compact: { type: Boolean, default: false },
  adoptable: { type: Boolean, default: false },
  title: { type: String, default: '' },
  adoptKeyPrefix: { type: String, default: 'precheck-adopt' },
});

const emit = defineEmits(['adopt']);
const { t } = useI18n();

const lines = computed(() => (Array.isArray(props.result?.lines) ? props.result.lines : []));
const summary = computed(() => props.result?.summary || null);
const visible = computed(() => lines.value.length > 0 || props.loading);

const maxSeverity = computed(() => {
  if (props.result?.summary?.maxSeverity) return props.result.summary.maxSeverity;
  if (props.loading && !props.result?.summary) return 'loading';
  return 'ok';
});

const severityMeta = computed(() => {
  if (maxSeverity.value === 'loading') {
    return {
      badgeClass: 'border-(--border-color) bg-(--bg-muted) text-(--text-secondary)',
      icon: 'clock',
      label: t('common.loading', '加载中...'),
    };
  }
  if (maxSeverity.value === 'redline') {
    return {
      badgeClass: 'border-(--border-danger) bg-(--color-danger-bg) text-(--color-danger-text)',
      icon: 'exclamation-triangle',
      label: t('order.precheck.severity.redline', '存在交期红线'),
    };
  }
  if (maxSeverity.value === 'warning') {
    return {
      badgeClass: 'border-(--border-warning) bg-(--color-warning-bg) text-(--color-warning-text)',
      icon: 'exclamation-triangle',
      label: t('order.precheck.severity.warning', '存在提醒项'),
    };
  }
  return {
    badgeClass: 'border-(--border-success) bg-(--color-success-bg) text-(--color-success-text)',
    icon: 'check-circle',
    label: t('order.precheck.severity.ok', '规则检查通过'),
  };
});

const showTransfer = (line) => {
  const status = line?.transfer?.status;
  return status === 'available' || status === 'none';
};

const canShowExactStock = (transfer) =>
  transfer?.visibilityMode !== 'availability_only' && transfer?.visibilityMode !== 'off';

const showAdopt = (line) => {
  const qr = line?.quantityRule;
  return Boolean(
    props.adoptable &&
    qr?.status === 'warning' &&
    qr.suggestedQuantity != null &&
    qr.suggestedQuantity &&
    qr.suggestedQuantity !== line.quantity
  );
};

const handleAdopt = (line) => {
  emit('adopt', {
    lineKey: line.lineKey,
    variantId: line.variantId,
    suggestedQuantity: line.quantityRule.suggestedQuantity,
  });
};

const quantityRowClass = (qr) => {
  if (qr.status === 'warning') {
    return 'border border-warning/30 bg-(--color-warning-bg) text-(--color-warning-text)';
  }
  if (qr.status === 'ok') {
    return 'bg-(--color-success-bg)/60 text-(--color-success-text)';
  }
  return 'text-(--text-secondary)';
};

const quantityIcon = (qr) => {
  if (qr.status === 'warning') return 'exclamation-triangle';
  if (qr.status === 'ok') return 'check-circle';
  return 'information-circle';
};

const quantityRuleLabel = (qr) => {
  if (qr.status === 'ok') {
    return t('order.precheck.quantity.ok', '起订量/步长/箱规合规');
  }
  if (qr.status === 'skipped') {
    const key = `order.precheck.quantityReason.${qr.reasonCode || 'UNBOUND_LINE'}`;
    const translated = t(key);
    return translated && translated !== key
      ? translated
      : t('order.precheck.quantity.skipped', '未校验起订量约束');
  }
  const code = qr.reasonCode || 'MOQ_STEP_PACK_MISMATCH';
  const key = `order.precheck.quantityReason.${code}`;
  return t(key, qr.message || t('order.precheck.quantity.warningTitle', '起订量/步长/箱规提醒'));
};

const deadlineRowClass = (deadline) => {
  if (deadline.status === 'redline') {
    return 'bg-(--color-danger-bg) text-(--color-danger-text)';
  }
  if (deadline.status === 'warning') {
    return 'bg-(--color-warning-bg) text-(--color-warning-text)';
  }
  if (deadline.status === 'ok') {
    return 'bg-(--color-success-bg)/60 text-(--color-success-text)';
  }
  return 'text-(--text-secondary)';
};

const deadlineReasonLabel = (deadline) => {
  const code = deadline.reasonCode || 'NO_DEADLINE';
  const key = `order.precheck.deadlineReason.${code}`;
  const params = {
    remaining: deadline.remainingDays ?? 0,
    lead: deadline.leadTimeDays ?? 0,
  };
  const translated = t(key, '', params);
  if (translated && translated !== key) return translated;
  return (
    deadline.message ||
    t('order.precheck.deadline.summary', '剩余 {remaining} 天 · 前置期 {lead} 天', params)
  );
};
</script>
