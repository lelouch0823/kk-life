<template>
  <div ref="shellRef" class="relative flex items-center gap-2">
    <form
      role="search"
      class="flex h-11 min-w-0 flex-1 items-center rounded-full border border-(--border-color) bg-(--bg-card) pr-1.5 transition-colors focus-within:border-primary"
      @submit.prevent="handleSubmit"
    >
      <div class="min-w-0 flex-1">
        <SearchInput
          ref="searchInputRef"
          :model-value="modelValue"
          data-testid="product-filter-search"
          :live-composition="true"
          :debounce="180"
          :placeholder="t('product.search.placeholder')"
          input-class="!h-10 !rounded-full !border-0 !bg-transparent !shadow-none focus-visible:!ring-0"
          @update:model-value="handleModelUpdate"
          @live-input="handleLiveInput"
          @search="handleDebouncedSearch"
          @submit="handleSubmit"
          @clear="handleClear"
          @focus="handleFocus"
        />
      </div>

      <template v-if="visualSearchEnabled">
        <span aria-hidden="true" class="mr-1 h-4 w-px shrink-0 bg-(--border-color)" />
        <AppButton
          type="button"
          variant="ghost"
          size="sm"
          data-testid="product-visual-search-trigger"
          :title="t('product.search.visualTriggerTitle')"
          :aria-label="t('product.search.visualTriggerTitle')"
          class="!h-8 !w-8 shrink-0 !rounded-full !p-0"
          :class="
            visualActive
              ? '!bg-primary/15 text-primary'
              : 'text-(--text-secondary) hover:bg-(--bg-hover) hover:text-(--text-main)'
          "
          @click="handleOpenVisual"
        >
          <AppIcon name="camera" class="size-[18px]" />
        </AppButton>
      </template>

      <AppButton
        v-if="hasEffectiveInput"
        type="submit"
        variant="primary"
        size="sm"
        data-testid="product-search-submit"
        class="ml-1 !h-8 shrink-0 !rounded-full !px-3.5 text-xs"
      >
        {{ t('product.search.submit') }}
      </AppButton>
    </form>

    <!-- 销售端同款「筛选」胶囊按钮 -->
    <AppButton
      type="button"
      variant="surface"
      size="sm"
      data-testid="product-filter-drawer-trigger"
      class="!h-11 shrink-0 !rounded-full !border-(--border-color) !px-4"
      :class="activeFilterCount > 0 ? '!border-primary !bg-primary/5' : ''"
      :aria-label="t('product.filterDrawer.title')"
      @click="handleOpenFilterDrawer"
    >
      <template #icon-left>
        <AppIcon name="funnel" class="size-4" />
      </template>
      <span class="flex items-center gap-1.5 text-xs font-medium">
        <span>{{ t('product.filterDrawer.trigger') }}</span>
        <span
          v-if="activeFilterCount > 0"
          class="bg-primary inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 font-mono text-[10px] font-semibold text-(--text-inverse)"
        >
          {{ activeFilterCount }}
        </span>
      </span>
    </AppButton>

    <!-- 销售端同款智能搜索弹出面板（状态 1：发现态 / 状态 2：实时联想态） -->
    <Transition
      enter-active-class="transition duration-150 ease-out"
      enter-from-class="opacity-0 -translate-y-1"
      enter-to-class="opacity-100 translate-y-0"
      leave-active-class="transition duration-100 ease-in"
      leave-from-class="opacity-100 translate-y-0"
      leave-to-class="opacity-0 -translate-y-1"
    >
      <div
        v-if="popoverOpen"
        data-testid="product-search-popover"
        class="absolute top-[calc(100%+8px)] right-0 left-0 z-40 max-w-3xl overflow-hidden rounded-2xl border border-(--border-color) bg-(--bg-card) shadow-2xl"
      >
        <!-- 状态 1：空输入发现态（以图搜图快捷条 + 历史搜索 + 猜你想搜） -->
        <div v-if="!effectiveQuery" class="space-y-4 p-4">
          <div
            v-if="visualSearchEnabled"
            class="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-primary/25 bg-(--bg-muted)/60 p-3"
          >
            <div class="flex min-w-0 items-center gap-3">
              <div
                class="bg-primary/10 text-primary flex size-9 shrink-0 items-center justify-center rounded-lg"
              >
                <AppIcon name="camera" class="size-5" />
              </div>
              <div class="min-w-0">
                <p class="text-xs font-semibold text-(--text-main)">
                  {{ t('product.search.visualDiscoveryTitle') }}
                </p>
                <p class="truncate text-[11px] text-(--text-secondary)">
                  {{ t('product.search.visualDiscoveryDesc') }}
                </p>
              </div>
            </div>
            <AppButton
              type="button"
              variant="primary"
              size="sm"
              class="!h-8 shrink-0 !rounded-full !px-3.5 text-xs"
              @mousedown.prevent
              @click="handleOpenVisual"
            >
              {{ t('product.search.visualTriggerTitle') }}
            </AppButton>
          </div>

          <!-- 历史搜索 -->
          <div v-if="recentSearches.length > 0" class="space-y-2">
            <div class="flex items-center justify-between gap-2">
              <h4 class="text-xs font-semibold text-(--text-main)">
                {{ t('product.search.recentTitle') }}
              </h4>
              <AppButton
                type="button"
                variant="ghost"
                size="sm"
                class="!h-7 !px-2 text-[11px] text-(--text-muted) hover:text-(--text-main)"
                @mousedown.prevent
                @click="clearRecentSearches"
              >
                <template #icon-left>
                  <AppIcon name="trash" class="size-3.5" />
                </template>
                {{ t('product.search.clearRecent') }}
              </AppButton>
            </div>
            <div class="flex flex-wrap gap-1.5">
              <AppButton
                v-for="term in recentSearches"
                :key="`recent-${term}`"
                type="button"
                variant="surface"
                size="sm"
                class="!h-7 !rounded-full !border-(--border-color) !bg-(--bg-muted)/70 !px-3 text-xs font-normal text-(--text-main) hover:!border-primary/40"
                @mousedown.prevent
                @click="applyKeywordAndSearch(term)"
              >
                {{ term }}
              </AppButton>
            </div>
          </div>

          <!-- 猜你想搜 -->
          <div v-if="visibleGuessKeywords.length > 0" class="space-y-2">
            <div class="flex items-center justify-between gap-2">
              <div class="flex min-w-0 items-baseline gap-2">
                <h4 class="shrink-0 text-xs font-semibold text-(--text-main)">
                  {{ t('product.search.guessTitle') }}
                </h4>
                <span class="truncate text-[11px] text-(--text-muted)">
                  {{ t('product.search.guessSubtitle') }}
                </span>
              </div>
              <AppButton
                v-if="discoveryHotKeywords.length > 6"
                type="button"
                variant="ghost"
                size="sm"
                class="!h-7 shrink-0 !px-2 text-[11px] text-primary"
                @mousedown.prevent
                @click="rotateGuessPage"
              >
                <template #icon-left>
                  <AppIcon name="arrow-path" class="size-3.5" />
                </template>
                {{ t('product.search.refreshGuess') }}
              </AppButton>
            </div>
            <div class="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
              <AppButton
                v-for="item in visibleGuessKeywords"
                :key="`guess-${item.kind}-${item.text}`"
                type="button"
                variant="ghost"
                size="sm"
                class="!h-auto min-h-9 w-full !justify-between !rounded-lg !px-2.5 !py-1.5 text-left text-xs font-normal text-(--text-main) hover:!bg-(--bg-hover)"
                @mousedown.prevent
                @click="applyDiscoveryItem(item)"
              >
                <span class="truncate">{{ item.text }}</span>
                <span
                  v-if="item.count > 0"
                  class="shrink-0 font-mono text-[10px] text-(--text-muted)"
                >
                  {{ item.count }}
                </span>
              </AppButton>
            </div>
          </div>

          <div
            v-if="recentSearches.length === 0 && visibleGuessKeywords.length === 0"
            class="py-4 text-center text-xs text-(--text-muted)"
          >
            {{ t('product.search.emptyDiscoveryHint') }}
          </div>
        </div>

        <!-- 状态 2：实时联想候选态（中文 + 拼音首字母 + SPU/上游款号 + 品类/品牌微标） -->
        <div v-else>
          <div
            class="flex items-center justify-between gap-2 border-b border-(--border-color)/70 bg-(--bg-muted)/55 px-4 py-2 text-[11px] text-(--text-secondary)"
          >
            <span class="inline-flex items-center gap-1.5 font-medium">
              <AppIcon
                :name="suggestLoading ? 'spinner' : 'sparkles'"
                class="size-3.5 text-primary"
                :class="{ 'animate-spin': suggestLoading }"
              />
              <span v-if="suggestLoading">{{ t('product.search.liveLoading') }}</span>
              <span v-else>{{ t('product.search.liveHeader', { count: suggestTotalMatched }) }}</span>
            </span>
            <AppButton
              type="button"
              variant="link"
              size="sm"
              class="!h-6 !px-1 text-[11px] text-(--text-muted)"
              @mousedown.prevent
              @click="popoverOpen = false"
            >
              {{ t('product.search.collapse') }}
            </AppButton>
          </div>

          <ul
            v-if="liveSuggestions.length > 0"
            role="listbox"
            class="max-h-80 divide-y divide-(--border-color)/40 overflow-y-auto custom-scrollbar"
          >
            <li
              v-for="item in liveSuggestions"
              :key="`${item.type}:${item.id}`"
              role="option"
              class="flex items-center justify-between gap-2 px-3 py-1 transition-colors hover:bg-(--bg-hover)/70"
            >
              <AppButton
                type="button"
                variant="ghost"
                size="sm"
                :data-testid="`product-suggest-${item.type}`"
                class="min-w-0 flex-1 !h-auto min-h-10 !justify-start !gap-2.5 !rounded-lg !px-1.5 !py-1.5 text-left hover:!bg-transparent [&>span]:flex [&>span]:w-full [&>span]:min-w-0 [&>span]:items-center [&>span]:gap-2.5"
                @mousedown.prevent
                @click="handleSelectSuggestion(item)"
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
                    <span class="truncate text-xs font-medium text-(--text-main) sm:text-[13px]">
                      <template
                        v-for="(seg, sIdx) in getSuggestionSegments(item)"
                        :key="sIdx"
                      >
                        <mark
                          v-if="seg.highlighted"
                          class="bg-primary/15 rounded px-0.5 font-semibold text-(--text-main)"
                        >
                          {{ seg.text }}
                        </mark>
                        <span v-else>{{ seg.text }}</span>
                      </template>
                    </span>
                    <span
                      v-if="item.type === 'category'"
                      class="bg-primary/12 text-primary shrink-0 rounded-full px-1.5 py-0.5 text-[10px] leading-none font-medium"
                    >
                      {{ t('product.search.badgeCategory') }}
                    </span>
                    <span
                      v-else-if="item.type === 'brand'"
                      class="shrink-0 rounded-full border border-(--border-color) bg-(--bg-muted) px-1.5 py-0.5 text-[10px] leading-none font-medium text-(--text-secondary)"
                    >
                      {{ t('product.search.badgeBrand') }}
                    </span>
                    <span
                      v-else-if="item.matchKind === 'pinyin'"
                      class="bg-primary/12 text-primary shrink-0 rounded-full px-1.5 py-0.5 text-[10px] leading-none font-medium"
                    >
                      {{ t('product.search.badgePinyin') }}
                    </span>
                    <span
                      v-else-if="item.matchKind === 'code'"
                      class="bg-warning-bg text-warning-text shrink-0 rounded-full px-1.5 py-0.5 font-mono text-[10px] leading-none font-medium"
                    >
                      {{ t('product.search.badgeCode') }}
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
                  v-if="item.type === 'product' && item.price"
                  class="shrink-0 font-mono text-xs font-semibold text-(--text-main)"
                >
                  {{ getCurrencySymbol(item.currency) }}{{ item.price }}
                </span>
                <span
                  v-else-if="typeof item.count === 'number' && item.count > 0"
                  class="shrink-0 font-mono text-[11px] text-(--text-muted)"
                >
                  {{ t('product.categoryTree.product_count', { count: item.count }) }}
                </span>
              </AppButton>

              <AppButton
                v-if="item.type === 'product'"
                type="button"
                variant="ghost"
                size="sm"
                class="!h-8 !w-8 shrink-0 !rounded-full !p-0 text-(--text-muted) hover:text-(--text-main)"
                :title="t('product.search.fillKeyword')"
                :aria-label="t('product.search.fillKeyword')"
                @mousedown.prevent
                @click="fillIntoInput(item.text)"
              >
                <AppIcon name="arrow-up-left" class="size-3.5" />
              </AppButton>
            </li>
          </ul>

          <div
            v-else-if="!suggestLoading"
            class="py-6 text-center text-xs text-(--text-muted)"
          >
            {{ t('product.search.liveEmpty', { query: effectiveQuery }) }}
          </div>

          <div class="border-t border-(--border-color)/60 bg-(--bg-muted)/30 p-1.5">
            <AppButton
              type="button"
              variant="ghost"
              size="sm"
              class="!h-9 w-full !justify-center gap-1.5 text-xs font-medium text-(--text-main)"
              @mousedown.prevent
              @click="handleSubmit"
            >
              <template #icon-left>
                <AppIcon name="magnifying-glass" class="size-3.5 text-(--text-muted)" />
              </template>
              <span>
                {{
                  suggestTotalMatched > 0
                    ? t('product.search.viewAllMatched', {
                        query: effectiveQuery,
                        count: suggestTotalMatched,
                      })
                    : t('product.search.viewAllQuery', { query: effectiveQuery })
                }}
              </span>
            </AppButton>
          </div>
        </div>
      </div>
    </Transition>
  </div>
</template>

<script setup>
import { computed, onActivated, onDeactivated, onMounted, onUnmounted, ref, watch } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useProducts } from '@/composables/useProducts';
import { CURRENCY_SYMBOLS } from '@/constants/currency';
import { buildHighlightSegmentsFromIndices, matchTextWithPinyin } from '../../../shared/utils/pinyin-match.js';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import SearchInput from '@/components/ui/SearchInput.vue';

const RECENT_STORAGE_KEY = 'kk_admin_product_recent_searches';

const props = defineProps({
  modelValue: { type: String, default: '' },
  activeFilterCount: { type: Number, default: 0 },
  visualSearchEnabled: { type: Boolean, default: false },
  visualActive: { type: Boolean, default: false },
});

const emit = defineEmits([
  'update:modelValue',
  'search',
  'open-filters',
  'open-visual',
  'select-category',
  'select-brand',
  'select-product',
]);

const { t } = useI18n();
const { suggestProducts } = useProducts();

const shellRef = ref(null);
const searchInputRef = ref(null);
const popoverOpen = ref(false);
const liveInputText = ref('');
const suggestLoading = ref(false);
const liveSuggestions = ref([]);
const suggestTotalMatched = ref(0);
const discoveryHotKeywords = ref([]);
const discoveryLoaded = ref(false);
const guessPage = ref(0);
const recentSearches = ref([]);

let suggestSeq = 0;
let suggestTimer = null;
let lastSubmittedQuery = null;
let lastSubmittedAt = 0;

const cancelPendingSuggest = () => {
  if (suggestTimer) {
    clearTimeout(suggestTimer);
    suggestTimer = null;
  }
  suggestSeq += 1;
  suggestLoading.value = false;
};

const markSubmittedSearch = (query) => {
  lastSubmittedQuery = String(query || '').trim();
  lastSubmittedAt = Date.now();
};

const effectiveQuery = computed(() =>
  String(liveInputText.value || props.modelValue || '').trim()
);
const hasEffectiveInput = computed(() => effectiveQuery.value.length > 0);

watch(
  () => props.modelValue,
  (val) => {
    const next = String(val || '');
    if (next !== liveInputText.value) {
      liveInputText.value = next;
    }
  },
  { immediate: true }
);

const visibleGuessKeywords = computed(() => {
  const pool = discoveryHotKeywords.value || [];
  if (pool.length === 0) return [];
  const pageSize = 6;
  const pageCount = Math.max(1, Math.ceil(pool.length / pageSize));
  const start = (guessPage.value % pageCount) * pageSize;
  return pool.slice(start, start + pageSize);
});

const getCurrencySymbol = (code) => CURRENCY_SYMBOLS[code] ?? CURRENCY_SYMBOLS.CNY;

const loadRecentSearches = () => {
  try {
    const raw = window.localStorage.getItem(RECENT_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    recentSearches.value = Array.isArray(parsed)
      ? parsed.map((v) => String(v || '').trim()).filter(Boolean).slice(0, 8)
      : [];
  } catch {
    recentSearches.value = [];
  }
};

const saveRecentSearch = (term) => {
  const cleaned = String(term || '').trim();
  if (!cleaned) return;
  const next = [cleaned, ...recentSearches.value.filter((item) => item !== cleaned)].slice(0, 8);
  recentSearches.value = next;
  try {
    window.localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // 忽略无痕模式或存储满
  }
};

const clearRecentSearches = () => {
  recentSearches.value = [];
  try {
    window.localStorage.removeItem(RECENT_STORAGE_KEY);
  } catch {
    // 忽略存储异常
  }
};

const loadDiscovery = async () => {
  if (discoveryLoaded.value || typeof suggestProducts !== 'function') return;
  try {
    const res = await suggestProducts('', 10);
    if (res?.success && res?.data?.discovery) {
      discoveryHotKeywords.value = Array.isArray(res.data.discovery.hotKeywords)
        ? res.data.discovery.hotKeywords
        : [];
      discoveryLoaded.value = true;
    }
  } catch {
    // 发现态加载失败静默降级，不阻塞搜索
  }
};

const fetchLiveSuggestions = async (queryText) => {
  const q = String(queryText || '').trim();
  if (!q || typeof suggestProducts !== 'function') {
    liveSuggestions.value = [];
    suggestTotalMatched.value = 0;
    suggestLoading.value = false;
    return;
  }
  const seq = ++suggestSeq;
  suggestLoading.value = true;
  try {
    const res = await suggestProducts(q, 10);
    if (seq !== suggestSeq) return;
    if (res?.success && res?.data) {
      liveSuggestions.value = Array.isArray(res.data.suggestions) ? res.data.suggestions : [];
      suggestTotalMatched.value = Number(res.data.totalMatched || 0);
    } else {
      liveSuggestions.value = [];
      suggestTotalMatched.value = 0;
    }
  } catch {
    if (seq !== suggestSeq) return;
    liveSuggestions.value = [];
    suggestTotalMatched.value = 0;
  } finally {
    if (seq === suggestSeq) {
      suggestLoading.value = false;
    }
  }
};

const scheduleSuggest = (queryText) => {
  if (suggestTimer) clearTimeout(suggestTimer);
  const q = String(queryText || '').trim();
  if (!q) {
    liveSuggestions.value = [];
    suggestTotalMatched.value = 0;
    suggestLoading.value = false;
    return;
  }
  suggestTimer = setTimeout(() => {
    fetchLiveSuggestions(q);
  }, 150);
};

const handleFocus = () => {
  popoverOpen.value = true;
  if (!effectiveQuery.value) {
    loadDiscovery();
  } else {
    scheduleSuggest(effectiveQuery.value);
  }
};

const handleModelUpdate = (val) => {
  liveInputText.value = val;
  emit('update:modelValue', val);
  popoverOpen.value = true;
  scheduleSuggest(val);
};

const handleLiveInput = (val) => {
  if (val === liveInputText.value) return;
  liveInputText.value = val;
  popoverOpen.value = true;
  scheduleSuggest(val);
};

const handleDebouncedSearch = (val) => {
  const normalized = String(val || '').trim();
  // 防重：点击提交按钮/清空/选择建议后的 500ms 内不再由滞后防抖回调重复派发相同搜索
  if (normalized === lastSubmittedQuery && Date.now() - lastSubmittedAt < 500) {
    return;
  }
  emit('update:modelValue', val);
  emit('search', val);
};

const handleSubmit = () => {
  const q = effectiveQuery.value;
  cancelPendingSuggest();
  if (q) saveRecentSearch(q);
  popoverOpen.value = false;
  markSubmittedSearch(q);
  emit('update:modelValue', q);
  emit('search', q);
};

const handleClear = () => {
  cancelPendingSuggest();
  liveInputText.value = '';
  liveSuggestions.value = [];
  suggestTotalMatched.value = 0;
  markSubmittedSearch('');
  emit('update:modelValue', '');
  emit('search', '');
};

const applyKeywordAndSearch = (term) => {
  cancelPendingSuggest();
  liveInputText.value = term;
  saveRecentSearch(term);
  popoverOpen.value = false;
  markSubmittedSearch(term);
  emit('update:modelValue', term);
  emit('search', term);
};

const fillIntoInput = (text) => {
  liveInputText.value = text;
  emit('update:modelValue', text);
  popoverOpen.value = true;
  scheduleSuggest(text);
  searchInputRef.value?.focus?.();
};

const applyDiscoveryItem = (item) => {
  popoverOpen.value = false;
  if (item.kind === 'category') {
    emit('select-category', { name: item.text, parentName: item.parentName || '' });
    return;
  }
  if (item.kind === 'brand') {
    emit('select-brand', item.text);
    return;
  }
  applyKeywordAndSearch(item.text);
};

const handleSelectSuggestion = (item) => {
  cancelPendingSuggest();
  popoverOpen.value = false;
  if (item.type === 'category') {
    liveInputText.value = '';
    markSubmittedSearch('');
    emit('update:modelValue', '');
    emit('select-category', {
      id: item.categoryId || null,
      name: item.value || item.text,
      parentName: item.parentName || '',
    });
    return;
  }
  if (item.type === 'brand') {
    liveInputText.value = '';
    markSubmittedSearch('');
    emit('update:modelValue', '');
    emit('select-brand', item.value || item.text);
    return;
  }
  if (item.type === 'product') {
    saveRecentSearch(effectiveQuery.value || item.text);
    emit('select-product', item);
  }
};

const rotateGuessPage = () => {
  guessPage.value += 1;
};

const handleOpenFilterDrawer = () => {
  popoverOpen.value = false;
  emit('open-filters');
};

const handleOpenVisual = () => {
  popoverOpen.value = false;
  emit('open-visual');
};

const getSuggestionSegments = (item) => {
  const source = String(item?.text || '');
  if (!source) return [];
  if (Array.isArray(item?.matchIndices) && item.matchIndices.length > 0) {
    return buildHighlightSegmentsFromIndices(source, item.matchIndices);
  }
  const hit = matchTextWithPinyin(source, effectiveQuery.value);
  if (hit.matched && hit.indices.length > 0) {
    return buildHighlightSegmentsFromIndices(source, hit.indices);
  }
  return [{ text: source, highlighted: false }];
};

const formatSuggestionSubtext = (item) => {
  if (item.type === 'category') {
    return item.parentName || t('product.search.categoryRootHint');
  }
  if (item.type === 'brand') {
    return t('product.search.brandHint');
  }
  const parts = [item.brand, item.matchedCode || item.spu || item.sku, item.category].filter(Boolean);
  return parts.join(' · ');
};

const handleOutsideClick = (event) => {
  if (shellRef.value && !shellRef.value.contains(event.target)) {
    popoverOpen.value = false;
  }
};

const handleEscapeKey = (event) => {
  if (event.key === 'Escape' && popoverOpen.value) {
    popoverOpen.value = false;
  }
};

let listenersBound = false;

const bindDocumentListeners = () => {
  if (listenersBound) return;
  document.addEventListener('click', handleOutsideClick);
  document.addEventListener('keydown', handleEscapeKey);
  listenersBound = true;
};

const unbindDocumentListeners = () => {
  if (!listenersBound) return;
  document.removeEventListener('click', handleOutsideClick);
  document.removeEventListener('keydown', handleEscapeKey);
  listenersBound = false;
};

onMounted(() => {
  loadRecentSearches();
  bindDocumentListeners();
});

onActivated(() => {
  bindDocumentListeners();
});

onDeactivated(() => {
  cancelPendingSuggest();
  popoverOpen.value = false;
  unbindDocumentListeners();
});

onUnmounted(() => {
  cancelPendingSuggest();
  unbindDocumentListeners();
});
</script>
