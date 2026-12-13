<template>
  <div data-testid="search-discovery-panel" class="space-y-5 pt-1">
    <!-- 2.0 拍照 / 传图找同款（按开关显隐，不污染未开启环境；从选品页相机直达时高亮引导） -->
    <section
      v-if="visualSearchEnabled"
      data-testid="search-visual-discovery-card"
      class="rounded-2xl border bg-(--bg-card) p-3.5 transition-shadow sm:p-4"
      :class="highlightVisualEntry ? 'ring-2 ring-(--sales-gold-border) ring-offset-2 ring-offset-(--bg-page)' : ''"
      style="border-color: var(--sales-gold-border); box-shadow: var(--shadow-card)"
    >
      <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div class="flex min-w-0 items-start gap-3">
          <div
            class="flex size-10 shrink-0 items-center justify-center rounded-xl border"
            style="
              background-color: var(--sales-gold-soft);
              color: var(--sales-gold-deep);
              border-color: var(--sales-gold-border);
            "
          >
            <AppIcon name="camera" class="size-5" />
          </div>
          <div class="min-w-0">
            <h2 class="text-sm font-semibold text-(--text-main)">
              {{ t('sales.visualSearch.discoveryTitle', '拍照 / 传图找同款') }}
            </h2>
            <p class="mt-0.5 text-xs leading-relaxed text-(--text-secondary)">
              {{
                t(
                  'sales.visualSearch.discoveryDesc',
                  '拍摄实物器皿或上传截图，自动框选去背景并精准匹配相似款'
                )
              }}
            </p>
          </div>
        </div>

        <div class="flex shrink-0 items-center gap-2">
          <AppButton
            ref="takePhotoBtnRef"
            variant="primary"
            size="sm"
            data-testid="visual-take-photo-btn"
            class="sales-spring-press min-h-11 flex-1 !rounded-full px-3.5 text-xs font-medium sm:flex-none"
            @click="emit('open-visual-picker', { capture: 'environment' })"
          >
            <template #icon-left>
              <AppIcon name="camera" class="size-4" />
            </template>
            {{ t('sales.visualSearch.takePhotoBtn', '拍照识款') }}
          </AppButton>
          <AppButton
            variant="surface"
            size="sm"
            data-testid="visual-choose-album-btn"
            class="sales-spring-press min-h-11 flex-1 !rounded-full !border-(--border-color) px-3.5 text-xs font-medium sm:flex-none"
            @click="emit('open-visual-picker', { capture: undefined })"
          >
            <template #icon-left>
              <AppIcon name="photo" class="size-4" />
            </template>
            {{ t('sales.visualSearch.chooseAlbumBtn', '相册选图') }}
          </AppButton>
        </div>
      </div>
    </section>

    <!-- 2.1 历史搜索（右上角一键删除 + 超过 6 条可折叠展开） -->
    <section
      v-if="recentSearches.length > 0"
      data-testid="search-recent-section"
      class="space-y-2.5"
    >
      <div class="flex items-center justify-between gap-2">
        <h2 class="text-sm font-semibold text-(--text-main)">
          {{ t('sales.search.recentTitle', '历史搜索') }}
        </h2>
        <AppButton
          variant="ghost"
          size="sm"
          data-testid="search-clear-recent"
          :aria-label="t('sales.search.clearRecent', '清空历史')"
          class="!size-11 min-h-11 min-w-11 !rounded-full !p-0 text-(--text-muted) hover:text-(--text-main)"
          @click="emit('clear-recent')"
        >
          <template #icon-left>
            <AppIcon name="trash" class="size-4" />
          </template>
        </AppButton>
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <SalesFilterChip
          v-for="term in visibleRecentSearches"
          :key="`recent-${term}`"
          :label="term"
          size="sm"
          class="!bg-(--bg-muted)/75"
          @click="emit('apply-tag', term)"
        />
        <AppButton
          v-if="recentSearches.length > 6"
          variant="surface"
          size="sm"
          :aria-label="
            recentExpanded
              ? t('sales.search.collapseRecent', '收起历史')
              : t('sales.search.expandRecent', '展开更多历史')
          "
          class="relative !size-9 min-h-9 min-w-9 !rounded-full !border-(--border-color) !p-0 text-(--text-muted) after:absolute after:-inset-1 after:content-['']"
          @click="emit('toggle-recent-expand')"
        >
          <template #icon-left>
            <AppIcon
              name="chevron-down"
              class="size-3.5 transition-transform duration-200"
              :class="recentExpanded ? 'rotate-180' : ''"
            />
          </template>
        </AppButton>
      </div>
    </section>

    <!-- 2.2 猜你想搜（2 列清爽排版 + 换一批 + 隐藏开关） -->
    <section
      v-if="guessPool.length > 0"
      data-testid="search-guess-section"
      class="space-y-2.5"
    >
      <div class="flex items-center justify-between gap-2">
        <div class="flex min-w-0 items-baseline gap-2">
          <h2 class="shrink-0 text-sm font-semibold text-(--text-main)">
            {{ t('sales.search.guessTitle', '猜你想搜') }}
          </h2>
          <span class="truncate text-[11px] font-medium" style="color: var(--sales-gold-deep)">
            {{ t('sales.search.guessSubtitle', '在售热搜与高频品类') }}
          </span>
        </div>

        <div class="flex shrink-0 items-center gap-0.5">
          <AppButton
            v-if="!guessHidden && guessPool.length > 8"
            variant="ghost"
            size="sm"
            data-testid="search-refresh-guess"
            :aria-label="t('sales.search.refreshGuess', '换一批')"
            class="!size-11 min-h-11 min-w-11 !rounded-full !p-0 text-(--text-muted) hover:text-(--text-main)"
            @click="emit('rotate-guess')"
          >
            <template #icon-left>
              <AppIcon name="arrow-path" class="size-4" />
            </template>
          </AppButton>
          <AppButton
            variant="ghost"
            size="sm"
            data-testid="search-toggle-guess-visibility"
            :aria-label="
              guessHidden
                ? t('sales.search.showGuess', '显示推荐')
                : t('sales.search.hideGuess', '隐藏推荐')
            "
            class="!size-11 min-h-11 min-w-11 !rounded-full !p-0 text-(--text-muted) hover:text-(--text-main)"
            @click="emit('toggle-guess-visibility')"
          >
            <template #icon-left>
              <AppIcon :name="guessHidden ? 'eye-slash' : 'eye'" class="size-4" />
            </template>
          </AppButton>
        </div>
      </div>

      <p
        v-if="guessHidden"
        data-testid="search-guess-hidden-hint"
        class="rounded-xl border border-(--border-subtle) bg-(--bg-card) px-3.5 py-3 text-center text-xs text-(--text-muted)"
      >
        {{ t('sales.search.guessHiddenHint', '已隐藏「猜你想搜」，点击右侧图标可重新展开') }}
      </p>

      <div v-else class="grid grid-cols-2 gap-x-3 gap-y-1">
        <AppButton
          v-for="item in visibleGuessKeywords"
          :key="`guess-${item.kind}-${item.text}`"
          variant="ghost"
          size="sm"
          data-testid="search-guess-item"
          class="!h-auto min-h-11 w-full !justify-start !rounded-lg !px-1.5 !py-2 text-left !text-[13px] font-normal text-(--text-main) hover:!bg-(--bg-hover)/70 [&>span]:flex [&>span]:w-full [&>span]:min-w-0 [&>span]:items-center [&>span]:gap-1.5"
          @click="emit('apply-discovery-keyword', item)"
        >
          <span class="truncate">{{ item.text }}</span>
          <span
            v-if="item.kind === 'category' && item.count"
            class="sales-editorial-mono shrink-0 text-[10px] text-(--text-muted)"
          >
            {{ item.count }}
          </span>
        </AppButton>
      </div>
    </section>

    <!-- 2.3 按品类速查 + 在售热选图鉴 -->
    <section
      v-if="categories.length > 0 || featuredProducts.length > 0"
      data-testid="search-featured-section"
      class="space-y-3 rounded-2xl border border-(--border-color) bg-(--bg-card) p-3.5 sm:p-4"
      style="box-shadow: var(--shadow-card)"
    >
      <div class="flex items-center justify-between gap-2">
        <div class="flex items-center gap-1.5">
          <AppIcon name="sparkles" class="size-4" style="color: var(--sales-gold-deep)" />
          <h2 class="sales-editorial-serif text-base font-medium text-(--text-main)">
            {{ t('sales.search.featuredTitle', '在售热选图鉴') }}
          </h2>
        </div>
        <AppButton
          variant="link"
          size="sm"
          data-testid="search-browse-all-btn"
          class="!min-h-11 !px-1 !text-xs text-(--text-secondary) hover:text-(--text-main)"
          @click="emit('browse-all')"
        >
          {{ t('sales.catalog.browseAll', '浏览全部在售') }}
        </AppButton>
      </div>

      <!-- 6 大在售一级品类一键直达条 -->
      <div
        v-if="categories.length > 0"
        v-scroll-fade-x
        class="sales-editorial-scrollbar-none sales-scroll-fade-x -mx-1 flex items-center gap-1.5 overflow-x-auto px-1 py-0.5"
      >
        <SalesFilterChip
          v-for="cat in categories"
          :key="cat.id || cat.name"
          :label="cat.name"
          :count="cat.count || null"
          size="sm"
          @click="emit('select-category', cat.name)"
        />
      </div>

      <!-- 3 列在售热选精选单品缩略图卡 -->
      <div
        v-if="featuredProducts.length > 0"
        class="grid grid-cols-3 gap-2 sm:grid-cols-6 sm:gap-2.5"
      >
        <article
          v-for="(item, idx) in featuredProducts"
          :key="item.id"
          role="button"
          tabindex="0"
          data-testid="search-featured-card"
          :aria-label="item.name"
          class="group flex cursor-pointer flex-col overflow-hidden rounded-lg border border-(--border-subtle) bg-(--bg-page) transition-colors hover:border-(--border-hover) focus-visible:ring-2 focus-visible:ring-(--sales-focus-ring) focus:outline-none"
          @click="emit('select-product', item)"
          @keydown.enter.prevent="emit('select-product', item)"
          @keydown.space.prevent="emit('select-product', item)"
        >
          <div class="relative aspect-square w-full overflow-hidden bg-(--bg-card)">
            <img
              v-if="item.primaryImage"
              :src="resolveSalesImageUrl(item.primaryImage)"
              :alt="item.name"
              loading="lazy"
              decoding="async"
              class="size-full object-contain transition-transform duration-300 group-hover:scale-[1.04]"
            />
            <div v-else class="flex size-full items-center justify-center text-(--text-muted)">
              <AppIcon name="photo" class="size-6 opacity-40" />
            </div>
            <span
              class="sales-editorial-mono absolute top-1.5 left-1.5 rounded-full border px-1.5 py-0.5 text-[9px] leading-none font-semibold backdrop-blur-sm"
              style="
                background-color: var(--sales-gold-soft);
                color: var(--sales-gold-deep);
                border-color: var(--sales-gold-border);
              "
            >
              #{{ idx + 1 }}
            </span>
          </div>
          <div class="space-y-0.5 p-2">
            <p class="line-clamp-1 text-[11px] font-medium text-(--text-main)">
              {{ item.name }}
            </p>
            <p
              v-if="formatCompactPrice(item.price, item.currency)"
              class="sales-editorial-mono text-[11px] font-semibold text-(--text-secondary)"
            >
              {{ formatCompactPrice(item.price, item.currency) }}
            </p>
          </div>
        </article>
      </div>
    </section>
  </div>
</template>

<script setup>
import { computed, nextTick, ref, watch } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { vScrollFadeX } from '@/composables/sales/useHorizontalScrollFade';
import { formatEditorialPrice, resolveSalesImageUrl } from '@/utils/sales-editorial';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import SalesFilterChip from '@/design-system/composed/sales/SalesFilterChip.vue';

const props = defineProps({
  visualSearchEnabled: { type: Boolean, default: false },
  highlightVisualEntry: { type: Boolean, default: false },
  recentSearches: { type: Array, default: () => [] },
  recentExpanded: { type: Boolean, default: false },
  guessPool: { type: Array, default: () => [] },
  guessHidden: { type: Boolean, default: false },
  visibleGuessKeywords: { type: Array, default: () => [] },
  categories: { type: Array, default: () => [] },
  featuredProducts: { type: Array, default: () => [] },
});

const emit = defineEmits([
  'open-visual-picker',
  'clear-recent',
  'toggle-recent-expand',
  'apply-tag',
  'rotate-guess',
  'toggle-guess-visibility',
  'apply-discovery-keyword',
  'browse-all',
  'select-category',
  'select-product',
]);

const { t, locale } = useI18n();
const takePhotoBtnRef = ref(null);

const visibleRecentSearches = computed(() =>
  props.recentExpanded ? props.recentSearches : props.recentSearches.slice(0, 6)
);

const formatCompactPrice = (price, currency = 'CNY') => {
  const formatted = formatEditorialPrice(price, currency, locale?.value || 'zh-CN');
  return formatted ? formatted.fullText : '';
};

watch(
  () => [props.highlightVisualEntry, props.visualSearchEnabled],
  ([highlight, enabled]) => {
    if (!highlight || !enabled) return;
    nextTick(() => {
      const btnEl = takePhotoBtnRef.value?.$el || takePhotoBtnRef.value;
      btnEl?.focus?.();
    });
  },
  { immediate: true }
);
</script>
