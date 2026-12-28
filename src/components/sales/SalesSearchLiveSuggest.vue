<template>
  <Transition name="sales-fade">
    <section
      v-if="visible"
      data-testid="search-live-suggestions"
      :aria-label="t('sales.search.liveSuggestAria', '实时搜索联想')"
      class="overflow-hidden rounded-xl border border-(--border-color) bg-(--bg-card) shadow-card"
      @keydown="handlePanelKeydown"
    >
      <div
        class="flex items-center justify-between gap-2 border-b border-(--border-subtle) bg-(--bg-muted)/55 px-3.5 py-2 text-[11px]"
      >
        <span class="inline-flex items-center gap-1.5 font-medium text-(--text-secondary)">
          <span v-if="loading" class="kk-rhythm-bars scale-90" aria-hidden="true">
            <span />
            <span />
            <span />
          </span>
          <AppIcon
            v-else
            name="sparkles"
            class="size-3.5 text-(--sales-gold-deep)"
          />
          <span v-if="loading">
            {{ t('sales.search.liveSuggestLoading', '实时匹配中...') }}
          </span>
          <span v-else>
            {{ t('sales.search.liveSuggestHeader', { count: totalMatched }) }}
          </span>
        </span>
        <AppButton
          variant="link"
          size="sm"
          data-testid="search-dismiss-suggestions"
          class="relative min-h-9 px-2 text-[11px] text-(--text-muted) hover:text-(--text-main) after:absolute after:-inset-y-1 after:inset-x-0 after:content-['']"
          @click="emit('dismiss')"
        >
          {{ t('sales.filter.collapse', '收起') }}
        </AppButton>
      </div>

      <ul
        v-if="suggestions.length > 0"
        class="divide-y divide-(--border-subtle)"
      >
        <li
          v-for="(item, idx) in suggestions"
          :key="`${item.type}:${item.id}`"
          class="flex items-center justify-between gap-2 px-3 py-1 transition-colors hover:bg-(--bg-hover)/65"
        >
          <AppButton
            :ref="(el) => setPrimaryBtnRef(el, idx)"
            variant="ghost"
            size="sm"
            :data-testid="`suggest-item-${item.type}`"
            class="h-auto min-h-11 min-w-0 flex-1 justify-start gap-2.5 rounded-lg px-1 py-2 text-left hover:bg-transparent [&>span]:flex [&>span]:w-full [&>span]:min-w-0 [&>span]:items-center [&>span]:gap-2.5"
            @mousedown.prevent
            @click="emit('select', item)"
          >
            <AppIcon
              :name="
                item.type === 'category'
                  ? 'folder'
                  : item.type === 'brand'
                    ? 'tag'
                    : 'magnifying-glass'
              "
              class="size-4 shrink-0 text-(--text-muted)"
            />

            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-1.5">
                <span class="truncate text-[13.5px] font-medium text-(--text-main)">
                  <template v-for="(seg, sIdx) in getSuggestionSegments(item)" :key="sIdx">
                    <mark v-if="seg.highlighted" class="sales-editorial-mark">
                      {{ seg.text }}
                    </mark>
                    <span v-else>{{ seg.text }}</span>
                  </template>
                </span>
                <span
                  v-if="item.type === 'category'"
                  class="shrink-0 rounded-full border border-(--sales-gold-border) bg-(--sales-gold-soft) px-1.5 py-0.5 text-[10px] leading-none font-medium text-(--sales-gold-deep)"
                >
                  {{ t('sales.search.liveSuggestCategoryBadge', '品类') }}
                </span>
                <span
                  v-else-if="item.type === 'brand'"
                  class="shrink-0 rounded-full border border-(--border-color) bg-(--bg-muted) px-1.5 py-0.5 text-[10px] leading-none font-medium text-(--text-secondary)"
                >
                  {{ t('sales.search.liveSuggestBrandBadge', '品牌') }}
                </span>
                <span
                  v-else-if="item.matchKind === 'pinyin'"
                  class="shrink-0 rounded-full border border-(--sales-gold-border) bg-(--sales-gold-soft) px-1.5 py-0.5 text-[10px] leading-none font-medium text-(--sales-gold-deep)"
                >
                  {{ t('sales.search.liveSuggestPinyinBadge', '拼音') }}
                </span>
                <span
                  v-else-if="item.matchKind === 'code'"
                  class="sales-editorial-mono shrink-0 rounded-full border border-(--border-warning) bg-(--color-warning-bg)/50 px-1.5 py-0.5 text-[10px] leading-none font-medium text-(--color-warning-text)"
                >
                  {{ t('sales.search.liveSuggestCodeBadge', '款号') }}
                </span>
              </div>

              <p
                v-if="formatSuggestionSubtext(item)"
                class="mt-0.5 truncate text-[11px] text-(--text-muted)"
              >
                {{ formatSuggestionSubtext(item) }}
              </p>
            </div>

            <span
              v-if="item.type === 'product' && formatCompactPrice(item.price, item.currency)"
              class="sales-editorial-mono shrink-0 text-xs font-semibold text-(--text-main)"
            >
              {{ formatCompactPrice(item.price, item.currency) }}
            </span>
            <span
              v-else-if="typeof item.count === 'number' && item.count > 0"
              class="sales-editorial-mono shrink-0 text-[11px] text-(--text-muted)"
            >
              {{ t('sales.search.categoryItemCount', { count: item.count }) }}
            </span>
          </AppButton>

          <!-- 尾随箭头：将候选词填入搜索框继续精准筛选 -->
          <AppButton
            v-if="item.type === 'product'"
            variant="ghost"
            size="md"
            icon-only
            shape="pill"
            :aria-label="t('sales.search.fillKeywordAria', { text: item.text })"
            class="size-11 min-h-11 min-w-11 text-(--text-muted) hover:text-(--text-main)"
            @mousedown.prevent
            @click="emit('fill', item.text)"
          >
            <template #icon-left>
              <AppIcon name="arrow-up-left" class="size-4" />
            </template>
          </AppButton>
        </li>
      </ul>

      <!-- 底部直达全部结果行 -->
      <div class="border-t border-(--border-subtle) bg-(--bg-page)/60 px-3 py-1">
        <AppButton
          variant="ghost"
          size="sm"
          block
          data-testid="suggest-view-all-btn"
          class="min-h-11 gap-1.5 text-xs font-medium text-(--text-main)"
          @mousedown.prevent
          @click="emit('view-all')"
        >
          <span class="flex w-full min-w-0 items-center justify-center gap-1.5">
            <AppIcon
              name="magnifying-glass"
              class="size-3.5 shrink-0 text-(--text-muted)"
            />
            <span class="min-w-0 truncate">
              {{
                totalMatched > 0
                  ? t('sales.search.liveSuggestSearchAll', {
                      query: effectiveQuery,
                      count: totalMatched,
                    })
                  : t('sales.search.liveSuggestSearchKeyword', { query: effectiveQuery })
              }}
            </span>
          </span>
        </AppButton>
      </div>
    </section>
  </Transition>
</template>

<script setup>
import { onBeforeUpdate } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { formatEditorialPrice, splitHighlightSegments } from '@/utils/sales-editorial';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';

const props = defineProps({
  visible: { type: Boolean, default: false },
  loading: { type: Boolean, default: false },
  suggestions: { type: Array, default: () => [] },
  totalMatched: { type: Number, default: 0 },
  effectiveQuery: { type: String, default: '' },
});

const emit = defineEmits(['dismiss', 'select', 'fill', 'view-all']);

const { t, locale } = useI18n();
const primaryBtnRefs = new Map();

onBeforeUpdate(() => {
  primaryBtnRefs.clear();
});

const setPrimaryBtnRef = (el, idx) => {
  const domEl = el?.$el || el;
  if (domEl) {
    primaryBtnRefs.set(idx, domEl);
  } else {
    primaryBtnRefs.delete(idx);
  }
};

const focusFirstItem = () => {
  const first = primaryBtnRefs.get(0);
  if (first && typeof first.focus === 'function') {
    first.focus();
    return true;
  }
  return false;
};

const handlePanelKeydown = (event) => {
  if (event.key === 'Escape') {
    event.preventDefault();
    emit('dismiss', { restoreFocus: true });
    return;
  }
  const total = props.suggestions.length;
  if (total <= 0) return;

  const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
  let currentIdx = -1;
  for (const [idx, node] of primaryBtnRefs.entries()) {
    if (node === activeEl) {
      currentIdx = idx;
      break;
    }
  }

  let nextIdx = null;
  if (event.key === 'ArrowDown') {
    nextIdx = currentIdx < 0 ? 0 : (currentIdx + 1) % total;
  } else if (event.key === 'ArrowUp') {
    if (currentIdx === 0) {
      event.preventDefault();
      emit('dismiss', { restoreFocus: true });
      return;
    }
    nextIdx = currentIdx < 0 ? total - 1 : (currentIdx - 1 + total) % total;
  } else if (event.key === 'Home') {
    nextIdx = 0;
  } else if (event.key === 'End') {
    nextIdx = total - 1;
  }

  if (nextIdx !== null) {
    event.preventDefault();
    primaryBtnRefs.get(nextIdx)?.focus?.();
  }
};

defineExpose({
  focusFirstItem,
});

const getSuggestionSegments = (item) =>
  splitHighlightSegments(item?.text || '', props.effectiveQuery, item?.matchIndices);

const formatCompactPrice = (price, currency = 'CNY') => {
  const formatted = formatEditorialPrice(price, currency, locale?.value || 'zh-CN');
  return formatted ? formatted.fullText : '';
};

const formatSuggestionSubtext = (item) => {
  if (!item) return '';
  if (item.type === 'category') {
    return item.parentName ? `${item.parentName} · ${item.text}` : '';
  }
  if (item.type === 'brand') {
    return t('sales.filter.intentBrandPrefix', '筛选品牌');
  }
  const parts = [item.brand, item.category, item.matchedCode || item.sku].filter(Boolean);
  return parts.join(' · ');
};
</script>
