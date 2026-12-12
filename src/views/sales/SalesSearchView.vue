<template>
  <div
    class="space-y-3.5"
    :data-sales-keepalive-restored="keepAliveRestored ? 'true' : undefined"
  >
    <!-- Sticky Focused Search Header (独立搜索页：返回 + 自动聚焦随输随搜含拼音输入态 + 搜索按钮 / 预订袋) -->
    <SalesStickyHeader :stuck="isScrolled" :loading="isRefetching">
      <template #left>
        <AppButton
          variant="ghost"
          size="sm"
          :aria-label="t('common.back')"
          class="sales-spring-press !size-10 min-h-10 min-w-10 shrink-0 !rounded-full !p-0 text-(--text-main)"
          @click="navigateSalesWithMotion(router, '/sales', 'backward')"
        >
          <template #icon-left>
            <AppIcon name="chevron-left" class="size-5" />
          </template>
        </AppButton>
      </template>

      <form
        role="search"
        class="flex min-w-0 flex-1 items-center gap-2"
        @submit.prevent="handleExplicitSubmit"
      >
        <div class="min-w-0 flex-1">
          <SearchInput
            ref="searchInputRef"
            v-model="keyword"
            :live-composition="true"
            :debounce="180"
            :placeholder="t('sales.search.placeholder', '搜索品名、拼音首字母、品牌或款号')"
            :input-class="
              keyword
                ? '!h-10 !rounded-full !border-(--border-hover) !bg-(--bg-card) !pr-10 !pl-9 placeholder:text-[13px] sm:placeholder:text-sm'
                : '!h-10 !rounded-full !border-(--border-hover) !bg-(--bg-card) !pr-4 !pl-9 placeholder:text-[13px] sm:placeholder:text-sm'
            "
            @live-input="handleLiveInput"
            @search="handleRealtimeSearch"
            @submit="handleExplicitSubmit"
            @clear="handleClearKeyword"
            @focus="handleSearchFocus"
            @blur="handleSearchBlur"
          />
        </div>

        <AppButton
          v-if="visualSearchEnabled"
          type="button"
          variant="surface"
          size="sm"
          data-testid="search-visual-trigger"
          :aria-label="t('sales.visualSearch.triggerAria', '拍照或以图搜图')"
          :title="t('sales.visualSearch.triggerLabel', '拍照识款')"
          class="sales-spring-press !size-10 min-h-10 min-w-10 shrink-0 !rounded-full !border-(--border-hover) !p-0"
          :class="
            activeVisualMode
              ? '!border-(--sales-gold-border) !bg-(--sales-gold-soft) text-(--sales-gold-deep)'
              : 'text-(--text-main)'
          "
          @click="openVisualFilePicker()"
        >
          <template #icon-left>
            <AppIcon name="camera" class="size-[18px]" />
          </template>
        </AppButton>

        <AppButton
          v-if="showHeaderSubmitButton"
          type="submit"
          variant="primary"
          size="sm"
          data-testid="search-submit-btn"
          class="sales-spring-press !h-10 shrink-0 !rounded-full px-4 text-xs font-medium"
        >
          {{ t('sales.search.submit', '搜索') }}
        </AppButton>
      </form>

      <template #right>
        <AppButton
          v-if="!showHeaderSubmitButton"
          variant="ghost"
          size="sm"
          data-sales-bag-target="true"
          :aria-label="t('sales.bag.title', '预订袋')"
          class="sales-spring-press relative !size-10 min-h-10 min-w-10 shrink-0 !rounded-full !p-0 text-(--text-main)"
          :class="{ 'kk-bag-catching': bagCatching }"
          @click="openPreorderBag"
        >
          <template #icon-left>
            <AppIcon name="shopping-bag" class="size-5" />
          </template>
          <template #default>
            <InteractiveBadge
              :count="displayBagTotalQty"
              :pulse="bagCatchPulse"
              class="pointer-events-none absolute top-0.5 right-0.5"
            />
          </template>
        </AppButton>
      </template>
    </SalesStickyHeader>

    <!-- ================================================================ -->
    <!-- 状态 1：实时输入 / 拼音 IME 联想候选区（参考图 4，随敲随出、高亮中文） -->
    <!-- ================================================================ -->
    <Transition name="sales-fade">
      <section
        v-if="showLiveSuggestions"
        data-testid="search-live-suggestions"
        aria-label="Live search suggestions"
        class="overflow-hidden rounded-xl border border-(--border-color) bg-(--bg-card)"
        style="box-shadow: var(--shadow-card)"
      >
        <div
          class="flex items-center justify-between gap-2 border-b border-(--border-subtle) bg-(--bg-muted)/55 px-3.5 py-2 text-[11px]"
        >
          <span class="inline-flex items-center gap-1.5 font-medium text-(--text-secondary)">
            <span
              v-if="suggestLoading"
              class="kk-rhythm-bars scale-90"
              aria-hidden="true"
            >
              <span />
              <span />
              <span />
            </span>
            <AppIcon
              v-else
              name="sparkles"
              class="size-3.5"
              style="color: var(--sales-gold-deep)"
            />
            <span v-if="suggestLoading">
              {{ t('sales.search.liveSuggestLoading', '实时匹配中...') }}
            </span>
            <span v-else>
              {{ t('sales.search.liveSuggestHeader', { count: suggestTotalMatched }) }}
            </span>
          </span>
          <AppButton
            variant="link"
            size="sm"
            data-testid="search-dismiss-suggestions"
            class="!min-h-7 !px-1 !text-[11px] text-(--text-muted) hover:text-(--text-main)"
            @click="dismissSuggestions"
          >
            {{ t('sales.filter.collapse', '收起') }}
          </AppButton>
        </div>

        <ul
          v-if="liveSuggestions.length > 0"
          role="listbox"
          class="divide-y divide-(--border-subtle)"
        >
          <li
            v-for="item in liveSuggestions"
            :key="`${item.type}:${item.id}`"
            role="option"
            class="flex items-center justify-between gap-2 px-3 py-1 transition-colors hover:bg-(--bg-hover)/65"
          >
            <AppButton
              variant="ghost"
              size="sm"
              :data-testid="`suggest-item-${item.type}`"
              class="min-w-0 flex-1 !justify-start !gap-2.5 !rounded-lg !px-1 !py-2 !h-auto min-h-11 text-left hover:!bg-transparent [&>span]:flex [&>span]:w-full [&>span]:min-w-0 [&>span]:items-center [&>span]:gap-2.5"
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
                  <span class="truncate text-[13.5px] font-medium text-(--text-main)">
                    <template
                      v-for="(seg, sIdx) in getSuggestionSegments(item)"
                      :key="sIdx"
                    >
                      <mark v-if="seg.highlighted" class="sales-editorial-mark">
                        {{ seg.text }}
                      </mark>
                      <span v-else>{{ seg.text }}</span>
                    </template>
                  </span>
                  <span
                    v-if="item.type === 'category'"
                    class="shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] leading-none font-medium"
                    style="
                      background-color: var(--sales-gold-soft);
                      color: var(--sales-gold-deep);
                      border-color: var(--sales-gold-border);
                    "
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
                    class="shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] leading-none font-medium"
                    style="
                      background-color: var(--sales-gold-soft);
                      color: var(--sales-gold-deep);
                      border-color: var(--sales-gold-border);
                    "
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

            <!-- 尾随箭头：将候选词填入搜索框继续精准筛选（参考图 4 移动端搜索联想交互） -->
            <AppButton
              v-if="item.type === 'product'"
              variant="ghost"
              size="sm"
              :aria-label="t('sales.search.fillKeywordAria', { text: item.text })"
              class="!size-9 min-h-9 min-w-9 shrink-0 !rounded-full !p-0 text-(--text-muted) hover:text-(--text-main)"
              @mousedown.prevent
              @click="fillSuggestionIntoSearch(item.text)"
            >
              <template #icon-left>
                <AppIcon name="arrow-up-left" class="size-3.5" />
              </template>
            </AppButton>
          </li>
        </ul>

        <!-- 底部直达全部结果行 -->
        <div class="border-t border-(--border-subtle) bg-(--bg-page)/60 px-3 py-1">
          <AppButton
            variant="ghost"
            size="sm"
            data-testid="suggest-view-all-btn"
            class="w-full !justify-center !gap-1.5 !min-h-10 !text-xs font-medium text-(--text-main)"
            @mousedown.prevent
            @click="commitAndDismissSuggestions"
          >
            <template #icon-left>
              <AppIcon name="magnifying-glass" class="size-3.5 text-(--text-muted)" />
            </template>
            <span>
              {{
                suggestTotalMatched > 0
                  ? t('sales.search.liveSuggestSearchAll', {
                      query: effectiveQuery,
                      count: suggestTotalMatched,
                    })
                  : t('sales.search.liveSuggestSearchKeyword', { query: effectiveQuery })
              }}
            </span>
          </AppButton>
        </div>
      </section>
    </Transition>

    <!-- ================================================================ -->
    <!-- 状态 2：独立搜索发现态（参考图 3：拍照识款入口 + 历史搜索 + 猜你想搜 + 品类热选）  -->
    <!-- ================================================================ -->
    <div v-if="isDiscoveryMode" data-testid="search-discovery-panel" class="space-y-5 pt-1">
      <!-- 2.0 拍照 / 传图找同款（按开关显隐，不污染未开启环境） -->
      <section
        v-if="visualSearchEnabled"
        data-testid="search-visual-discovery-card"
        class="rounded-2xl border bg-(--bg-card) p-3.5 sm:p-4"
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
              variant="primary"
              size="sm"
              data-testid="visual-take-photo-btn"
              class="sales-spring-press min-h-10 flex-1 !rounded-full px-3.5 text-xs font-medium sm:flex-none"
              @click="openVisualFilePicker({ capture: 'environment' })"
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
              class="sales-spring-press min-h-10 flex-1 !rounded-full !border-(--border-color) px-3.5 text-xs font-medium sm:flex-none"
              @click="openVisualFilePicker({ capture: undefined })"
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
            class="!size-9 min-h-9 min-w-9 !rounded-full !p-0 text-(--text-muted) hover:text-(--text-main)"
            @click="clearRecentSearches"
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
            @click="applySuggestionTag(term)"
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
            class="!size-8 min-h-8 min-w-8 !rounded-full !border-(--border-color) !p-0 text-(--text-muted)"
            @click="recentExpanded = !recentExpanded"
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

      <!-- 2.2 猜你想搜（2 列清爽排版 + 换一批 + 隐藏开关，驱动自真实在售库） -->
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
            <span
              class="truncate text-[11px] font-medium"
              style="color: var(--sales-gold-deep)"
            >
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
              class="!size-9 min-h-9 min-w-9 !rounded-full !p-0 text-(--text-muted) hover:text-(--text-main)"
              @click="rotateGuessPage"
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
              class="!size-9 min-h-9 min-w-9 !rounded-full !p-0 text-(--text-muted) hover:text-(--text-main)"
              @click="toggleGuessVisibility"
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
            class="!h-auto min-h-9 w-full !justify-start !rounded-lg !px-1.5 !py-1.5 text-left !text-[13px] font-normal text-(--text-main) hover:!bg-(--bg-hover)/70 [&>span]:flex [&>span]:w-full [&>span]:min-w-0 [&>span]:items-center [&>span]:gap-1.5"
            @click="applyDiscoveryKeyword(item)"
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

      <!-- 2.3 按品类速查 + 在售热选图鉴（参考图 3 下半区 3 列热选卡片，Editorial Ivory 质感） -->
      <section
        v-if="discoveryCategories.length > 0 || discoveryFeaturedProducts.length > 0"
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
            class="!min-h-9 !px-1 !text-xs text-(--text-secondary) hover:text-(--text-main)"
            @click="enterBrowseAllMode"
          >
            {{ t('sales.catalog.browseAll', '浏览全部在售') }}
          </AppButton>
        </div>

        <!-- 6 大在售一级品类一键直达条 -->
        <div
          v-if="discoveryCategories.length > 0"
          v-scroll-fade-x
          class="sales-editorial-scrollbar-none sales-scroll-fade-x -mx-1 flex items-center gap-1.5 overflow-x-auto px-1 py-0.5"
        >
          <SalesFilterChip
            v-for="cat in discoveryCategories"
            :key="cat.id || cat.name"
            :label="cat.name"
            :count="cat.count || null"
            size="sm"
            @click="selectDiscoveryCategory(cat.name)"
          />
        </div>

        <!-- 3 列在售热选精选单品缩略图卡 -->
        <div
          v-if="discoveryFeaturedProducts.length > 0"
          class="grid grid-cols-3 gap-2 sm:grid-cols-6 sm:gap-2.5"
        >
          <article
            v-for="(item, idx) in discoveryFeaturedProducts"
            :key="item.id"
            role="button"
            tabindex="0"
            data-testid="search-featured-card"
            :aria-label="item.name"
            class="group flex cursor-pointer flex-col overflow-hidden rounded-lg border border-(--border-subtle) bg-(--bg-page) transition-colors hover:border-(--border-hover) focus-visible:ring-2 focus-visible:ring-(--sales-focus-ring) focus:outline-none"
            @click="openProductDetail(item)"
            @keydown.enter.prevent="openProductDetail(item)"
            @keydown.space.prevent="openProductDetail(item)"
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
              <div
                v-else
                class="flex size-full items-center justify-center text-(--text-muted)"
              >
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

    <!-- ================================================================ -->
    <!-- 状态 3：搜索结果态（含文本/筛选结果与以图搜图结果 + 二次筛选联动）  -->
    <!-- ================================================================ -->
    <template v-else>
      <!-- 以图搜图顶部缩略图与快捷操作条 -->
      <section
        v-if="activeVisualMode"
        data-testid="visual-search-banner"
        class="flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border bg-(--bg-card) p-3"
        style="border-color: var(--sales-gold-border); box-shadow: var(--shadow-card)"
      >
        <div class="flex min-w-0 items-center gap-3">
          <div
            class="relative size-12 shrink-0 overflow-hidden rounded-lg border border-(--border-subtle) bg-(--bg-page)"
          >
            <img
              v-if="activeVisualPreviewUrl"
              :src="activeVisualPreviewUrl"
              :alt="t('sales.visualSearch.cropPreviewAlt', '待识别商品预览')"
              class="size-full object-cover"
            />
            <div v-else class="flex size-full items-center justify-center text-(--text-muted)">
              <AppIcon name="camera" class="size-5 opacity-60" />
            </div>
            <!-- 以图搜图识别中：香槟金光学扫描光幕 + 取景角标 -->
            <div
              v-if="visualLoading"
              data-testid="visual-optical-scanner"
              aria-hidden="true"
              class="pointer-events-none absolute inset-0"
            >
              <div class="sales-visual-scan-beam" />
              <div class="sales-visual-reticle">
                <span
                  class="absolute top-0 left-0 size-2.5 border-t-2 border-l-2"
                  style="border-color: var(--sales-gold)"
                />
                <span
                  class="absolute top-0 right-0 size-2.5 border-t-2 border-r-2"
                  style="border-color: var(--sales-gold)"
                />
                <span
                  class="absolute bottom-0 left-0 size-2.5 border-b-2 border-l-2"
                  style="border-color: var(--sales-gold)"
                />
                <span
                  class="absolute right-0 bottom-0 size-2.5 border-r-2 border-b-2"
                  style="border-color: var(--sales-gold)"
                />
              </div>
            </div>
          </div>

          <div class="min-w-0">
            <div class="flex flex-wrap items-center gap-1.5">
              <span class="text-xs font-semibold text-(--text-main)">
                {{ t('sales.visualSearch.activeBannerTitle', '以图搜图结果') }}
              </span>
              <span
                v-if="visualLoading"
                class="kk-rhythm-bars scale-90"
                aria-hidden="true"
              >
                <span />
                <span />
                <span />
              </span>
              <span
                v-else-if="visualMeta?.cacheHit"
                data-testid="visual-cache-hit-badge"
                class="rounded-full border px-1.5 py-0.5 text-[10px] leading-none font-medium"
                style="
                  background-color: var(--sales-gold-soft);
                  color: var(--sales-gold-deep);
                  border-color: var(--sales-gold-border);
                "
              >
                {{ t('sales.visualSearch.cacheHitTag', '秒级缓存命中') }}
              </span>
            </div>
            <p class="mt-0.5 truncate text-[11px] text-(--text-secondary)">
              {{
                visualLoading
                  ? t('loadingStage.visualScanning', '正在解析廓形与材质特征…')
                  : t('sales.visualSearch.activeBannerSub', { count: displayedTotal })
              }}
            </p>
          </div>
        </div>

        <div class="flex shrink-0 items-center gap-1.5">
          <AppButton
            v-if="activeVisualSourceFile"
            variant="surface"
            size="sm"
            data-testid="visual-recrop-btn"
            class="!h-8 !rounded-full !border-(--border-color) px-2.5 text-[11px]"
            @click="reopenVisualCropModal"
          >
            {{ t('sales.visualSearch.recropBtn', '重框选') }}
          </AppButton>
          <AppButton
            variant="surface"
            size="sm"
            data-testid="visual-change-btn"
            class="!h-8 !rounded-full !border-(--border-color) px-2.5 text-[11px]"
            @click="openVisualFilePicker()"
          >
            {{ t('sales.visualSearch.changePhotoBtn', '换图') }}
          </AppButton>
          <AppButton
            variant="ghost"
            size="sm"
            data-testid="visual-exit-btn"
            class="!h-8 !rounded-full px-2 text-[11px] text-(--text-muted) hover:text-(--text-main)"
            @click="exitVisualSearchMode()"
          >
            {{ t('sales.visualSearch.exitVisualBtn', '退出图搜') }}
          </AppButton>
        </div>
      </section>

      <!-- 结果态顶部整合控台（综合 ▾ 下拉排序 + 快捷筛选 + 网格/列表切换 + 漏斗筛选） -->
      <div class="relative z-20 space-y-2">
        <div
          data-testid="search-control-bar"
          class="flex items-center justify-between gap-2 border-y border-(--border-color) py-1"
        >
          <!-- 左侧：综合 ▾ 排序下拉触发器 + 快捷状态胶囊 -->
          <div class="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto sales-editorial-scrollbar-none">
            <AppButton
              v-if="!activeVisualMode"
              ref="sortTriggerRef"
              variant="ghost"
              size="sm"
              data-testid="search-sort-dropdown-trigger"
              aria-haspopup="menu"
              :aria-expanded="sortMenuOpen ? 'true' : 'false'"
              class="!h-10 shrink-0 !gap-1 !rounded-full !px-2.5 text-xs font-semibold text-(--text-main)"
              :class="sortMenuOpen ? '!bg-(--bg-muted)' : ''"
              @click="toggleSortMenu"
              @keydown="handleSortTriggerKeydown"
            >
              <span>{{ activeSortShortLabel }}</span>
              <template #icon-right>
                <AppIcon
                  name="chevron-down"
                  class="size-3.5 transition-transform duration-150"
                  :class="sortMenuOpen ? 'rotate-180' : ''"
                />
              </template>
            </AppButton>

            <AppButton
              variant="ghost"
              size="sm"
              data-testid="search-quick-instock"
              class="!h-9 shrink-0 !rounded-full !px-2.5 text-xs transition-colors"
              :class="
                filters.stockState === 'in_stock'
                  ? '!bg-(--sales-gold-soft) font-semibold text-(--sales-gold-deep)'
                  : 'font-normal text-(--text-secondary) hover:text-(--text-main)'
              "
              @click="toggleQuickInStock"
            >
              {{ t('sales.filter.inStockOnly', '仅看现货') }}
            </AppButton>

            <AppButton
              v-if="!activeVisualMode"
              variant="ghost"
              size="sm"
              data-testid="search-quick-stock-sort"
              class="!h-9 shrink-0 !rounded-full !px-2.5 text-xs transition-colors"
              :class="
                filters.sortBy === 'stock'
                  ? '!bg-(--bg-muted) font-semibold text-(--text-main)'
                  : 'font-normal text-(--text-secondary) hover:text-(--text-main)'
              "
              @click="selectSortOption({ sortBy: 'stock', sortOrder: 'desc' })"
            >
              {{ t('sales.sort.stock', '库存优先') }}
            </AppButton>
          </div>

          <!-- 右侧：网格/列表视图切换 + 筛选漏斗按钮 -->
          <div class="flex shrink-0 items-center gap-1 border-l border-(--border-subtle) pl-1.5">
            <AppButton
              variant="ghost"
              size="sm"
              data-testid="search-layout-toggle"
              :aria-label="
                viewMode === 'row'
                  ? t('sales.search.layoutGrid', '切换双列网格视图')
                  : t('sales.search.layoutRow', '切换列表详情视图')
              "
              class="sales-spring-press !size-9 min-h-9 min-w-9 !rounded-full !p-0 text-(--text-secondary) hover:text-(--text-main)"
              @click="toggleViewMode"
            >
              <template #icon-left>
                <AppIcon :name="viewMode === 'row' ? 'squares-2x2' : 'list-bullet'" class="size-4" />
              </template>
            </AppButton>

            <AppButton
              variant="ghost"
              size="sm"
              data-testid="search-filter-trigger"
              :aria-label="t('sales.filter.title', '全部筛选')"
              class="sales-spring-press !h-9 shrink-0 !gap-1 !rounded-full !px-2.5 text-xs font-medium"
              :class="
                activeFilterCount > 0
                  ? '!bg-(--sales-gold-soft) text-(--sales-gold-deep)'
                  : 'text-(--text-secondary) hover:text-(--text-main)'
              "
              @click="openFilterDrawer"
            >
              <template #icon-left>
                <AppIcon name="funnel" class="size-4" />
              </template>
              <span>{{ t('sales.nav.filter', '筛选') }}</span>
              <span
                v-if="activeFilterCount > 0"
                class="sales-editorial-mono inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-semibold text-(--text-inverse)"
                style="background-color: var(--sales-gold-deep)"
              >
                {{ activeFilterCount }}
              </span>
            </AppButton>
          </div>
        </div>

        <!-- 综合排序下拉菜单面板 + 轻触遮罩（参考图 2，支持键盘方向键与 Esc 关闭） -->
        <Transition name="sales-fade">
          <div v-if="sortMenuOpen" class="relative z-30">
            <div
              data-testid="search-sort-backdrop"
              aria-hidden="true"
              class="fixed inset-x-0 top-0 bottom-0 z-10 bg-black/25 backdrop-blur-[1px]"
              @click="closeSortMenu(false)"
            />
            <div
              ref="sortMenuRef"
              role="menu"
              data-testid="search-sort-dropdown-menu"
              :aria-label="t('sales.search.sortMenuAria', '排序选项')"
              class="absolute inset-x-0 top-0 z-20 overflow-hidden rounded-b-2xl border border-t-0 border-(--border-color) bg-(--bg-card) py-1 shadow-xl"
              @keydown="handleSortMenuKeydown"
            >
              <AppButton
                v-for="(option, idx) in sortDropdownOptions"
                :key="option.key"
                :ref="(el) => setSortMenuItemRef(el, idx)"
                variant="ghost"
                size="sm"
                role="menuitemradio"
                :aria-checked="isSortOptionActive(option) ? 'true' : 'false'"
                :data-testid="`sort-option-${option.key}`"
                class="!h-auto min-h-11 w-full !justify-between !rounded-none !px-4 !py-2.5 text-left !text-sm hover:!bg-(--bg-hover)/60 [&>span]:flex [&>span]:w-full [&>span]:items-center [&>span]:justify-between"
                :class="
                  isSortOptionActive(option)
                    ? 'font-semibold text-(--sales-gold-deep)'
                    : 'font-normal text-(--text-main)'
                "
                @click="selectSortOption(option)"
              >
                <span>{{ option.label }}</span>
                <AppIcon
                  v-if="isSortOptionActive(option)"
                  name="check"
                  class="size-4 shrink-0"
                  style="color: var(--sales-gold-deep)"
                />
              </AppButton>
            </div>
          </div>
        </Transition>
      </div>

      <!-- 结果计数 + 轻量单行已选条件条（移除冗余外露品类条与厚重边框卡片，品类/品牌/价格统一收口至「筛选」抽屉） -->
      <div class="flex items-center justify-between gap-2 text-xs">
        <span
          v-if="displayedLoading && displayedProducts.length === 0"
          data-testid="search-loading-meta"
          class="shrink-0 text-(--text-muted)"
        >
          {{
            activeVisualMode
              ? t('sales.visualSearch.recognizing', '识别中...')
              : t('sales.search.searching', '正在检索在售商品...')
          }}
        </span>
        <span v-else data-testid="search-result-meta" class="shrink-0 text-(--text-secondary)">
          {{ t('sales.search.foundCount', { count: displayedTotal }) }}
        </span>

        <div
          v-if="activeFilterTags.length > 0"
          data-testid="search-active-filters"
          class="flex min-w-0 flex-1 items-center justify-end gap-1.5"
        >
          <div
            v-scroll-fade-x
            class="sales-editorial-scrollbar-none sales-scroll-fade-x flex min-w-0 items-center gap-1.5 overflow-x-auto py-0.5"
          >
            <SalesFilterChip
              v-for="tag in activeFilterTags"
              :key="tag.id"
              :label="`${tag.label} ×`"
              active
              size="sm"
              class="!h-7 !px-2.5 !text-[11px]"
              @click="removeActiveFilterTag(tag)"
            />
          </div>
          <AppButton
            variant="link"
            size="sm"
            class="!min-h-8 shrink-0 !px-1 !text-[11px] text-(--text-muted) hover:text-(--text-main)"
            @click="clearFiltersOnly"
          >
            {{ t('sales.filter.clearAll', '清除筛选') }}
          </AppButton>
        </div>
      </div>

      <!-- 429 零超额配额熔断优雅回退面板 -->
      <section
        v-if="activeVisualMode && visualQuotaExceeded"
        data-testid="visual-quota-fallback"
        role="status"
        class="flex flex-col items-center justify-center rounded-2xl border border-(--border-warning) bg-(--bg-card) px-5 py-8 text-center"
        style="box-shadow: var(--shadow-card)"
      >
        <div
          class="flex size-12 items-center justify-center rounded-full border border-(--border-warning) bg-(--color-warning-bg)/60 text-(--color-warning-text)"
        >
          <AppIcon name="shield-check" class="size-6" />
        </div>
        <h3 class="mt-3 text-base font-semibold text-(--text-main)">
          {{ t('sales.visualSearch.quotaExceededTitle', '今日以图搜图免费额度已用完') }}
        </h3>
        <p class="mt-1.5 max-w-sm text-xs leading-relaxed text-(--text-secondary)">
          {{
            t(
              'sales.visualSearch.quotaExceededDesc',
              '已自动开启零超额保护，可先使用拼音或关键词搜索，明日自动恢复额度。'
            )
          }}
        </p>
        <AppButton
          variant="primary"
          size="md"
          data-testid="visual-switch-to-text-btn"
          class="sales-spring-press mt-5 !rounded-full px-5"
          @click="switchFromVisualToTextSearch"
        >
          <template #icon-left>
            <AppIcon name="magnifying-glass" class="size-4" />
          </template>
          {{ t('sales.visualSearch.switchToTextBtn', '改用文字/拼音搜索') }}
        </AppButton>
      </section>

      <!-- Error State -->
      <AsyncStatePanel
        v-else-if="!displayedLoading && displayedError"
        state="error"
        :description="displayedError"
        @retry="activeVisualMode ? executeVisualSearch() : fetchResults(1, false)"
      />

      <!-- Loading Skeleton（精准匹配当前网格或列表布局，杜绝 CLS 与防抖空态闪现） -->
      <div
        v-else-if="displayedLoading && displayedProducts.length === 0"
        role="status"
        aria-busy="true"
        :aria-label="
          activeVisualMode
            ? t('sales.visualSearch.recognizing', '识别中...')
            : t('sales.search.searching', '正在检索在售商品...')
        "
        data-testid="search-loading-skeleton"
        :class="
          viewMode === 'grid'
            ? 'grid grid-cols-2 gap-2.5 min-[360px]:gap-3 sm:grid-cols-3 lg:grid-cols-4'
            : 'grid grid-cols-1 gap-3 md:grid-cols-2'
        "
      >
        <template v-if="viewMode === 'grid'">
          <div
            v-for="idx in 6"
            :key="`grid-sk-${idx}`"
            :style="{ '--sales-skeleton-idx': idx - 1 }"
            class="flex flex-col overflow-hidden rounded-lg border border-(--border-color) bg-(--bg-card)"
          >
            <div
              class="sales-skeleton-shimmer sales-skeleton-frame aspect-square border-b border-(--border-subtle)"
            />
            <div class="flex-1 space-y-2 px-2.5 pt-2.5 pb-2 sm:px-3">
              <div class="sales-skeleton-shimmer h-2.5 w-16 rounded-full" />
              <div class="sales-skeleton-shimmer h-4 w-full rounded" />
              <div class="sales-skeleton-shimmer h-3 w-20 rounded" />
            </div>
            <div class="flex items-center justify-between border-t border-(--border-subtle) px-2.5 py-2 sm:px-3">
              <div class="sales-skeleton-shimmer h-5 w-14 rounded" />
              <div class="sales-skeleton-shimmer h-8 w-16 rounded-full" />
            </div>
          </div>
        </template>
        <template v-else>
          <div
            v-for="idx in 6"
            :key="`row-sk-${idx}`"
            :style="{ '--sales-skeleton-idx': idx - 1 }"
            class="flex flex-col gap-2.5 rounded-lg border border-(--border-color) bg-(--bg-card) p-3"
          >
            <div class="flex gap-3">
              <div
                class="sales-skeleton-shimmer sales-skeleton-frame aspect-square w-20 shrink-0 rounded-md min-[360px]:w-24"
              />
              <div class="flex-1 space-y-2 py-0.5">
                <div class="sales-skeleton-shimmer h-2.5 w-24 rounded" />
                <div class="sales-skeleton-shimmer h-4 w-4/5 rounded" />
                <div class="sales-skeleton-shimmer h-3 w-28 rounded" />
                <div class="sales-skeleton-shimmer h-3 w-20 rounded-full" />
              </div>
            </div>
            <div class="flex items-center justify-between border-t border-(--border-subtle) pt-2">
              <div class="sales-skeleton-shimmer h-5 w-16 rounded" />
              <div class="sales-skeleton-shimmer h-8 w-20 rounded-full" />
            </div>
          </div>
        </template>
      </div>

      <!-- Empty State -->
      <AsyncStatePanel
        v-else-if="!displayedLoading && displayedProducts.length === 0"
        state="empty"
        :title="
          activeVisualMode
            ? t('sales.visualSearch.emptyTitle', '未找到匹配的相似商品')
            : t('sales.search.emptyTitle', '未找到匹配的在售商品')
        "
        :description="
          activeVisualMode
            ? t('sales.visualSearch.emptyDesc', '可尝试放大框选单件器皿主体，或清除部分筛选条件后重试。')
            : t('sales.search.emptyDesc', '尝试拼音、简称或缩短款号，也可点击筛选调整条件')
        "
      >
        <template #action>
          <div class="flex flex-wrap items-center justify-center gap-2">
            <AppButton
              v-if="activeVisualMode && activeVisualSourceFile"
              variant="primary"
              size="sm"
              class="min-h-11 px-4"
              @click="reopenVisualCropModal"
            >
              {{ t('sales.visualSearch.recropBtn', '重框选') }}
            </AppButton>
            <AppButton
              variant="surface"
              size="sm"
              class="min-h-11 px-4"
              @click="activeVisualMode ? clearFiltersOnly() : clearSearchAndFilters()"
            >
              {{ t('sales.filter.reset', '清空选择') }}
            </AppButton>
          </div>
        </template>
      </AsyncStatePanel>

      <!-- Responsive Product Results (支持双列网格与详情列表一键切换 + 拼音/中文高亮 / 相似度徽章) -->
      <section
        v-else
        class="space-y-3 transition-opacity duration-200"
        :class="isRefetching ? 'opacity-75' : 'opacity-100'"
        :aria-busy="isRefetching"
      >
        <div
          data-testid="search-results-container"
          :data-layout="viewMode"
          :class="
            viewMode === 'grid'
              ? 'grid grid-cols-2 gap-2.5 min-[360px]:gap-3 sm:grid-cols-3 lg:grid-cols-4'
              : 'grid grid-cols-1 gap-3 md:grid-cols-2'
          "
        >
          <SalesProductCard
            v-for="(product, index) in displayedProducts"
            :key="product.id"
            :product="product"
            :layout="viewMode"
            :highlight-query="activeVisualMode ? '' : effectiveQuery"
            :priority="index < 2"
            :stagger-index="index % 12"
            :bag-qty="getProductBagQty(product)"
            show-favorite
            :favorited="isFavorited(product.id)"
            :favorite-pending="isProductPending(product.id)"
            :quick-order-label="t('sales.catalog.quickAddBag', '+ 加预订')"
            :select-variant-label="t('sales.catalog.selectVariant', '选规格')"
            :in-stock-label="t('sales.stock.inStock', '现货')"
            :replenishing-label="t('sales.stock.replenishing', '在途')"
            :out-of-stock-preorder-label="t('sales.stock.outOfStockPreorder', '无现货 · 可预订')"
            :out-of-stock-short-label="t('sales.stock.outOfStockShort', '无现货')"
            :unit-label="t('sales.stock.unit', '件')"
            @select="openProductDetail"
            @quick-order="handleQuickPreOrder"
            @toggle-favorite="handleToggleFavorite"
          />
        </div>

        <div
          v-if="!activeVisualMode && loadingMore"
          aria-hidden="true"
          data-testid="search-loadmore-skeleton"
          :class="
            viewMode === 'grid'
              ? 'grid grid-cols-2 gap-2.5 min-[360px]:gap-3 sm:grid-cols-3 lg:grid-cols-4'
              : 'grid grid-cols-1 gap-3 md:grid-cols-2'
          "
        >
          <div
            v-for="idx in 2"
            :key="`search-more-sk-${idx}`"
            class="flex flex-col gap-2.5 rounded-lg border border-(--border-color) bg-(--bg-card) p-3"
          >
            <div class="flex gap-3">
              <div class="sales-skeleton-shimmer aspect-square w-20 shrink-0 rounded-md min-[360px]:w-24" />
              <div class="flex-1 space-y-2 py-0.5">
                <div class="sales-skeleton-shimmer h-2.5 w-24 rounded" />
                <div class="sales-skeleton-shimmer h-4 w-4/5 rounded" />
                <div class="sales-skeleton-shimmer h-3 w-28 rounded" />
              </div>
            </div>
            <div class="flex items-center justify-between border-t border-(--border-subtle) pt-2">
              <div class="sales-skeleton-shimmer h-5 w-16 rounded" />
              <div class="sales-skeleton-shimmer h-8 w-20 rounded-full" />
            </div>
          </div>
        </div>

        <div v-if="displayedCanLoadMore" class="flex justify-center pt-2">
          <AppButton
            variant="surface"
            size="md"
            :loading="loadingMore"
            :loading-text="t('sales.common.loading', '加载中')"
            class="sales-spring-press !min-h-11 !rounded-full px-6"
            @click="loadNextPage"
          >
            {{ t('sales.catalog.loadMore', '加载更多商品') }}
          </AppButton>
        </div>
      </section>
    </template>

    <!-- 双栏全部筛选抽屉（品类 / 价格区间 / 库存 / 品牌 / 系列 / 排序） -->
    <SalesFilterDrawer
      v-model="filterDrawerOpen"
      :filters="filters"
      :options="filterOptions"
      :result-count="displayedTotal"
      :preview-facets="activeVisualMode ? null : previewDrawerFacetsFn"
      @apply="handleApplyFilters"
    />

    <!-- 隐藏式拍照/相册选择器 + 框选裁剪去背景弹窗 -->
    <FilePickerTrigger
      ref="visualFilePickerRef"
      accept="image/jpeg,image/png,image/webp"
      @select="handleVisualFileSelected"
    />
    <SalesVisualCropModal
      v-model="visualCropModalOpen"
      :file="pendingVisualFile"
      :initial-crop="pendingVisualInitialCrop"
      @confirm="handleVisualCropConfirmed"
      @repick="openVisualFilePicker()"
    />
  </div>
</template>

<script setup>
import {
  ref,
  reactive,
  computed,
  nextTick,
  watch,
  onActivated,
  onBeforeUnmount,
  onDeactivated,
  onMounted,
} from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from '@/composables/useI18n';
import { useToast } from '@/composables/useToast';
import { useSalesProducts } from '@/composables/useSalesProducts';
import { useSalesPreorderBag } from '@/composables/sales/useSalesPreorderBag';
import { useSalesFlyToBag } from '@/composables/sales/useSalesFlyToBag';
import { useSalesFavorites } from '@/composables/sales/useSalesFavorites';
import {
  navigateSalesWithMotion,
  navigateToProductDetail,
} from '@/composables/sales/useSalesTransition';
import { useSalesScrollChrome } from '@/composables/sales/useSalesScrollChrome';
import { vScrollFadeX } from '@/composables/sales/useHorizontalScrollFade';
import {
  formatEditorialPrice,
  resolveSalesImageUrl,
  splitHighlightSegments,
} from '@/utils/sales-editorial';
import {
  applyCategoryIntentSelection,
  areSalesRouteQueriesEqual,
  buildSalesFilterRouteQuery,
  filterSellableCategoryGroups,
  parseSalesFilterRouteQuery,
} from '@/utils/sales-filter-query';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import InteractiveBadge from '@/components/ui/InteractiveBadge.vue';
import FilePickerTrigger from '@/components/ui/FilePickerTrigger.vue';
import SearchInput from '@/components/ui/SearchInput.vue';
import AsyncStatePanel from '@/components/common/AsyncStatePanel.vue';
import SalesFilterChip from '@/design-system/composed/sales/SalesFilterChip.vue';
import SalesProductCard from '@/design-system/composed/sales/SalesProductCard.vue';
import SalesStickyHeader from '@/design-system/composed/sales/SalesStickyHeader.vue';
import SalesFilterDrawer from '@/components/sales/SalesFilterDrawer.vue';
import SalesVisualCropModal from '@/components/sales/SalesVisualCropModal.vue';
import { validateRawImageFile } from '@/utils/visual-search-image';

const RECENT_SEARCH_STORAGE_KEY = 'kk_sales_recent_product_searches';
const GUESS_HIDDEN_STORAGE_KEY = 'kk_sales_search_guess_hidden';
const SEARCH_LAYOUT_STORAGE_KEY = 'kk_sales_search_view_layout';

const route = useRoute();
const router = useRouter();
const { t } = useI18n();
const {
  addToast,
  success: showSuccessToast,
  warning: showWarningToast,
} = useToast();
const {
  totalPreorderQty: bagTotalQty,
  addItem: addBagItem,
  getItemQty: getBagItemQty,
  openDrawer: openPreorderBag,
} = useSalesPreorderBag();
const {
  bagCatching,
  bagCatchPulse,
  resolveDisplayBagQty,
  launchFlyToBag,
} = useSalesFlyToBag();
const displayBagTotalQty = computed(() => resolveDisplayBagQty(bagTotalQty.value));
const {
  isFavorited,
  isProductPending,
  toggleFavorite,
} = useSalesFavorites();

const handleToggleFavorite = async (product) => {
  const res = await toggleFavorite(product);
  if (!res.ok) {
    if (res.error) addToast({ message: res.error, type: 'error' });
    return;
  }
  addToast({
    message: res.favorited
      ? t('sales.favorites.addedToast', '已加入收藏')
      : t('sales.favorites.removedToast', '已取消收藏'),
    type: res.favorited ? 'success' : 'info',
  });
};

const {
  products,
  loading,
  loadingMore,
  visualLoading: visualSearchApiLoading = ref(false),
  error,
  meta,
  filterOptions,
  loadSalesProducts,
  previewSalesFilterFacets,
  fetchSalesSearchSuggestions,
  fetchSalesVisualSearchStatus,
  searchSalesProductsByImage,
} = useSalesProducts();
const { isScrolled } = useSalesScrollChrome({ stuckThreshold: 10 });

// 以图搜图（拍照/选图/框选/结果/429零超额保护）状态
const visualSearchStatus = ref({ enabled: false, available: false });
const visualSearchEnabled = computed(() => Boolean(visualSearchStatus.value?.enabled));
const visualFilePickerRef = ref(null);
const visualCropModalOpen = ref(false);
const pendingVisualFile = ref(null);
const pendingVisualInitialCrop = ref(null);

const activeVisualMode = ref(false);
const activeVisualBlob = ref(null);
const activeVisualPreviewUrl = ref('');
const activeVisualSourceFile = ref(null);
const activeVisualCropRect = ref(null);
const visualProducts = ref([]);
const visualMeta = ref(null);
const visualError = ref('');
const visualQuotaExceeded = ref(false);
const visualLoading = computed(() => Boolean(visualSearchApiLoading?.value));

const isRefetching = computed(() =>
  activeVisualMode.value
    ? visualLoading.value && visualProducts.value.length > 0
    : loading.value && products.value.length > 0
);

const initialRouteState = parseSalesFilterRouteQuery(route.query);
const isViewActive = ref(true);
const searchInputRef = ref(null);
const sortTriggerRef = ref(null);
const sortMenuRef = ref(null);

const keyword = ref(initialRouteState.keyword);
// 实时同步 IME 拼音未上屏阶段与常规输入（如 h'h's / m'g）
const liveTypingQuery = ref(initialRouteState.keyword);
const isInputFocused = ref(false);
const suggestPanelOpen = ref(false);
const browseAllActive = ref(route.query?.browse === '1');
const filterDrawerOpen = ref(false);
const sortMenuOpen = ref(false);
const sortMenuItemRefs = new Map();

const recentSearches = ref([]);
const recentExpanded = ref(false);
const guessHidden = ref(false);
const guessPage = ref(0);
const viewMode = ref('row');

// 发现态与实时联想态数据
const discoveryData = ref({
  hotKeywords: [],
  categories: [],
  featuredProducts: [],
});
const liveSuggestions = ref([]);
const suggestTotalMatched = ref(0);
const suggestLoading = ref(false);
const pendingRealtimeSearch = ref(false);
let suggestDebounceTimer = null;

const filters = reactive({
  stockState: initialRouteState.filters.stockState,
  brands: [...initialRouteState.filters.brands],
  categories: [...initialRouteState.filters.categories],
  series: [...initialRouteState.filters.series],
  sortBy: initialRouteState.filters.sortBy,
  sortOrder: initialRouteState.filters.sortOrder || '',
  minPrice: initialRouteState.filters.minPrice ?? null,
  maxPrice: initialRouteState.filters.maxPrice ?? null,
});

const effectiveQuery = computed(() => String(liveTypingQuery.value || keyword.value || '').trim());

const hasPriceFilter = computed(
  () => filters.minPrice !== null || filters.maxPrice !== null
);

const activeFilterCount = computed(() => {
  let count = 0;
  if (filters.stockState && filters.stockState !== 'all') count += 1;
  count += filters.brands.length;
  count += filters.categories.length;
  count += filters.series.length;
  if (hasPriceFilter.value) count += 1;
  if (filters.sortBy) count += 1;
  return count;
});

const isDiscoveryMode = computed(
  () =>
    !activeVisualMode.value &&
    !effectiveQuery.value &&
    activeFilterCount.value === 0 &&
    !browseAllActive.value
);

const displayedProducts = computed(() =>
  activeVisualMode.value ? visualProducts.value : products.value
);

const displayedTotal = computed(() =>
  activeVisualMode.value
    ? (visualMeta.value?.totalMatched ?? visualProducts.value.length)
    : (meta.value?.total || products.value.length)
);

const displayedLoading = computed(() =>
  activeVisualMode.value
    ? visualLoading.value
    : Boolean(loading.value || pendingRealtimeSearch.value)
);

const displayedError = computed(() =>
  activeVisualMode.value ? (visualQuotaExceeded.value ? '' : visualError.value) : error.value
);

const displayedCanLoadMore = computed(() => (activeVisualMode.value ? false : canLoadMore.value));

const showLiveSuggestions = computed(
  () =>
    Boolean(effectiveQuery.value) &&
    suggestPanelOpen.value &&
    (suggestLoading.value || liveSuggestions.value.length > 0)
);

const showHeaderSubmitButton = computed(
  () => isDiscoveryMode.value || isInputFocused.value || showLiveSuggestions.value
);

const previewDrawerFacetsFn = computed(() =>
  typeof previewSalesFilterFacets === 'function'
    ? (draftFilters) =>
        previewSalesFilterFacets({
          search: effectiveQuery.value,
          brands: draftFilters.brands,
          categories: draftFilters.categories,
          series: draftFilters.series,
          stockState: draftFilters.stockState,
          sortBy: draftFilters.sortBy,
          sortOrder: draftFilters.sortOrder,
          minPrice: draftFilters.minPrice,
          maxPrice: draftFilters.maxPrice,
        })
    : null
);

const isSearchRouteActive = () => {
  if (!isViewActive.value) return false;
  if (route.name) return route.name === 'SalesSearch';
  if (route.path) return route.path.replace(/\/+$/, '') === '/sales/search';
  return true;
};

const loadLocalPrefs = () => {
  try {
    const rawRecent = localStorage.getItem(RECENT_SEARCH_STORAGE_KEY);
    const parsed = rawRecent ? JSON.parse(rawRecent) : [];
    recentSearches.value = Array.isArray(parsed) ? parsed.slice(0, 10) : [];
  } catch {
    recentSearches.value = [];
  }
  try {
    guessHidden.value = localStorage.getItem(GUESS_HIDDEN_STORAGE_KEY) === '1';
  } catch {
    guessHidden.value = false;
  }
  try {
    const savedLayout = localStorage.getItem(SEARCH_LAYOUT_STORAGE_KEY);
    if (savedLayout === 'grid' || savedLayout === 'row') {
      viewMode.value = savedLayout;
    }
  } catch {
    /* 静默忽略 */
  }
};

const recordRecentSearch = (term) => {
  const cleaned = String(term || '').trim();
  if (!cleaned) return;
  const next = [cleaned, ...recentSearches.value.filter((item) => item !== cleaned)].slice(0, 10);
  recentSearches.value = next;
  try {
    localStorage.setItem(RECENT_SEARCH_STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* localStorage 不可用时静默忽略 */
  }
};

const clearRecentSearches = () => {
  recentSearches.value = [];
  recentExpanded.value = false;
  try {
    localStorage.removeItem(RECENT_SEARCH_STORAGE_KEY);
  } catch {
    /* 静默忽略 */
  }
};

const visibleRecentSearches = computed(() =>
  recentExpanded.value ? recentSearches.value : recentSearches.value.slice(0, 6)
);

const toggleGuessVisibility = () => {
  guessHidden.value = !guessHidden.value;
  try {
    localStorage.setItem(GUESS_HIDDEN_STORAGE_KEY, guessHidden.value ? '1' : '0');
  } catch {
    /* 静默忽略 */
  }
};

const toggleViewMode = () => {
  viewMode.value = viewMode.value === 'row' ? 'grid' : 'row';
  try {
    localStorage.setItem(SEARCH_LAYOUT_STORAGE_KEY, viewMode.value);
  } catch {
    /* 静默忽略 */
  }
};

// 猜你想搜候选池：优先使用 /suggest 发现态真实热词，兜底从 filterOptions 动态生成
const guessPool = computed(() => {
  if (
    Array.isArray(discoveryData.value?.hotKeywords) &&
    discoveryData.value.hotKeywords.length > 0
  ) {
    return discoveryData.value.hotKeywords;
  }
  const fallback = [];
  const seen = new Set();
  const pushFallback = (text, kind) => {
    const clean = String(text || '').trim();
    if (!clean || seen.has(clean.toLowerCase())) return;
    seen.add(clean.toLowerCase());
    fallback.push({ text: clean, kind });
  };
  for (const cat of filterOptions.value?.categories || []) pushFallback(cat, 'category');
  for (const brand of filterOptions.value?.brands || []) pushFallback(brand, 'brand');
  for (const ser of filterOptions.value?.series || []) pushFallback(ser, 'keyword');
  return fallback;
});

const visibleGuessKeywords = computed(() => {
  const pool = guessPool.value;
  if (pool.length <= 8) return pool;
  const pageCount = Math.ceil(pool.length / 8);
  const offset = (guessPage.value % pageCount) * 8;
  const slice = pool.slice(offset, offset + 8);
  if (slice.length < 8) {
    return [...slice, ...pool.slice(0, 8 - slice.length)];
  }
  return slice;
});

const rotateGuessPage = () => {
  guessPage.value += 1;
};

const discoveryCategories = computed(() => {
  if (
    Array.isArray(discoveryData.value?.categories) &&
    discoveryData.value.categories.length > 0
  ) {
    return discoveryData.value.categories;
  }
  return sellableCategoryGroups.value.map((g) => ({
    id: g.id,
    name: g.name,
    count: g.count || 0,
  }));
});

const discoveryFeaturedProducts = computed(() =>
  Array.isArray(discoveryData.value?.featuredProducts) ? discoveryData.value.featuredProducts : []
);

const loadDiscoveryData = async () => {
  if (typeof fetchSalesSearchSuggestions !== 'function') return;
  const res = await fetchSalesSearchSuggestions('', { limit: 10 });
  if (res?.ok && res.discovery) {
    discoveryData.value = res.discovery;
  }
};

const clearSuggestTimer = () => {
  if (suggestDebounceTimer) {
    clearTimeout(suggestDebounceTimer);
    suggestDebounceTimer = null;
  }
};

const scheduleLiveSuggestions = (rawValue) => {
  clearSuggestTimer();
  const trimmed = String(rawValue || '').trim();
  if (!trimmed) {
    liveSuggestions.value = [];
    suggestTotalMatched.value = 0;
    suggestLoading.value = false;
    suggestPanelOpen.value = false;
    return;
  }
  if (typeof fetchSalesSearchSuggestions !== 'function') return;

  suggestPanelOpen.value = true;
  suggestLoading.value = true;
  suggestDebounceTimer = setTimeout(async () => {
    const res = await fetchSalesSearchSuggestions(trimmed, { limit: 10 });
    if (res?.stale) return;
    suggestLoading.value = false;
    if (res?.ok) {
      liveSuggestions.value = Array.isArray(res.suggestions) ? res.suggestions : [];
      suggestTotalMatched.value = Number(res.totalMatched || 0);
    } else {
      liveSuggestions.value = [];
      suggestTotalMatched.value = 0;
    }
  }, 100);
};

const getSuggestionSegments = (item) =>
  splitHighlightSegments(item?.text || '', effectiveQuery.value, item?.matchIndices);

const formatCompactPrice = (price, currency = 'CNY') => {
  const formatted = formatEditorialPrice(price, currency);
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

const sellableCategoryGroups = computed(() =>
  filterSellableCategoryGroups(filterOptions.value?.categoryGroups || [])
);

// 综合排序下拉选项（参考图 2：综合 / 价格从高到低 / 价格从低到高 / 库存优先 / 最新上架 / 名称排序）
const sortDropdownOptions = computed(() => [
  {
    key: 'default',
    sortBy: '',
    sortOrder: '',
    shortLabel: t('sales.sort.comprehensive', '综合'),
    label: t('sales.sort.recommended', '综合推荐'),
  },
  {
    key: 'price-desc',
    sortBy: 'price',
    sortOrder: 'desc',
    shortLabel: t('sales.sort.priceDescShort', '价格 ↓'),
    label: t('sales.sort.priceDesc', '价格从高到低'),
  },
  {
    key: 'price-asc',
    sortBy: 'price',
    sortOrder: 'asc',
    shortLabel: t('sales.sort.priceAscShort', '价格 ↑'),
    label: t('sales.sort.priceAsc', '价格从低到高'),
  },
  {
    key: 'stock',
    sortBy: 'stock',
    sortOrder: 'desc',
    shortLabel: t('sales.sort.stock', '库存优先'),
    label: t('sales.sort.stock', '库存优先'),
  },
  {
    key: 'updatedAt',
    sortBy: 'updatedAt',
    sortOrder: 'desc',
    shortLabel: t('sales.sort.latest', '最新上架'),
    label: t('sales.sort.latest', '最新上架'),
  },
  {
    key: 'name',
    sortBy: 'name',
    sortOrder: 'asc',
    shortLabel: t('sales.sort.name', '名称排序'),
    label: t('sales.sort.name', '名称排序'),
  },
]);

const isSortOptionActive = (option) => {
  if (!option.sortBy) return !filters.sortBy;
  if (filters.sortBy !== option.sortBy) return false;
  if (option.sortBy === 'price') {
    return (filters.sortOrder || 'desc') === option.sortOrder;
  }
  return true;
};

const activeSortShortLabel = computed(() => {
  const active = sortDropdownOptions.value.find((opt) => isSortOptionActive(opt));
  return active?.shortLabel || t('sales.sort.comprehensive', '综合');
});

const setSortMenuItemRef = (el, idx) => {
  if (el) sortMenuItemRefs.set(idx, el?.$el || el);
  else sortMenuItemRefs.delete(idx);
};

const toggleSortMenu = () => {
  sortMenuOpen.value = !sortMenuOpen.value;
};

const closeSortMenu = (restoreFocus = true) => {
  if (!sortMenuOpen.value) return;
  sortMenuOpen.value = false;
  if (restoreFocus) {
    nextTick(() => {
      const triggerEl = sortTriggerRef.value?.$el || sortTriggerRef.value;
      triggerEl?.focus?.();
    });
  }
};

const handleSortTriggerKeydown = (e) => {
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    sortMenuOpen.value = true;
    nextTick(() => sortMenuItemRefs.get(0)?.focus?.());
  } else if (e.key === 'Escape') {
    closeSortMenu(true);
  }
};

const handleSortMenuKeydown = (e) => {
  const total = sortDropdownOptions.value.length;
  if (!total) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    closeSortMenu(true);
    return;
  }
  const activeEl = document.activeElement;
  let currentIdx = 0;
  for (const [idx, node] of sortMenuItemRefs.entries()) {
    if (node === activeEl) {
      currentIdx = idx;
      break;
    }
  }
  let nextIdx = null;
  if (e.key === 'ArrowDown') nextIdx = (currentIdx + 1) % total;
  else if (e.key === 'ArrowUp') nextIdx = (currentIdx - 1 + total) % total;
  else if (e.key === 'Home') nextIdx = 0;
  else if (e.key === 'End') nextIdx = total - 1;
  if (nextIdx !== null) {
    e.preventDefault();
    sortMenuItemRefs.get(nextIdx)?.focus?.();
  }
};

const selectSortOption = (option) => {
  const nextSortBy = option.sortBy || '';
  const nextSortOrder = nextSortBy ? option.sortOrder || '' : '';
  const changed = filters.sortBy !== nextSortBy || filters.sortOrder !== nextSortOrder;
  filters.sortBy = nextSortBy;
  filters.sortOrder = nextSortOrder;
  sortMenuOpen.value = false;
  if (changed) {
    syncRouteQuery();
    fetchResults(1, false);
  }
};

const toggleQuickInStock = () => {
  filters.stockState = filters.stockState === 'in_stock' ? 'all' : 'in_stock';
  sortMenuOpen.value = false;
  syncRouteQuery();
  if (activeVisualMode.value) {
    executeVisualSearch();
    return;
  }
  fetchResults(1, false);
};

const openFilterDrawer = async () => {
  sortMenuOpen.value = false;
  suggestPanelOpen.value = false;
  filterDrawerOpen.value = true;
  if (
    activeVisualMode.value &&
    (filterOptions.value?.categories?.length || 0) === 0 &&
    typeof previewSalesFilterFacets === 'function'
  ) {
    const res = await previewSalesFilterFacets({});
    if (res?.ok && res.filters) {
      filterOptions.value = res.filters;
    }
  }
};

const activeFilterTags = computed(() => {
  const tags = [];
  if (filters.stockState === 'in_stock') {
    tags.push({
      id: 'stock:in_stock',
      kind: 'stockState',
      value: 'in_stock',
      label: t('sales.filter.inStockOnly', '仅看现货'),
    });
  } else if (filters.stockState === 'low_stock') {
    tags.push({
      id: 'stock:low',
      kind: 'stockState',
      value: 'low_stock',
      label: t('sales.filter.lowStock', '低库存预警'),
    });
  } else if (filters.stockState === 'out_of_stock') {
    tags.push({
      id: 'stock:out',
      kind: 'stockState',
      value: 'out_of_stock',
      label: t('sales.filter.outOfStockPreorder', '无现货可预订'),
    });
  }
  filters.categories.forEach((v) =>
    tags.push({ id: `cat:${v}`, kind: 'categories', value: v, label: v })
  );
  if (hasPriceFilter.value) {
    const label =
      filters.minPrice !== null && filters.maxPrice !== null
        ? t('sales.filter.priceTagRange', { min: filters.minPrice, max: filters.maxPrice })
        : filters.minPrice !== null
          ? t('sales.filter.priceTagMin', { min: filters.minPrice })
          : t('sales.filter.priceTagMax', { max: filters.maxPrice });
    tags.push({ id: 'price:range', kind: 'price', value: 'price', label });
  }
  filters.brands.forEach((v) => tags.push({ id: `brand:${v}`, kind: 'brands', value: v, label: v }));
  filters.series.forEach((v) => tags.push({ id: `series:${v}`, kind: 'series', value: v, label: v }));
  if (filters.sortBy) {
    const activeSort = sortDropdownOptions.value.find((o) => isSortOptionActive(o));
    tags.push({
      id: `sort:${filters.sortBy}:${filters.sortOrder || ''}`,
      kind: 'sortBy',
      value: filters.sortBy,
      label: activeSort?.label || filters.sortBy,
    });
  }
  return tags;
});

const getProductBagQty = (product) => {
  if (!product?.id || !product?.singleVariant?.id) return 0;
  return getBagItemQty(product.id, product.singleVariant.id);
};

const canLoadMore = computed(() => {
  const currentPage = Number(meta.value?.page || 1);
  const totalPages = Number(meta.value?.totalPages || 1);
  return currentPage < totalPages;
});

const syncRouteQuery = () => {
  if (!isSearchRouteActive() || typeof router.replace !== 'function') return;
  const nextQuery = buildSalesFilterRouteQuery(effectiveQuery.value, filters);
  if (browseAllActive.value && Object.keys(nextQuery).length === 0) {
    nextQuery.browse = '1';
  }
  if (
    areSalesRouteQueriesEqual(nextQuery, route.query || {}) &&
    String(nextQuery.browse || '') === String(route.query?.browse || '') &&
    !route.query?.focus &&
    !route.query?.visual
  ) {
    return;
  }
  Promise.resolve(router.replace({ name: 'SalesSearch', query: nextQuery })).catch(() => {});
};

// ---------------- 以图搜图（拍照 / 选图 / 粘贴 / 框选 / 二次筛选 / 429 回退） ----------------
const revokeActiveVisualPreview = () => {
  if (activeVisualPreviewUrl.value && activeVisualPreviewUrl.value.startsWith('blob:')) {
    try {
      URL.revokeObjectURL(activeVisualPreviewUrl.value);
    } catch {
      /* 忽略环境无 revokeObjectURL */
    }
  }
  activeVisualPreviewUrl.value = '';
};

const probeVisualSearchStatus = async () => {
  if (typeof fetchSalesVisualSearchStatus !== 'function') return;
  const status = await fetchSalesVisualSearchStatus();
  if (status && typeof status === 'object') {
    visualSearchStatus.value = status;
  }
};

const openVisualFilePicker = (options = {}) => {
  sortMenuOpen.value = false;
  suggestPanelOpen.value = false;
  visualFilePickerRef.value?.open?.(options);
};

const handleVisualFileSelected = (file) => {
  const checked = validateRawImageFile(file);
  if (!checked.ok) {
    if (checked.reason === 'TOO_LARGE') {
      showWarningToast(
        t('sales.visualSearch.tooLarge', '所选图片体积过大，请选择 20MB 以内的照片')
      );
    } else {
      showWarningToast(
        t('sales.visualSearch.invalidType', '仅支持 JPG、PNG 或 WebP 格式图片')
      );
    }
    return;
  }
  pendingVisualFile.value = file;
  pendingVisualInitialCrop.value = null;
  visualCropModalOpen.value = true;
};

const reopenVisualCropModal = () => {
  if (!activeVisualSourceFile.value) return;
  pendingVisualFile.value = activeVisualSourceFile.value;
  pendingVisualInitialCrop.value = activeVisualCropRect.value
    ? { ...activeVisualCropRect.value }
    : null;
  visualCropModalOpen.value = true;
};

const executeVisualSearch = async () => {
  if (!activeVisualBlob.value || typeof searchSalesProductsByImage !== 'function') return;
  visualError.value = '';
  visualQuotaExceeded.value = false;

  const res = await searchSalesProductsByImage(activeVisualBlob.value, {
    brands: filters.brands,
    categories: filters.categories,
    series: filters.series,
    stockState: filters.stockState,
    minPrice: filters.minPrice,
    maxPrice: filters.maxPrice,
    limit: 24,
  });

  if (res?.stale) return;

  if (res?.ok) {
    visualProducts.value = Array.isArray(res.items) ? res.items : [];
    visualMeta.value = res.meta || null;
    visualError.value = '';
    visualQuotaExceeded.value = false;
    return;
  }

  visualProducts.value = [];
  visualMeta.value = null;

  if (res?.errorCode === 'VISUAL_SEARCH_QUOTA_EXCEEDED') {
    visualQuotaExceeded.value = true;
    visualError.value = '';
    return;
  }
  if (res?.errorCode === 'VISUAL_SEARCH_RATE_LIMITED') {
    const msg = t('sales.visualSearch.rateLimitedToast', '拍照识款过于频繁，请稍后再试');
    showWarningToast(msg);
    visualError.value = res.error || msg;
    return;
  }
  if (
    res?.errorCode === 'VISUAL_SEARCH_DISABLED' ||
    res?.errorCode === 'VISUAL_SEARCH_INDEX_NOT_READY' ||
    res?.errorCode === 'VISUAL_PROVIDER_NOT_CONFIGURED'
  ) {
    const msg = t(
      'sales.visualSearch.unavailableToast',
      '以图搜图服务暂未就绪，请先使用关键词或拼音搜索'
    );
    showWarningToast(msg);
    visualError.value = res.error || msg;
    return;
  }
  visualError.value =
    res?.error || t('sales.visualSearch.compressFailed', '图片处理失败，请重新选图');
};

const handleVisualCropConfirmed = async (payload) => {
  if (!payload?.blob) return;
  visualCropModalOpen.value = false;
  revokeActiveVisualPreview();
  activeVisualMode.value = true;
  activeVisualBlob.value = payload.blob;
  activeVisualPreviewUrl.value = payload.previewUrl || '';
  activeVisualSourceFile.value = pendingVisualFile.value;
  activeVisualCropRect.value = payload.cropRect ? { ...payload.cropRect } : null;

  // 进入图搜结果态时清空文本检索词，保留品类/品牌/库存/价格筛选条件以支持叠加过滤
  clearSuggestTimer();
  keyword.value = '';
  liveTypingQuery.value = '';
  liveSuggestions.value = [];
  suggestPanelOpen.value = false;
  pendingRealtimeSearch.value = false;
  browseAllActive.value = false;
  isInputFocused.value = false;
  searchInputRef.value?.blur?.();
  syncRouteQuery();
  await executeVisualSearch();
};

const exitVisualSearchMode = ({ silent = false } = {}) => {
  const wasVisual = activeVisualMode.value;
  revokeActiveVisualPreview();
  activeVisualMode.value = false;
  activeVisualBlob.value = null;
  activeVisualSourceFile.value = null;
  activeVisualCropRect.value = null;
  visualProducts.value = [];
  visualMeta.value = null;
  visualError.value = '';
  visualQuotaExceeded.value = false;
  if (!silent && wasVisual && !isDiscoveryMode.value) {
    fetchResults(1, false);
  }
};

const switchFromVisualToTextSearch = () => {
  exitVisualSearchMode({ silent: true });
  browseAllActive.value = false;
  nextTick(() => {
    searchInputRef.value?.focus?.();
    isInputFocused.value = true;
  });
};

// 桌面端快捷键粘贴图片（Ctrl+V / Cmd+V）一键拉起框选弹窗
let pasteListenerBound = false;
const handleWindowPaste = (event) => {
  if (!isViewActive.value || !visualSearchEnabled.value || visualCropModalOpen.value) return;
  const items = event?.clipboardData?.items;
  if (!items || !items.length) return;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item && item.kind === 'file' && String(item.type || '').startsWith('image/')) {
      const file = item.getAsFile?.();
      if (file) {
        event.preventDefault();
        handleVisualFileSelected(file);
        return;
      }
    }
  }
};

const bindPasteListener = () => {
  if (pasteListenerBound || typeof window === 'undefined') return;
  window.addEventListener('paste', handleWindowPaste);
  pasteListenerBound = true;
};

const unbindPasteListener = () => {
  if (!pasteListenerBound || typeof window === 'undefined') return;
  window.removeEventListener('paste', handleWindowPaste);
  pasteListenerBound = false;
};

const fetchResults = async (page = 1, append = false, overrideSearch = null) => {
  pendingRealtimeSearch.value = false;
  const searchStr =
    overrideSearch !== null ? String(overrideSearch || '').trim() : effectiveQuery.value;
  await loadSalesProducts({
    search: searchStr,
    brands: filters.brands,
    categories: filters.categories,
    series: filters.series,
    stockState: filters.stockState,
    sortBy: filters.sortBy,
    sortOrder: filters.sortOrder,
    minPrice: filters.minPrice,
    maxPrice: filters.maxPrice,
    includeFilters: true,
    page,
    limit: 12,
    append,
  });
};

// 随每次按键及 IME 拼音未上屏阶段实时拉取拼音/品类联想候选
const handleLiveInput = (val) => {
  const nextVal = String(val ?? '');
  if (activeVisualMode.value && nextVal.trim()) {
    exitVisualSearchMode({ silent: true });
  }
  liveTypingQuery.value = nextVal;
  sortMenuOpen.value = false;
  pendingRealtimeSearch.value = Boolean(liveTypingQuery.value.trim());
  scheduleLiveSuggestions(liveTypingQuery.value);
};

// 防抖实时搜索：随文字输入（含拼音）自动刷新下方商品结果列表，但不污染历史记录
const handleRealtimeSearch = (val) => {
  const current = String(val ?? keyword.value ?? '');
  if (activeVisualMode.value && !current.trim()) return;
  if (activeVisualMode.value && current.trim()) {
    exitVisualSearchMode({ silent: true });
  }
  liveTypingQuery.value = current;
  const trimmed = current.trim();
  if (!trimmed && activeFilterCount.value === 0 && !browseAllActive.value) {
    pendingRealtimeSearch.value = false;
    syncRouteQuery();
    return;
  }
  syncRouteQuery();
  fetchResults(1, false, trimmed);
};

const handleExplicitSubmit = () => {
  if (activeVisualMode.value) {
    exitVisualSearchMode({ silent: true });
  }
  const trimmed = effectiveQuery.value;
  keyword.value = trimmed;
  liveTypingQuery.value = trimmed;
  suggestPanelOpen.value = false;
  sortMenuOpen.value = false;
  if (trimmed) {
    recordRecentSearch(trimmed);
  } else {
    browseAllActive.value = true;
  }
  searchInputRef.value?.blur?.();
  syncRouteQuery();
  fetchResults(1, false, trimmed);
};

const handleClearKeyword = () => {
  clearSuggestTimer();
  keyword.value = '';
  liveTypingQuery.value = '';
  liveSuggestions.value = [];
  suggestTotalMatched.value = 0;
  suggestLoading.value = false;
  pendingRealtimeSearch.value = false;
  suggestPanelOpen.value = false;
  if (activeFilterCount.value === 0) {
    browseAllActive.value = false;
  }
  syncRouteQuery();
  if (!isDiscoveryMode.value) {
    fetchResults(1, false, '');
  }
};

const handleSearchFocus = () => {
  isInputFocused.value = true;
  sortMenuOpen.value = false;
  if (effectiveQuery.value) {
    suggestPanelOpen.value = true;
    if (liveSuggestions.value.length === 0) {
      scheduleLiveSuggestions(effectiveQuery.value);
    }
  }
};

const handleSearchBlur = () => {
  isInputFocused.value = false;
};

const dismissSuggestions = () => {
  suggestPanelOpen.value = false;
};

const commitAndDismissSuggestions = () => {
  handleExplicitSubmit();
};

const fillSuggestionIntoSearch = (text) => {
  const cleaned = String(text || '').trim();
  if (!cleaned) return;
  keyword.value = cleaned;
  liveTypingQuery.value = cleaned;
  suggestPanelOpen.value = false;
  recordRecentSearch(cleaned);
  syncRouteQuery();
  fetchResults(1, false, cleaned);
};

const handleSelectSuggestion = (item) => {
  if (!item) return;
  suggestPanelOpen.value = false;
  isInputFocused.value = false;
  searchInputRef.value?.blur?.();
  if (item.type === 'category') {
    filters.categories = applyCategoryIntentSelection(
      filters.categories,
      item.value || item.text,
      sellableCategoryGroups.value
    );
    keyword.value = '';
    liveTypingQuery.value = '';
    browseAllActive.value = true;
    syncRouteQuery();
    fetchResults(1, false, '');
    return;
  }
  if (item.type === 'brand') {
    const brandVal = item.value || item.text;
    if (brandVal && !filters.brands.includes(brandVal)) {
      filters.brands = [...filters.brands, brandVal];
    }
    keyword.value = '';
    liveTypingQuery.value = '';
    browseAllActive.value = true;
    syncRouteQuery();
    fetchResults(1, false, '');
    return;
  }
  // 商品候选：直接进入商品详情并记入历史
  if (item.text) recordRecentSearch(item.text);
  openProductDetail({
    id: item.id,
    name: item.text,
    brand: item.brand || '',
    series: item.series || '',
    category: item.category || '',
    sku: item.sku || '',
    price: item.price ?? null,
    currency: item.currency || 'CNY',
    primaryImage: item.primaryImage || null,
    images: item.primaryImage ? [item.primaryImage] : [],
    availableQuantity: item.availableQuantity ?? 0,
    matchedUpstreamCode: item.matchedCode ? { code: item.matchedCode } : null,
  });
};

const applySuggestionTag = (tag) => {
  const cleaned = String(tag || '').trim();
  if (!cleaned) return;
  keyword.value = cleaned;
  liveTypingQuery.value = cleaned;
  suggestPanelOpen.value = false;
  isInputFocused.value = false;
  searchInputRef.value?.blur?.();
  recordRecentSearch(cleaned);
  syncRouteQuery();
  fetchResults(1, false, cleaned);
};

const applyDiscoveryKeyword = (item) => {
  if (!item?.text) return;
  if (item.kind === 'category') {
    selectDiscoveryCategory(item.text);
    return;
  }
  if (item.kind === 'brand') {
    if (!filters.brands.includes(item.text)) {
      filters.brands = [...filters.brands, item.text];
    }
    isInputFocused.value = false;
    searchInputRef.value?.blur?.();
    browseAllActive.value = true;
    syncRouteQuery();
    fetchResults(1, false, '');
    return;
  }
  applySuggestionTag(item.text);
};

const selectDiscoveryCategory = (categoryName) => {
  if (!categoryName) return;
  filters.categories = [categoryName];
  isInputFocused.value = false;
  searchInputRef.value?.blur?.();
  browseAllActive.value = true;
  syncRouteQuery();
  fetchResults(1, false, '');
};

const enterBrowseAllMode = () => {
  isInputFocused.value = false;
  searchInputRef.value?.blur?.();
  browseAllActive.value = true;
  syncRouteQuery();
  fetchResults(1, false, '');
};

const removeActiveFilterTag = (tag) => {
  if (tag.kind === 'stockState') filters.stockState = 'all';
  else if (tag.kind === 'price') {
    filters.minPrice = null;
    filters.maxPrice = null;
  } else if (tag.kind === 'sortBy') {
    filters.sortBy = '';
    filters.sortOrder = '';
  } else if (Array.isArray(filters[tag.kind])) {
    filters[tag.kind] = filters[tag.kind].filter((item) => item !== tag.value);
  }
  syncRouteQuery();
  if (activeVisualMode.value) {
    executeVisualSearch();
    return;
  }
  fetchResults(1, false);
};

const clearFiltersOnly = () => {
  filters.stockState = 'all';
  filters.brands = [];
  filters.categories = [];
  filters.series = [];
  filters.sortBy = '';
  filters.sortOrder = '';
  filters.minPrice = null;
  filters.maxPrice = null;
  syncRouteQuery();
  if (activeVisualMode.value) {
    executeVisualSearch();
    return;
  }
  fetchResults(1, false);
};

const handleApplyFilters = (next) => {
  filters.stockState = next.stockState || 'all';
  filters.brands = [...(next.brands || [])];
  filters.categories = [...(next.categories || [])];
  filters.series = [...(next.series || [])];
  filters.sortBy = next.sortBy || '';
  filters.sortOrder = next.sortOrder || '';
  filters.minPrice = next.minPrice ?? null;
  filters.maxPrice = next.maxPrice ?? null;
  isInputFocused.value = false;
  searchInputRef.value?.blur?.();
  if (activeVisualMode.value) {
    syncRouteQuery();
    executeVisualSearch();
    return;
  }
  browseAllActive.value = true;
  syncRouteQuery();
  fetchResults(1, false);
};

const clearSearchAndFilters = () => {
  exitVisualSearchMode({ silent: true });
  clearSuggestTimer();
  keyword.value = '';
  liveTypingQuery.value = '';
  liveSuggestions.value = [];
  pendingRealtimeSearch.value = false;
  suggestPanelOpen.value = false;
  filters.stockState = 'all';
  filters.brands = [];
  filters.categories = [];
  filters.series = [];
  filters.sortBy = '';
  filters.sortOrder = '';
  filters.minPrice = null;
  filters.maxPrice = null;
  browseAllActive.value = false;
  syncRouteQuery();
};

const loadNextPage = () => {
  if (loadingMore.value || !canLoadMore.value) return;
  fetchResults(Number(meta.value?.page || 1) + 1, true);
};

const openProductDetail = (product) => {
  const searched = effectiveQuery.value;
  if (searched) recordRecentSearch(searched);
  const matchedCode = product?.matchedUpstreamCode?.code || searched || undefined;
  navigateToProductDetail(router, product, route.fullPath || '/sales/search', {
    matchedCode,
  });
};

const handleQuickPreOrder = (product, sourceEvent) => {
  if (product.singleVariant?.id) {
    const stock = Number(product.singleVariant.availableQuantity ?? product.availableQuantity ?? 0);
    const thumbUrl = resolveSalesImageUrl(product.primaryImage || product.images?.[0] || '') || null;
    const res = addBagItem({
      productId: product.id,
      variantId: product.singleVariant.id,
      productName: product.name,
      brand: product.brand || '',
      series: product.series || '',
      category: product.category || '',
      sku: product.singleVariant.sku || product.sku || '',
      specLabel: product.singleVariant.specLabel || '',
      imageUrl: thumbUrl,
      availableStock: stock,
      replenishmentQuantity: Number(
        product.singleVariant.replenishmentQuantity ?? product.replenishmentQuantity ?? 0
      ),
      preorderQty: 1,
    });
    if (!res.ok) {
      showWarningToast(t('sales.bag.fullLimit', '预订袋最多可添加 50 项商品'));
      return;
    }
    launchFlyToBag({ sourceEvent, imageUrl: thumbUrl, qty: 1 });
    showSuccessToast(
      stock > 0
        ? t('sales.bag.addedWithStockToast', { stock, qty: 1, total: res.item.preorderQty })
        : t('sales.bag.addedZeroStockToast', { qty: 1, total: res.item.preorderQty })
    );
    return;
  }
  openProductDetail(product);
};

const arraysEqual = (a = [], b = []) =>
  a.length === b.length && a.every((val, idx) => val === b[idx]);

const focusSearchInputIfRequested = () => {
  if (route.query?.focus !== '1') return;
  nextTick(() => {
    searchInputRef.value?.focus?.();
    isInputFocused.value = true;
    // 消费一次性 focus=1 标记，避免刷新/返回时重复强抢焦点
    syncRouteQuery();
  });
};

const syncFromIncomingRouteQuery = () => {
  if (!isSearchRouteActive()) return;
  const parsed = parseSalesFilterRouteQuery(route.query || {});
  let changed = false;

  if (route.query?.browse === '1' && !browseAllActive.value) {
    browseAllActive.value = true;
    changed = true;
  }
  if (route.query?.q !== undefined && parsed.keyword !== keyword.value) {
    keyword.value = parsed.keyword;
    liveTypingQuery.value = parsed.keyword;
    if (parsed.keyword.trim()) recordRecentSearch(parsed.keyword.trim());
    changed = true;
  }
  if (route.query?.stockState !== undefined && parsed.filters.stockState !== filters.stockState) {
    filters.stockState = parsed.filters.stockState;
    changed = true;
  }
  if (route.query?.sortBy !== undefined && parsed.filters.sortBy !== filters.sortBy) {
    filters.sortBy = parsed.filters.sortBy;
    changed = true;
  }
  if (route.query?.sortOrder !== undefined && (parsed.filters.sortOrder || '') !== filters.sortOrder) {
    filters.sortOrder = parsed.filters.sortOrder || '';
    changed = true;
  }
  if (route.query?.minPrice !== undefined && parsed.filters.minPrice !== filters.minPrice) {
    filters.minPrice = parsed.filters.minPrice ?? null;
    changed = true;
  }
  if (route.query?.maxPrice !== undefined && parsed.filters.maxPrice !== filters.maxPrice) {
    filters.maxPrice = parsed.filters.maxPrice ?? null;
    changed = true;
  }
  if (
    (route.query?.category !== undefined || route.query?.categories !== undefined) &&
    !arraysEqual(parsed.filters.categories, filters.categories)
  ) {
    filters.categories = [...parsed.filters.categories];
    changed = true;
  }
  if (
    (route.query?.brand !== undefined || route.query?.brands !== undefined) &&
    !arraysEqual(parsed.filters.brands, filters.brands)
  ) {
    filters.brands = [...parsed.filters.brands];
    changed = true;
  }
  if (
    route.query?.series !== undefined &&
    !arraysEqual(parsed.filters.series, filters.series)
  ) {
    filters.series = [...parsed.filters.series];
    changed = true;
  }

  // 从选品页点搜索栏或相机图标重新进入且无筛选词时，优雅回到发现态等待新搜索
  if (
    (route.query?.focus === '1' || route.query?.visual === '1') &&
    route.query?.q === undefined &&
    parsed.filters.categories.length === 0 &&
    parsed.filters.brands.length === 0 &&
    parsed.filters.series.length === 0 &&
    parsed.filters.stockState === 'all' &&
    parsed.filters.minPrice === null &&
    parsed.filters.maxPrice === null &&
    !parsed.filters.sortBy
  ) {
    exitVisualSearchMode({ silent: true });
    keyword.value = '';
    liveTypingQuery.value = '';
    liveSuggestions.value = [];
    suggestPanelOpen.value = false;
    browseAllActive.value = false;
    filters.stockState = 'all';
    filters.brands = [];
    filters.categories = [];
    filters.series = [];
    filters.sortBy = '';
    filters.sortOrder = '';
    filters.minPrice = null;
    filters.maxPrice = null;
    changed = false;
    if (route.query?.visual === '1') {
      syncRouteQuery();
    }
  }

  if (changed) {
    fetchResults(1, false);
  }
  focusSearchInputIfRequested();
};

// 严格守卫 keep-alive 失活态：离页去商品详情或其他 Tab 时绝不清空搜索词与结果
watch(
  () => [
    route.query?.q,
    route.query?.stockState,
    route.query?.sortBy,
    route.query?.sortOrder,
    route.query?.minPrice,
    route.query?.maxPrice,
    route.query?.category,
    route.query?.categories,
    route.query?.brand,
    route.query?.brands,
    route.query?.series,
    route.query?.browse,
    route.query?.focus,
    route.query?.visual,
  ],
  () => {
    if (!isSearchRouteActive()) return;
    syncFromIncomingRouteQuery();
  }
);

const keepAliveRestored = ref(false);
let keepAliveRestoreRaf1 = null;
let keepAliveRestoreRaf2 = null;

const cancelKeepAliveRestoreRaf = () => {
  if (typeof cancelAnimationFrame !== 'function') return;
  if (keepAliveRestoreRaf1 !== null) {
    cancelAnimationFrame(keepAliveRestoreRaf1);
    keepAliveRestoreRaf1 = null;
  }
  if (keepAliveRestoreRaf2 !== null) {
    cancelAnimationFrame(keepAliveRestoreRaf2);
    keepAliveRestoreRaf2 = null;
  }
};

onActivated(() => {
  isViewActive.value = true;
  bindPasteListener();
  syncFromIncomingRouteQuery();
  if (keepAliveRestored.value) {
    if (typeof requestAnimationFrame === 'function') {
      cancelKeepAliveRestoreRaf();
      keepAliveRestoreRaf1 = requestAnimationFrame(() => {
        keepAliveRestoreRaf1 = null;
        keepAliveRestoreRaf2 = requestAnimationFrame(() => {
          keepAliveRestoreRaf2 = null;
          keepAliveRestored.value = false;
        });
      });
    } else {
      keepAliveRestored.value = false;
    }
  }
});

onDeactivated(() => {
  isViewActive.value = false;
  unbindPasteListener();
  sortMenuOpen.value = false;
  clearSuggestTimer();
  cancelKeepAliveRestoreRaf();
  keepAliveRestored.value = true;
});

onBeforeUnmount(() => {
  unbindPasteListener();
  revokeActiveVisualPreview();
  clearSuggestTimer();
  cancelKeepAliveRestoreRaf();
});

onMounted(() => {
  isViewActive.value = true;
  bindPasteListener();
  loadLocalPrefs();
  loadDiscoveryData();
  probeVisualSearchStatus();
  if (keyword.value.trim()) {
    recordRecentSearch(keyword.value.trim());
  }
  if (!isDiscoveryMode.value) {
    fetchResults(1, false);
  }
  focusSearchInputIfRequested();
});
</script>
