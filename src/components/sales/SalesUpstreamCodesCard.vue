<template>
  <section
    v-if="normalizedCodes.length > 0"
    data-testid="sales-upstream-codes-card"
    :aria-label="t('sales.upstreamCodes.subtitle', '点击任一款号单独复制，可前往上游库存系统查询')"
    class="sales-detail-stagger overflow-hidden rounded-xl border border-(--border-color) bg-(--bg-card)"
    style="box-shadow: var(--shadow-card); --sales-detail-step: 0.5"
  >
    <!-- 顶部栏：与同页规格参数 / 预订数量卡片保持一致的 Editorial 排版节奏 -->
    <header class="flex items-center justify-between gap-3 border-b border-(--border-subtle) px-4 py-3">
      <div class="flex min-w-0 flex-wrap items-center gap-2">
        <h2 class="text-xs font-semibold tracking-wide text-(--text-main)">
          {{ t('sales.upstreamCodes.title', '商品查询款号') }}
        </h2>

        <!-- 单组批次仅内联展示批次年份（零售标价已归位至商品详情主标题下方） -->
        <span
          v-if="normalizedCodes.length === 1 && singleGroupMetaText"
          class="sales-editorial-mono text-[11px] text-(--text-muted)"
        >
          {{ singleGroupMetaText }}
        </span>

        <!-- 多组批次以香槟金计数徽章强调可展开 -->
        <span
          v-else-if="normalizedCodes.length > 1"
          class="sales-editorial-mono rounded-full border px-2 py-0.5 text-[10px] font-medium"
          style="
            background-color: var(--sales-gold-soft);
            color: var(--sales-gold-deep);
            border-color: var(--sales-gold-border);
          "
        >
          {{ t('sales.upstreamCodes.cardCountBadge', { count: normalizedCodes.length }) }}
        </span>
      </div>

      <span
        aria-hidden="true"
        class="sales-editorial-mono shrink-0 text-[10px] tracking-[0.1em] text-(--text-muted) uppercase"
      >
        CODE LOOKUP
      </span>
    </header>

    <!-- 屏幕阅读器复制状态实时播报区（置于按钮外部） -->
    <span class="sr-only" role="status" aria-live="polite">{{ liveAnnouncement }}</span>

    <!-- 默认展示的第 1 组（最新批次：系统款号 + 供应商款号） -->
    <div
      v-for="(entry, idx) in visiblePrimaryList"
      :key="entry.key"
      data-testid="upstream-code-group-primary"
    >
      <div
        v-if="normalizedCodes.length > 1"
        class="flex items-center justify-between gap-2 border-b border-(--border-subtle) bg-(--bg-page)/70 px-4 py-1.5 text-[11px] text-(--text-muted)"
      >
        <span class="inline-flex items-center gap-1.5 font-medium text-(--text-secondary)">
          <span
            class="size-1.5 rounded-full"
            style="background-color: var(--sales-gold-deep)"
          />
          <span>
            {{ t('sales.upstreamCodes.groupIndex', { index: idx + 1 }) }}
            <template v-if="entry.year">
              · {{ t('sales.upstreamCodes.batchYear', { year: entry.year }) }}
            </template>
          </span>
        </span>
      </div>

      <div class="grid grid-cols-1 divide-y divide-(--border-subtle) sm:grid-cols-2 sm:divide-x sm:divide-y-0">
        <AppButton
          v-for="cell in buildGroupCells(entry, idx, false)"
          :key="cell.btnKey"
          variant="ghost"
          size="md"
          :disabled="cell.disabled"
          :data-testid="cell.testId"
          :aria-label="cell.ariaLabel"
          class="upstream-code-btn group !flex !h-auto !min-h-[64px] !w-full !rounded-none !border-0 !px-4 !py-3 text-left transition-colors duration-150 active:!scale-100"
          :class="getCellSurfaceClass(cell.btnKey, cell.isMatched, cell.disabled)"
          @click="cell.code && handleCopy(cell.code, cell.btnKey)"
        >
          <span class="min-w-0 flex-1 text-left">
            <span
              class="flex items-center gap-1.5 text-[11px] leading-none"
              :class="cell.isPrimary ? 'font-medium text-(--text-secondary)' : 'font-normal text-(--text-muted)'"
            >
              <span>{{ cell.label }}</span>
              <span
                v-if="cell.isMatched"
                class="rounded border border-(--border-warning) bg-(--color-warning-bg) px-1.5 py-0.5 text-[10px] leading-none font-medium text-(--color-warning-text)"
              >
                {{ t('sales.upstreamCodes.matchedBadge', '搜索命中') }}
              </span>
            </span>
            <span
              class="mt-1.5 block truncate leading-tight"
              :class="
                cell.code
                  ? 'sales-editorial-mono text-[17px] font-semibold tracking-[0.02em] text-(--text-main) sm:text-[18px]'
                  : 'text-sm font-medium text-(--text-muted)'
              "
              :title="cell.code || undefined"
            >
              {{ cell.code || cell.emptyText || t('sales.upstreamCodes.emptyCode', '—') }}
            </span>
          </span>

          <span
            v-if="cell.code"
            class="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-all duration-150"
            :class="getCopyPillClass(cell.btnKey, cell.isPrimary)"
          >
            <AppIcon
              :name="copiedKey === cell.btnKey ? 'check' : 'clipboard'"
              class="size-3.5"
              :class="copiedKey === cell.btnKey ? 'sales-chip-check' : ''"
            />
            <span>
              {{
                copiedKey === cell.btnKey
                  ? t('sales.upstreamCodes.copied', '已复制')
                  : t('sales.upstreamCodes.copy', '复制')
              }}
            </span>
          </span>
        </AppButton>
      </div>
    </div>

    <!-- 折叠的历史款号列表（使用 .sales-collapse-grid 平滑展开，未展开时不渲染节点以保持简洁与单测契约） -->
    <div
      v-if="foldedList.length > 0"
      class="sales-collapse-grid"
      :class="{ 'is-open': isExpanded }"
    >
      <div class="min-h-0">
        <div
          v-if="isExpanded"
          :id="foldedPanelId"
          data-testid="upstream-codes-folded-panel"
        >
          <div
            v-for="(entry, offsetIdx) in foldedList"
            :key="entry.key"
            :data-testid="`upstream-code-group-folded-${offsetIdx}`"
            class="border-t border-(--border-subtle)"
          >
            <div class="flex items-center justify-between gap-2 border-b border-(--border-subtle) bg-(--bg-page)/70 px-4 py-1.5 text-[11px] text-(--text-muted)">
              <span>
                {{ t('sales.upstreamCodes.groupIndex', { index: offsetIdx + 2 }) }}
                <template v-if="entry.year">
                  · {{ t('sales.upstreamCodes.batchYear', { year: entry.year }) }}
                </template>
              </span>
            </div>

            <div class="grid grid-cols-1 divide-y divide-(--border-subtle) sm:grid-cols-2 sm:divide-x sm:divide-y-0">
              <AppButton
                v-for="cell in buildGroupCells(entry, offsetIdx + 1, true)"
                :key="cell.btnKey"
                variant="ghost"
                size="md"
                :disabled="cell.disabled"
                :data-testid="cell.testId"
                :aria-label="cell.ariaLabel"
                class="upstream-code-btn group !flex !h-auto !min-h-[60px] !w-full !rounded-none !border-0 !px-4 !py-3 text-left transition-colors duration-150 active:!scale-100"
                :class="getCellSurfaceClass(cell.btnKey, cell.isMatched, cell.disabled)"
                @click="cell.code && handleCopy(cell.code, cell.btnKey)"
              >
                <span class="min-w-0 flex-1 text-left">
                  <span
                    class="flex items-center gap-1.5 text-[11px] leading-none"
                    :class="cell.isPrimary ? 'font-medium text-(--text-secondary)' : 'font-normal text-(--text-muted)'"
                  >
                    <span>{{ cell.label }}</span>
                    <span
                      v-if="cell.isMatched"
                      class="rounded border border-(--border-warning) bg-(--color-warning-bg) px-1.5 py-0.5 text-[10px] leading-none font-medium text-(--color-warning-text)"
                    >
                      {{ t('sales.upstreamCodes.matchedBadge', '搜索命中') }}
                    </span>
                  </span>
                  <span
                    class="mt-1.5 block truncate leading-tight"
                    :class="
                      cell.code
                        ? 'sales-editorial-mono text-[16px] font-semibold tracking-[0.02em] text-(--text-main) sm:text-[17px]'
                        : 'text-sm font-medium text-(--text-muted)'
                    "
                    :title="cell.code || undefined"
                  >
                    {{ cell.code || cell.emptyText || t('sales.upstreamCodes.emptyCode', '—') }}
                  </span>
                </span>

                <span
                  v-if="cell.code"
                  class="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-all duration-150"
                  :class="getCopyPillClass(cell.btnKey, cell.isPrimary)"
                >
                  <AppIcon
                    :name="copiedKey === cell.btnKey ? 'check' : 'clipboard'"
                    class="size-3.5"
                    :class="copiedKey === cell.btnKey ? 'sales-chip-check' : ''"
                  />
                  <span>
                    {{
                      copiedKey === cell.btnKey
                        ? t('sales.upstreamCodes.copied', '已复制')
                        : t('sales.upstreamCodes.copy', '复制')
                    }}
                  </span>
                </span>
              </AppButton>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 贴底全宽展开/收起操作栏（仅多组款号时显示，>=44px 触控热区 + 平滑箭头旋转） -->
    <div v-if="foldedList.length > 0" class="border-t border-(--border-subtle)">
      <AppButton
        variant="ghost"
        size="sm"
        data-testid="toggle-more-upstream-codes"
        :aria-expanded="isExpanded"
        :aria-controls="foldedPanelId"
        class="!flex !h-auto !min-h-11 !w-full !rounded-none !border-0 !bg-(--bg-page)/60 !text-xs font-medium text-(--text-secondary) transition-colors hover:!bg-(--bg-hover) hover:!text-(--text-main) active:!scale-100"
        @click="isExpanded = !isExpanded"
      >
        <span class="inline-flex items-center gap-1.5">
          <span>
            {{
              isExpanded
                ? t('sales.upstreamCodes.collapseMore', '收起更多款号')
                : t('sales.upstreamCodes.showMore', { count: foldedList.length })
            }}
          </span>
          <AppIcon
            name="chevron-down"
            class="size-3.5 transition-transform duration-200"
            :class="isExpanded ? 'rotate-180' : 'rotate-0'"
          />
        </span>
      </AppButton>
    </div>
  </section>
</template>

<script setup>
import { computed, onBeforeUnmount, ref, useId, watch } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useToast } from '@/composables/useToast';
import { copyTextToClipboard } from '@/utils/clipboard';
import { normalizeLookupToken } from '../../../shared/utils/upstream-code-normalizer.js';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';

const props = defineProps({
  codes: {
    type: Array,
    default: () => [],
  },
  matchedCode: {
    type: String,
    default: '',
  },
  fallbackSupplierCode: {
    type: String,
    default: '',
  },
});

const { t } = useI18n();
const { addToast } = useToast();
const foldedPanelId = useId();

const isExpanded = ref(false);
const copiedKey = ref('');
const liveAnnouncement = ref('');
let lastAnnounced = '';
let copyFeedbackTimer = null;

const matchedNorm = computed(() => normalizeLookupToken(props.matchedCode));

const normalizedCodes = computed(() => {
  const list = Array.isArray(props.codes) ? props.codes : [];
  const qNorm = matchedNorm.value;
  const mapped = list
    .filter((item) => item && (String(item.system_code || '').trim() || String(item.supplier_code || '').trim()))
    .map((item, idx) => {
      const sys = String(item.system_code || '').trim();
      const sup = String(item.supplier_code || '').trim();
      const sysNorm = normalizeLookupToken(sys);
      const supNorm = normalizeLookupToken(sup);
      const key = item.id || `${sys || sup}-${idx}`;
      return {
        key,
        sysKey: `${key}:sys`,
        supKey: `${key}:sup`,
        system_code: sys,
        supplier_code: sup,
        year: item.year ? String(item.year).trim() : '',
        standard_price:
          item.standard_price !== null &&
          item.standard_price !== undefined &&
          item.standard_price !== '' &&
          Number.isFinite(Number(item.standard_price))
            ? Number(item.standard_price)
            : null,
        isSystemMatched: Boolean(qNorm && sysNorm && sysNorm.includes(qNorm)),
        isSupplierMatched: Boolean(qNorm && supNorm && supNorm.includes(qNorm)),
      };
    });

  if (mapped.length > 0) return mapped;

  const fallbackSup = String(props.fallbackSupplierCode || '').trim();
  if (!fallbackSup) return [];

  const supNorm = normalizeLookupToken(fallbackSup);
  const key = `fallback:${fallbackSup}`;
  return [
    {
      key,
      sysKey: `${key}:sys`,
      supKey: `${key}:sup`,
      system_code: '',
      supplier_code: fallbackSup,
      year: '',
      standard_price: null,
      isSystemMatched: false,
      isSupplierMatched: Boolean(qNorm && supNorm && supNorm.includes(qNorm)),
    },
  ];
});

const codesSignature = computed(() =>
  normalizedCodes.value.map((item) => item.key).join('|')
);

const visiblePrimaryList = computed(() => normalizedCodes.value.slice(0, 1));
const foldedList = computed(() => normalizedCodes.value.slice(1));

const singleGroupMetaText = computed(() => {
  const first = normalizedCodes.value[0];
  if (!first?.year) return '';
  return t('sales.upstreamCodes.batchYear', { year: first.year });
});

const buildGroupCells = (entry, globalIdx) => {
  const sysLabel = t('sales.upstreamCodes.systemCodeLabel', '系统款号');
  const supLabel = t('sales.upstreamCodes.supplierCodeLabel', '供应商款号');
  const copyLabel = t('sales.upstreamCodes.copy', '复制');
  const unregisteredLabel = t('sales.upstreamCodes.unregisteredSystemCode', '未录入');

  return [
    {
      btnKey: entry.sysKey,
      testId: `copy-system-code-${globalIdx}`,
      label: sysLabel,
      code: entry.system_code,
      emptyText: unregisteredLabel,
      isPrimary: true,
      isMatched: entry.isSystemMatched,
      disabled: !entry.system_code,
      ariaLabel: entry.system_code
        ? `${sysLabel} ${entry.system_code} ${copyLabel}`
        : `${sysLabel} ${unregisteredLabel}`,
    },
    {
      btnKey: entry.supKey,
      testId: `copy-supplier-code-${globalIdx}`,
      label: supLabel,
      code: entry.supplier_code,
      emptyText: t('sales.upstreamCodes.emptyCode', '—'),
      isPrimary: false,
      isMatched: entry.isSupplierMatched,
      disabled: !entry.supplier_code,
      ariaLabel: entry.supplier_code ? `${supLabel} ${entry.supplier_code} ${copyLabel}` : supLabel,
    },
  ];
};

// 切换商品/变体导致 codes 变化时重置展开与复制态；若命中的款号在折叠区则自动展开
watch(
  [codesSignature, matchedNorm],
  ([, qNorm], [prevSig]) => {
    if (prevSig !== undefined && prevSig !== codesSignature.value) {
      isExpanded.value = false;
      copiedKey.value = '';
    }
    const list = normalizedCodes.value;
    if (!qNorm || list.length <= 1) return;
    const hitInFolded = list
      .slice(1)
      .some((entry) => entry.isSystemMatched || entry.isSupplierMatched);
    if (hitInFolded) {
      isExpanded.value = true;
    }
  },
  { immediate: true }
);

const getCellSurfaceClass = (btnKey, isMatched, disabled = false) => {
  if (disabled) {
    return '!bg-(--bg-page)/40 disabled:!cursor-default disabled:!opacity-100';
  }
  if (copiedKey.value === btnKey) {
    return '!bg-(--color-success-bg)/50 shadow-[inset_3px_0_0_0_var(--color-success)]';
  }
  if (isMatched) {
    return '!bg-(--color-warning-bg)/45 shadow-[inset_3px_0_0_0_var(--sales-gold-deep)]';
  }
  return '!bg-transparent hover:!bg-(--bg-page)/90';
};

const getCopyPillClass = (btnKey, isPrimaryColumn) => {
  if (copiedKey.value === btnKey) {
    return 'border-(--border-success) bg-(--color-success-bg) text-(--color-success-text)';
  }
  if (isPrimaryColumn) {
    return 'border-(--border-hover) bg-(--bg-card) text-(--text-main) group-hover:border-(--color-primary) group-hover:bg-(--color-primary) group-hover:text-(--text-inverse)';
  }
  return 'border-(--border-color) bg-(--bg-card) text-(--text-secondary) group-hover:border-(--color-primary) group-hover:bg-(--color-primary) group-hover:text-(--text-inverse)';
};

const handleCopy = async (codeText, btnKey) => {
  const clean = String(codeText || '').trim();
  if (!clean) return;

  const ok = await copyTextToClipboard(clean);
  clearTimeout(copyFeedbackTimer);

  if (ok) {
    copiedKey.value = btnKey;
    let msg = t('sales.upstreamCodes.copiedToast', { code: clean });
    if (msg === lastAnnounced) msg += '\u00A0';
    lastAnnounced = msg;
    liveAnnouncement.value = msg;
    addToast({
      type: 'success',
      message: t('sales.upstreamCodes.copiedToast', { code: clean }),
    });
    copyFeedbackTimer = setTimeout(() => {
      copiedKey.value = '';
      liveAnnouncement.value = '';
    }, 1600);
  } else {
    addToast({
      type: 'error',
      message: t('sales.upstreamCodes.copyFailed', '复制失败，请重试'),
    });
  }
};

onBeforeUnmount(() => {
  clearTimeout(copyFeedbackTimer);
});
</script>

<style scoped>
/* 穿透 AppButton 内置内容包装 span，使左款号与右复制胶囊严格保持水平两端对齐 */
.upstream-code-btn :deep(> span) {
  display: flex;
  width: 100%;
  min-width: 0;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
}
</style>
