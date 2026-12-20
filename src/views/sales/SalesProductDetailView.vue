<template>
  <div class="pb-4">
    <!-- Fixed Scroll-Aware Top Navigation Bar (始终磨砂吸顶不遮主图；滚过主图后平滑浮现商品标题与 SKU) -->
    <header
      class="fixed inset-x-0 top-0 z-40 bg-(--sales-frosted-nav) pt-[env(safe-area-inset-top)] backdrop-blur-md transition-[border-color,box-shadow] duration-200 motion-reduce:transition-none"
      :class="
        heroCollapsed || !product
          ? 'border-b border-(--border-color) shadow-xs'
          : 'border-b border-(--border-subtle)/70'
      "
    >
      <div
        class="mx-auto flex h-14 max-w-3xl items-center justify-between gap-2 pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] min-[360px]:pl-[max(1rem,env(safe-area-inset-left))] min-[360px]:pr-[max(1rem,env(safe-area-inset-right))] sm:pl-[max(1.5rem,env(safe-area-inset-left))] sm:pr-[max(1.5rem,env(safe-area-inset-right))] lg:max-w-5xl xl:max-w-6xl"
      >
        <AppButton
          variant="ghost"
          size="md"
          icon-only
          shape="pill"
          :aria-label="t('common.back')"
          class="sales-spring-press size-11 min-h-11 min-w-11 text-(--text-main) hover:bg-(--bg-hover)"
          @click="handleBack"
        >
          <template #icon-left>
            <AppIcon name="arrow-left" class="size-5 text-(--text-main)" />
          </template>
        </AppButton>

        <div
          v-if="product"
          class="min-w-0 flex-1 text-center transition-[transform,opacity] duration-200 motion-reduce:transition-none"
          :class="heroCollapsed ? 'translate-y-0 opacity-100' : 'pointer-events-none translate-y-1 opacity-0'"
        >
          <p class="truncate text-sm font-medium text-(--text-main)">{{ product.name }}</p>
          <p
            v-if="collapsedSubline"
            class="sales-editorial-mono truncate text-[11px] text-(--text-muted)"
          >
            {{ collapsedSubline }}
          </p>
        </div>

        <div class="flex shrink-0 items-center gap-1">
          <BurstLikeButton
            v-if="product"
            data-testid="detail-favorite-btn"
            size="lg"
            variant="ghost"
            :active="isCurrentProductFavorited"
            :disabled="isProductPending(product.id)"
            :aria-label="
              isCurrentProductFavorited
                ? t('sales.favorites.unfavoriteAria', '取消收藏')
                : t('sales.favorites.favoriteAria', '收藏商品')
            "
            @click="handleDetailFavoriteClick"
          />

          <AppButton
            variant="ghost"
            size="md"
            icon-only
            shape="pill"
            data-sales-bag-target="true"
            :aria-label="t('sales.bag.title', '预订袋')"
            class="sales-spring-press relative size-11 min-h-11 min-w-11 text-(--text-main) hover:bg-(--bg-hover)"
            :class="{ 'kk-bag-catching': bagCatching }"
            @click="openPreorderBag"
          >
            <template #icon-left>
              <AppIcon name="shopping-bag" class="size-5 text-(--text-main)" />
            </template>
            <template #default>
              <InteractiveBadge
                :count="displayBagTotalQty"
                :pulse="bagCatchPulse"
                class="pointer-events-none absolute top-1 right-0.5"
              />
            </template>
          </AppButton>

          <AppButton
            variant="ghost"
            size="md"
            icon-only
            shape="pill"
            :aria-label="t('salesSpaces.title')"
            :title="t('salesSpaces.title')"
            class="sales-spring-press size-11 min-h-11 min-w-11 text-(--text-main) hover:bg-(--bg-hover)"
            @click="navigateSalesWithMotion(router, '/sales/spaces', 'forward')"
          >
            <template #icon-left>
              <AppIcon name="squares-2x2" class="size-5 text-(--text-main)" />
            </template>
          </AppButton>
        </div>
      </div>

      <!-- 后台同步变体实时库存双峰流光线 -->
      <div
        v-if="hydratingVariants"
        class="sales-refetch-track absolute right-0 bottom-0 left-0 h-[2px] overflow-hidden"
        role="progressbar"
        :aria-label="t('sales.detail.loadingVariants', '加载商品规格中')"
      >
        <div class="sales-refetch-indicator absolute inset-y-0 left-0 w-2/5 rounded-full" />
        <div class="sales-refetch-indicator-echo absolute inset-y-0 left-0 w-1/4 rounded-full" />
      </div>
    </header>

    <!-- Full-Fidelity Architectural Loading Skeleton (冷加载/刷新完整对齐主图、标题、查询款号、预订数量、规格参数与底栏，杜绝 CLS) -->
    <div
      v-if="loading"
      role="status"
      aria-busy="true"
      :aria-label="t('sales.common.loading', '加载中')"
      data-testid="detail-loading-skeleton"
      class="pt-[calc(3.5rem+env(safe-area-inset-top))] pb-4 lg:grid lg:grid-cols-12 lg:items-start lg:gap-8 lg:pt-[calc(4.5rem+env(safe-area-inset-top))]"
    >
      <div
        class="-mx-3 min-[360px]:-mx-4 sm:mx-0 lg:col-span-6 xl:col-span-5"
      >
        <div
          class="sales-skeleton-shimmer sales-skeleton-frame aspect-square w-full border-b border-(--border-subtle) sm:rounded-xl sm:border sm:border-(--border-color)"
        />
      </div>

      <div class="mt-5 space-y-5 lg:col-span-6 lg:mt-0 xl:col-span-7">
        <!-- Header block skeleton -->
        <div class="space-y-2.5">
          <div class="sales-skeleton-shimmer h-3 w-32 rounded" />
          <div class="sales-skeleton-shimmer h-7 w-4/5 rounded-md" />
          <div class="sales-skeleton-shimmer h-8 w-28 rounded-md pt-0.5" />
          <div class="flex gap-2 pt-1">
            <div class="sales-skeleton-shimmer h-6 w-36 rounded-full" />
          </div>
        </div>

        <!-- Upstream lookup codes card skeleton -->
        <div class="overflow-hidden rounded-xl border border-(--border-color) bg-(--bg-card)">
          <div class="flex items-center justify-between border-b border-(--border-subtle) px-4 py-3">
            <div class="sales-skeleton-shimmer h-3.5 w-24 rounded" />
            <div class="sales-skeleton-shimmer h-3 w-20 rounded" />
          </div>
          <div class="grid grid-cols-1 divide-y divide-(--border-subtle) sm:grid-cols-2 sm:divide-x sm:divide-y-0">
            <div v-for="n in 2" :key="`code-sk-${n}`" class="flex items-center justify-between gap-3 px-4 py-3.5">
              <div class="space-y-2">
                <div class="sales-skeleton-shimmer h-3 w-16 rounded" />
                <div class="sales-skeleton-shimmer h-5 w-28 rounded" />
              </div>
              <div class="sales-skeleton-shimmer h-8 w-16 rounded-full" />
            </div>
          </div>
        </div>

        <!-- Pre-order quantity card skeleton -->
        <div class="space-y-3.5 rounded-xl border border-(--border-color) bg-(--bg-card) p-4 sm:p-5">
          <div class="flex items-center justify-between">
            <div class="sales-skeleton-shimmer h-3.5 w-24 rounded" />
            <div class="sales-skeleton-shimmer h-3 w-28 rounded" />
          </div>
          <div class="flex items-center justify-between gap-3 rounded-lg bg-(--bg-muted) p-3.5">
            <div class="space-y-2">
              <div class="sales-skeleton-shimmer h-3 w-28 rounded" />
              <div class="sales-skeleton-shimmer h-5 w-20 rounded" />
            </div>
            <div class="sales-skeleton-shimmer h-10 w-28 rounded-lg" />
          </div>
          <div class="sales-skeleton-shimmer h-11 w-full rounded-lg" />
        </div>

        <!-- Specification sheet skeleton -->
        <div class="space-y-3 rounded-xl border border-(--border-color) bg-(--bg-card) p-4 sm:p-5">
          <div class="flex items-center justify-between">
            <div class="sales-skeleton-shimmer h-3.5 w-20 rounded" />
            <div class="sales-skeleton-shimmer h-3 w-24 rounded" />
          </div>
          <div class="divide-y divide-(--border-subtle)">
            <div v-for="n in 4" :key="`spec-sk-${n}`" class="flex items-center justify-between py-2.5">
              <div class="sales-skeleton-shimmer h-3.5 w-16 rounded" />
              <div class="sales-skeleton-shimmer h-3.5 w-28 rounded" />
            </div>
          </div>
        </div>
      </div>

      <!-- Sticky bottom action bar skeleton -->
      <div class="sales-fixed-bottom-bar px-3 pt-2.5 min-[360px]:px-4 sm:px-6">
        <div class="mx-auto max-w-3xl space-y-2 lg:max-w-5xl xl:max-w-6xl">
          <div class="flex items-center justify-between">
            <div class="sales-skeleton-shimmer h-3 w-28 rounded" />
            <div class="sales-skeleton-shimmer h-3 w-24 rounded" />
          </div>
          <div class="flex items-center gap-2 sm:gap-2.5">
            <div class="sales-skeleton-shimmer h-11 flex-1 rounded-lg" />
            <div class="sales-skeleton-shimmer h-11 flex-1 rounded-lg" />
          </div>
        </div>
      </div>
    </div>

    <!-- Error State (含安全区顶距) -->
    <div v-else-if="error" class="pt-[calc(5rem+env(safe-area-inset-top))] pb-12">
      <AsyncStatePanel state="error" :description="error" @retry="fetchDetail" />
    </div>

    <!-- Product Detail Content (Screen 04: 移动端单列安全顶距不压图；lg+ 左画廊 sticky 右规格双栏) -->
    <div
      v-else-if="product"
      class="pt-[calc(3.5rem+env(safe-area-inset-top))] lg:grid lg:grid-cols-12 lg:items-start lg:gap-8 lg:pt-[calc(4.5rem+env(safe-area-inset-top))]"
    >
      <!-- 1. Editorial 1:1 Uncropped Photo Gallery -->
      <div
        ref="heroGalleryWrapRef"
        class="-mx-3 min-[360px]:-mx-4 sm:mx-0 lg:sticky lg:top-[calc(4.5rem+env(safe-area-inset-top))] lg:col-span-6 xl:col-span-5"
      >
        <ProductImageGallery
          v-model="activeImageIndex"
          :images="galleryImages"
          :title="product.name"
          aspect="square"
          fit="contain"
          :show-expand-hint="false"
          frame-class="border-b border-(--border-subtle) sm:rounded-xl sm:border sm:border-(--border-color)"
          surface-bg-class="bg-(--bg-card)"
          :frame-style="heroFrameStyle"
          thumbnail-container-class="px-3 min-[360px]:px-4 sm:px-1.5"
          :hero-img-test-attr="true"
          :disable-track-scroll-anim="isHeroTransitioning"
        />
      </div>

      <div class="mt-5 space-y-5 lg:col-span-6 lg:mt-0 xl:col-span-7">

      <!-- 2. Editorial Product Header Block (Strict Sales Whitelist: No Cost Price) -->
      <section class="sales-detail-stagger space-y-2.5" style="--sales-detail-step: 0">
        <p
          v-if="eyebrowText"
          class="sales-editorial-mono text-[11px] font-medium tracking-[0.12em] text-(--sales-gold-deep) uppercase"
        >
          {{ eyebrowText }}
        </p>
        <h1
          tabindex="-1"
          data-sales-detail-heading="true"
          class="sales-editorial-serif text-2xl leading-snug font-medium text-(--text-main) focus:outline-none"
        >
          {{ product.name }}
        </h1>

        <!-- Editorial Retail Price Anchor (仅展示公开零售标价，绝不暴露进价/成本价；机械滚轮数字变动) -->
        <div
          v-if="formattedRetailPrice"
          data-testid="sales-detail-price"
          class="flex items-baseline gap-0.5 pt-0.5 text-(--text-main)"
        >
          <span class="sales-editorial-mono text-base font-medium text-(--text-secondary)">
            {{ formattedRetailPrice.symbol }}
          </span>
          <RollingNumber
            :value="formattedRetailPrice.int"
            class="sales-editorial-mono text-[28px] leading-none font-semibold tracking-[-0.02em] sm:text-[30px]"
          />
          <RollingNumber
            v-if="formattedRetailPrice.dec"
            :value="`${formattedRetailPrice.decimalSeparator}${formattedRetailPrice.dec}`"
            class="sales-editorial-mono text-base font-medium text-(--text-secondary)"
          />
        </div>

        <!-- Low-Saturation Semantic Live Inventory Pills -->
        <div class="flex flex-wrap items-center gap-2 pt-1">
          <span
            class="sales-editorial-mono inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium"
            :class="[
              activeAvailableQty > 0
                ? 'border-(--border-success) bg-(--color-success-bg) text-(--color-success-text)'
                : 'border-(--border-warning) bg-(--color-warning-bg) text-(--color-warning-text)',
            ]"
          >
            <span
              class="size-1.5 rounded-full"
              :class="activeAvailableQty > 0 ? 'bg-(--color-success)' : 'bg-(--color-warning)'"
            />
            <RollingNumber
              :value="
                activeAvailableQty > 0
                  ? t('sales.preorder.currentStockCount', { count: activeAvailableQty })
                  : t('sales.detail.zeroStockPreorderable', '当前无现货（0 件）· 支持预订')
              "
            />
          </span>
          <span
            v-if="activeReplenishmentQty > 0"
            class="sales-editorial-mono inline-flex items-center gap-1.5 rounded-full border border-(--border-warning) bg-(--color-warning-bg) px-3 py-1 text-xs font-medium text-(--color-warning-text)"
          >
            <span class="size-1.5 rounded-full bg-(--color-warning)" />
            <RollingNumber :value="t('sales.detail.replenishing', { count: activeReplenishmentQty })" />
          </span>
        </div>
      </section>

      <!-- 2.5 Upstream System & Supplier Lookup Codes Card（默认 1 组 + 更多折叠 + 逐个单独复制；未录入库存系统款号时回退展示原厂款号） -->
      <SalesUpstreamCodesCard
        :codes="activeUpstreamCodes"
        :matched-code="matchedCodeFromRoute"
        :fallback-supplier-code="fallbackSupplierCode"
      />

      <!-- 3. Multi-Dimension Variant Selector Card（仅明确为多规格商品时在水合期展示规格骨架，单规格商品绝不闪现后塌陷） -->
      <section
        v-if="
          hydratingVariants &&
          dimensionRows.length === 0 &&
          allVariants.length === 0 &&
          Number(product?.variantCount ?? 2) > 1
        "
        class="sales-detail-stagger space-y-3 rounded-xl border border-(--border-color) bg-(--bg-card) p-4 shadow-card sm:p-5"
        style="--sales-detail-step: 1"
      >
        <div class="sales-skeleton-shimmer h-3.5 w-24 rounded" />
        <div class="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
          <div v-for="n in 4" :key="n" class="sales-skeleton-shimmer h-15 rounded-lg" />
        </div>
      </section>

      <section
        v-else-if="dimensionRows.length > 0"
        class="sales-detail-stagger space-y-5 rounded-xl border border-(--border-color) bg-(--bg-card) p-4 shadow-card sm:p-5"
        style="--sales-detail-step: 1"
      >
        <div
          v-for="dim in dimensionRows"
          :key="dim.key"
          class="space-y-2.5 border-b border-(--border-subtle) pb-4 last:border-b-0 last:pb-0"
        >
          <div class="flex items-center justify-between gap-2">
            <h2 class="text-xs font-medium text-(--text-main)">
              {{ dim.label }}
              <span v-if="selectedOptions[dim.key]" class="font-normal text-(--text-secondary)">
                · {{ selectedOptions[dim.key] }}
              </span>
            </h2>
            <span
              v-if="!dim.isColor"
              aria-hidden="true"
              class="sales-editorial-mono text-[10px] tracking-[0.1em] text-(--text-muted) uppercase"
            >
              LIVE INVENTORY
            </span>
          </div>

          <!-- Color Dimension Pills with Swatch Dot (>=44px 触控热区，全量在售规格可选) -->
          <div v-if="dim.isColor" class="flex flex-wrap gap-2">
            <AppButton
              v-for="opt in dim.options"
              :key="opt.value"
              variant="surface"
              size="sm"
              shape="pill"
              :aria-pressed="selectedOptions[dim.key] === opt.value"
              :data-compatible="opt.compatible ? 'true' : 'false'"
              :title="
                opt.compatible
                  ? undefined
                  : t('sales.detail.autoSwitchVariantHint', '选择将自动切换至可用规格组合')
              "
              class="sales-spring-press h-auto min-h-11 px-3.5 py-2"
              :class="[
                selectedOptions[dim.key] === opt.value
                  ? 'border-(--color-primary) bg-(--bg-muted) font-semibold text-(--text-main)'
                  : !opt.compatible
                    ? 'border-dashed border-(--border-color) text-(--text-muted) opacity-80'
                    : 'border-(--border-color) text-(--text-secondary)',
              ]"
              @click="selectDimensionValue(dim.key, opt.value)"
            >
              <span class="inline-flex items-center gap-2 text-xs">
                <SalesColorSwatch :label="opt.value" size="sm" />
                <span>{{ opt.value }}</span>
                <span
                  v-if="opt.available <= 0"
                  class="rounded bg-(--color-warning-bg) px-1.5 py-0.5 text-[10px] font-normal text-(--color-warning-text)"
                >
                  {{ t('sales.stock.preorderBadge', '预订') }}
                </span>
              </span>
            </AppButton>
          </div>

          <!-- Size / Spec Matrix (移动端 2 列防挤压，内部显式垂直堆叠杜绝文案粘连) -->
          <div v-else class="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
            <AppButton
              v-for="opt in dim.options"
              :key="opt.value"
              :variant="selectedOptions[dim.key] === opt.value ? 'primary' : 'surface'"
              size="md"
              block
              :aria-pressed="selectedOptions[dim.key] === opt.value"
              :data-compatible="opt.compatible ? 'true' : 'false'"
              :title="
                opt.compatible
                  ? undefined
                  : t('sales.detail.autoSwitchVariantHint', '选择将自动切换至可用规格组合')
              "
              class="sales-variant-btn sales-spring-press h-auto min-h-15 px-3 py-2.5 text-left"
              :class="
                selectedOptions[dim.key] === opt.value
                  ? 'border border-(--color-primary)'
                  : !opt.compatible
                    ? 'border-dashed border-(--border-color) bg-(--bg-muted)/40 text-(--text-secondary) opacity-80'
                    : opt.available > 0
                      ? 'border-(--border-color) bg-(--bg-card) text-(--text-main)'
                      : 'border-dashed border-(--border-warning) bg-(--bg-card) text-(--text-main)'
              "
              @click="selectDimensionValue(dim.key, opt.value)"
            >
              <span class="flex w-full min-w-0 flex-col items-start gap-1 text-left">
                <span class="w-full truncate text-sm leading-tight font-semibold">
                  {{ opt.value }}
                </span>
                <span
                  class="sales-editorial-mono w-full truncate text-[11px] leading-tight"
                  :class="
                    selectedOptions[dim.key] === opt.value
                      ? 'text-(--text-inverse)/85'
                      : opt.available > 0
                        ? 'text-(--color-success-text)'
                        : 'text-(--color-warning-text)'
                  "
                >
                  {{
                    opt.available > 0
                      ? `${t('sales.stock.inStock', '现货')} ${opt.available}`
                      : opt.replenishment > 0
                        ? `${t('sales.stock.outOfStockShort', '无现货')} · ${t('sales.stock.replenishing', '在途')} +${opt.replenishment}`
                        : t('sales.stock.outOfStockPreorderShort', '无现货 · 可订')
                  }}
                </span>
              </span>
            </AppButton>
          </div>
        </div>
      </section>

      <!-- Fallback Flat Variant Selector (仅存在多个无维度变体需切换时展示，单变体不占冗余空间) -->
      <section
        v-else-if="allVariants.length > 1"
        class="sales-detail-stagger space-y-3 rounded-xl border border-(--border-color) bg-(--bg-card) p-4 shadow-card"
        style="--sales-detail-step: 1"
      >
        <h2 class="text-xs font-medium text-(--text-secondary)">
          {{ t('sales.detail.selectVariantAll', '选择预订规格') }}
        </h2>
        <div class="grid grid-cols-2 gap-2.5">
          <AppButton
            v-for="variant in allVariants"
            :key="variant.id"
            :variant="selectedVariant?.id === variant.id ? 'primary' : 'surface'"
            size="md"
            block
            :aria-pressed="selectedVariant?.id === variant.id"
            class="sales-variant-btn sales-spring-press h-auto min-h-15 px-3 py-2.5 text-left"
            :class="
              selectedVariant?.id === variant.id
                ? 'border border-(--color-primary)'
                : Number(variant.available_quantity || 0) > 0
                  ? 'border-(--border-color)'
                  : 'border-dashed border-(--border-warning)'
            "
            @click="selectFlatVariant(variant.id)"
          >
            <span class="flex w-full min-w-0 flex-col items-start gap-1 text-left">
              <span class="sales-editorial-mono w-full truncate text-xs leading-tight font-semibold">
                {{ variant.sku || variant.id }}
              </span>
              <span
                class="sales-editorial-mono w-full truncate text-[11px] leading-tight"
                :class="
                  selectedVariant?.id === variant.id
                    ? 'opacity-85'
                    : Number(variant.available_quantity || 0) > 0
                      ? 'text-(--color-success-text)'
                      : 'text-(--color-warning-text)'
                "
              >
                {{
                  Number(variant.available_quantity || 0) > 0
                    ? `${t('sales.stock.inStock', '现货')} ${variant.available_quantity}`
                    : t('sales.stock.outOfStockPreorderShort', '无现货 · 可订')
                }}
              </span>
            </span>
          </AppButton>
        </div>
      </section>

      <!-- 3.5 Editorial Pre-Order Quantity Card（水合期间先渲染等高骨架占位，就绪后原地平滑替换零 CLS） -->
      <section
        v-if="hydratingVariants && !selectedVariant"
        aria-hidden="true"
        data-testid="detail-qty-skeleton"
        class="space-y-3.5 rounded-xl border border-(--border-color) bg-(--bg-card) p-4 shadow-card sm:p-5"
      >
        <div class="flex items-center justify-between gap-2">
          <div class="sales-skeleton-shimmer h-3.5 w-24 rounded" />
          <div class="sales-skeleton-shimmer h-3 w-28 rounded" />
        </div>
        <div class="flex items-center justify-between gap-3 rounded-lg bg-(--bg-muted) p-3.5">
          <div class="space-y-2">
            <div class="sales-skeleton-shimmer h-3 w-28 rounded" />
            <div class="sales-skeleton-shimmer h-5 w-20 rounded" />
          </div>
          <div class="sales-skeleton-shimmer h-10 w-28 rounded-lg" />
        </div>
        <div class="sales-skeleton-shimmer h-11 w-full rounded-lg" />
      </section>

      <section
        v-else-if="selectedVariant"
        class="sales-detail-stagger space-y-3.5 rounded-xl border border-(--border-color) bg-(--bg-card) p-4 shadow-card sm:p-5"
        style="--sales-detail-step: 1.5"
      >
        <div class="flex items-center justify-between gap-2">
          <h2 class="text-xs font-medium text-(--text-main)">
            {{ t('sales.detail.preorderQtyTitle', '预订数量设置') }}
          </h2>
          <span
            aria-hidden="true"
            class="sales-editorial-mono text-[10px] tracking-[0.1em] text-(--text-muted) uppercase"
          >
            EXTRA PRE-ORDER QTY
          </span>
        </div>

        <div class="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-(--bg-muted) p-3.5">
          <!-- 左：只读当前实时现货 -->
          <div class="min-w-0 space-y-0.5">
            <p class="text-[11px] text-(--text-secondary)">
              {{ t('sales.preorder.liveStockRefLabel', '当前现货参考（只读）') }}
            </p>
            <p
              class="sales-editorial-mono text-base font-semibold"
              :class="
                activeAvailableQty > 0
                  ? 'text-(--color-success-text)'
                  : 'text-(--color-warning-text)'
              "
            >
              {{
                activeAvailableQty > 0
                  ? t('sales.preorder.stockUnitsCount', { count: activeAvailableQty })
                  : t('sales.preorder.zeroUnitsShort', '0 件（无现货）')
              }}
            </p>
            <p v-if="activeReplenishmentQty > 0" class="sales-editorial-mono text-[11px] text-(--text-muted)">
              {{ t('sales.detail.replenishing', { count: activeReplenishmentQty }) }}
            </p>
          </div>

          <!-- 右：可填写「本次需额外预订数量」 -->
          <div class="flex flex-col items-end gap-1.5">
            <span class="text-xs font-medium text-(--text-main)">
              {{ t('sales.preorder.extraPreorderQtyLabel', '本次需额外预订数量') }}
            </span>
            <SalesQuantityStepper
              v-model="preorderQty"
              :min="1"
              :max="99999"
              :aria-label="t('sales.preorder.extraPreorderQtyLabel', '本次需额外预订数量')"
              :decrease-label="t('common.decrease', '减少')"
              :increase-label="t('common.increase', '增加')"
            />
          </div>
        </div>

        <!-- 门店本地现货与兄弟门店跨店可见提示（按全局三档策略与门店授权裁剪） -->
        <div
          v-if="hasStoreInventoryHint"
          data-testid="sales-store-inventory-card"
          class="space-y-2 rounded-lg border border-(--border-subtle) bg-(--bg-page) px-3.5 py-2.5 text-xs"
        >
          <div v-if="selectedOwnStores.length > 0" class="flex flex-wrap items-center gap-1.5">
            <span class="inline-flex items-center gap-1 font-medium text-(--text-main)">
              <AppIcon name="building-storefront" class="size-3.5 text-(--text-secondary)" />
              {{ t('sales.detail.ownStoreStockLabel', '本店现货') }}
            </span>
            <span
              v-for="st in selectedOwnStores"
              :key="`own-${st.storeId}`"
              class="sales-editorial-mono inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium"
              :class="
                st.inStock
                  ? 'bg-(--color-success-bg) text-(--color-success-text)'
                  : 'bg-(--bg-muted) text-(--text-muted)'
              "
            >
              {{
                st.inStock
                  ? t('sales.detail.storeStockExactPill', '{name} {count} 件', {
                      name: st.storeName,
                      count: st.onHand,
                    })
                  : t('sales.detail.storeStockZeroPill', '{name} 无现货', { name: st.storeName })
              }}
            </span>
          </div>

          <div v-if="selectedPeerStores.length > 0" class="flex flex-wrap items-center gap-1.5">
            <span class="inline-flex items-center gap-1 font-medium text-(--text-secondary)">
              <AppIcon name="arrows-right-left" class="size-3.5 text-(--sales-gold-deep)" />
              {{ t('sales.detail.peerStoreStockLabel', '兄弟门店有货') }}
            </span>
            <span
              v-for="peer in selectedPeerStores"
              :key="`peer-${peer.storeId}`"
              class="sales-editorial-mono inline-flex items-center rounded-full border border-(--border-color) bg-(--bg-card) px-2 py-0.5 text-[11px] font-medium text-(--text-main)"
            >
              {{
                peer.onHand !== undefined && peer.onHand !== null
                  ? t('sales.detail.storeStockExactPill', '{name} {count} 件', {
                      name: peer.storeName,
                      count: peer.onHand,
                    })
                  : t('sales.detail.storeStockAvailablePill', '{name} · 有货', {
                      name: peer.storeName,
                    })
              }}
            </span>
          </div>
        </div>

        <!-- 口语化数字含义说明，保持克制中性色调避免整页警告色过载 -->
        <div
          class="flex items-start gap-2 rounded-lg border border-(--border-subtle) bg-(--bg-page) px-3 py-2 text-xs leading-relaxed text-(--text-secondary)"
        >
          <AppIcon
            name="information-circle"
            class="mt-0.5 size-4 shrink-0 text-(--sales-gold-deep)"
          />
          <p>
            {{
              activeAvailableQty > 0
                ? t('sales.preorder.extraQtyExplanationWithStock', {
                    stock: activeAvailableQty,
                    qty: preorderQty,
                  })
                : t('sales.preorder.extraQtyExplanationZeroStock', {
                    qty: preorderQty,
                  })
            }}
          </p>
        </div>

        <!-- 若该规格已在预订袋中，平滑呈现快速入口 -->
        <Transition name="sales-fade">
          <div
            v-if="selectedVariantBagQty > 0"
            class="flex items-center justify-between gap-2 rounded-md border border-(--border-subtle) bg-(--bg-page) px-3 py-1.5 text-xs"
          >
            <span class="text-(--text-secondary)">
              {{ t('sales.detail.alreadyInBagHint', { count: selectedVariantBagQty }) }}
            </span>
            <AppButton variant="link" size="sm" class="min-h-11 text-xs" @click="openPreorderBag">
              {{ t('sales.bag.viewBag', '查看预订袋') }}
            </AppButton>
          </div>
        </Transition>
      </section>

      <!-- 4. Architectural Specification Sheet -->
      <section
        class="sales-detail-stagger rounded-xl border border-(--border-color) bg-(--bg-card) p-4 shadow-card sm:p-5"
        style="--sales-detail-step: 2"
      >
        <div class="mb-3 flex items-center justify-between">
          <h2 class="text-xs font-medium text-(--text-main)">
            {{ t('sales.detail.specifications', '规格参数') }}
          </h2>
          <span
            aria-hidden="true"
            class="sales-editorial-mono text-[10px] tracking-[0.1em] text-(--text-muted) uppercase"
          >
            SPECIFICATION
          </span>
        </div>

        <dl class="divide-y divide-(--border-subtle) text-xs">
          <div
            v-for="row in specificationRows"
            :key="row.label"
            class="flex items-start justify-between gap-4 py-2.5"
          >
            <dt class="shrink-0 text-(--text-secondary)">{{ row.label }}</dt>
            <dd class="min-w-0 break-words text-right font-medium text-(--text-main)">
              {{ row.value }}
            </dd>
          </div>
        </dl>

        <p v-if="product.description" class="mt-3 border-t border-(--border-subtle) pt-3 text-xs leading-relaxed text-(--text-secondary)">
          {{ product.description }}
        </p>
      </section>
      </div>

      <!-- 5. Sticky Bottom Action Bar（固定吸底 + 实时现货/额外预订双摘要 + 加入预订袋瞬时勾号反馈） -->
      <div class="sales-fixed-bottom-bar px-3 pt-2.5 min-[360px]:px-4 sm:px-6">
        <div class="mx-auto max-w-3xl space-y-2 lg:max-w-5xl xl:max-w-6xl">
          <div class="flex items-center justify-between gap-2 text-[11px]">
            <span class="truncate text-(--text-secondary)">
              {{ selectedSpecSummary }}
            </span>
            <span
              class="sales-editorial-mono shrink-0 font-medium"
              :class="[
                hydratingVariants
                  ? 'text-(--text-muted)'
                  : !selectedVariant
                    ? 'text-(--text-muted)'
                    : activeAvailableQty > 0
                      ? 'text-(--color-success-text)'
                      : 'text-(--color-warning-text)',
              ]"
            >
              <RollingNumber :value="bottomBarStatusText" />
            </span>
          </div>

          <div class="flex items-center gap-2 sm:gap-2.5">
            <AppButton
              variant="surface"
              size="lg"
              data-testid="detail-add-to-bag-btn"
              :disabled="!canCreatePreOrder"
              class="sales-spring-press h-auto min-h-11 min-w-0 flex-1 px-2.5 py-2 text-xs font-medium min-[380px]:px-3 min-[380px]:text-sm"
              :class="
                justAddedToBag
                  ? 'border-(--border-success) bg-(--color-success-bg) text-(--color-success-text)'
                  : ''
              "
              @click="handleAddToBag"
            >
              <template #icon-left>
                <AppIcon
                  v-if="justAddedToBag"
                  name="check"
                  class="sales-chip-check size-4 shrink-0"
                />
                <AppIcon v-else name="shopping-bag" class="size-4 shrink-0" />
              </template>
              <span class="truncate">
                {{
                  selectedVariantBagQty > 0
                    ? t('sales.detail.addMoreToBag', { count: selectedVariantBagQty })
                    : t('sales.detail.addToBag', '加入预订袋')
                }}
              </span>
            </AppButton>

            <AppButton
              variant="primary"
              size="lg"
              :disabled="!canCreatePreOrder"
              :loading="hydratingVariants && !selectedVariant"
              :loading-text="t('sales.detail.syncingStock', '同步实时库存中...')"
              class="sales-spring-press h-auto min-h-11 min-w-0 flex-1 px-2.5 py-2 text-xs font-medium min-[380px]:px-3 min-[380px]:text-sm"
              @click="goCreatePreOrder"
            >
              <span class="truncate">{{ primaryCtaLabel }}</span>
            </AppButton>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, reactive, computed, watch, inject, onBeforeUnmount } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from '@/composables/useI18n';
import { useToast } from '@/composables/useToast';
import { useSalesProducts } from '@/composables/useSalesProducts';
import {
  extractVariantSpecFields,
  useSalesPreorderBag,
} from '@/composables/sales/useSalesPreorderBag';
import { useSalesFlyToBag } from '@/composables/sales/useSalesFlyToBag';
import { useSalesFavorites } from '@/composables/sales/useSalesFavorites';
import { useSalesProductActions } from '@/composables/sales/useSalesProductActions';
import {
  SALES_HERO_TRANSITION_NAME,
  getSeedProduct,
  navigateBackFromProductDetail,
  navigateSalesWithMotion,
  useSalesTransition,
} from '@/composables/sales/useSalesTransition';
import { useSalesScrollChrome } from '@/composables/sales/useSalesScrollChrome';
import { formatEditorialPrice, resolveSalesImageUrl } from '@/utils/sales-editorial';
import { parseJsonObject } from '@/utils/json';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import BurstLikeButton from '@/components/ui/BurstLikeButton.vue';
import InteractiveBadge from '@/components/ui/InteractiveBadge.vue';
import RollingNumber from '@/components/ui/RollingNumber.vue';
import AsyncStatePanel from '@/components/common/AsyncStatePanel.vue';
import ProductImageGallery from '@/design-system/composed/ProductImageGallery.vue';
import SalesColorSwatch from '@/design-system/composed/sales/SalesColorSwatch.vue';
import SalesQuantityStepper from '@/design-system/composed/sales/SalesQuantityStepper.vue';
import SalesUpstreamCodesCard from '@/components/sales/SalesUpstreamCodesCard.vue';

const COLOR_KEYWORDS = ['color', 'colour', '颜色', '顏色', '色号'];

const route = useRoute();
const router = useRouter();
const salesContext = inject('salesContext', {});
const activeSalesStoreId = salesContext?.activeSalesStoreId || ref(null);
const { t, locale } = useI18n();
const { addToast } = useToast();
const { loadSalesProduct, error } = useSalesProducts();
const { activeHeroProductId } = useSalesTransition();
const { heroCollapsed: scrollHeroCollapsed } = useSalesScrollChrome({
  heroThreshold: 240,
  includeSafeAreaTop: true,
});
const {
  totalPreorderQty: bagTotalQty,
  getItemQty: getBagItemQty,
  openDrawer: openPreorderBag,
} = useSalesPreorderBag();
const {
  bagCatching,
  bagCatchPulse,
  resolveDisplayBagQty,
} = useSalesFlyToBag();
const displayBagTotalQty = computed(() => resolveDisplayBagQty(bagTotalQty.value));
const {
  isFavorited,
  isProductPending,
} = useSalesFavorites();
const { addVariantToPreorderBag, handleToggleProductFavorite } = useSalesProductActions();

const isCurrentProductFavorited = computed(() =>
  Boolean(product.value?.id && isFavorited(product.value.id))
);

const handleDetailFavoriteClick = async () => {
  if (!product.value?.id) return;
  await handleToggleProductFavorite(product.value, { notifyOnSuccess: true });
};

const loading = ref(true);
const hydratingVariants = ref(false);
const product = ref(null);
const selectedOptions = reactive({});
const selectedVariantId = ref('');
const preorderQty = ref(1);
const activeImageIndex = ref(0);
const justAddedToBag = ref(false);
const heroGalleryWrapRef = ref(null);
const observerHeroCollapsed = ref(null);
let detailRequestId = 0;
let addedFeedbackTimer = null;
let heroObserver = null;
let consumedSeedForProductId = '';

// 优先通过 IntersectionObserver 按实际主图容器尺寸动态感知顶栏折叠，回退至滚动阈值
const heroCollapsed = computed(() =>
  observerHeroCollapsed.value !== null ? observerHeroCollapsed.value : scrollHeroCollapsed.value
);

const disconnectHeroObserver = () => {
  if (heroObserver) {
    heroObserver.disconnect();
    heroObserver = null;
  }
};

const readSafeAreaTopPx = () => {
  if (typeof window === 'undefined' || typeof getComputedStyle !== 'function') return 0;
  try {
    const raw = getComputedStyle(document.documentElement)
      .getPropertyValue('--sales-safe-area-top')
      .trim();
    const parsed = Number.parseFloat(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  } catch {
    return 0;
  }
};

watch(heroGalleryWrapRef, (el) => {
  disconnectHeroObserver();
  if (!el || typeof IntersectionObserver !== 'function') {
    observerHeroCollapsed.value = null;
    return;
  }
  const safeTop = Math.round(readSafeAreaTopPx());
  const topOffset = 64 + safeTop;
  const collapseBottom = 72 + safeTop;
  heroObserver = new IntersectionObserver(
    (entries) => {
      const entry = entries[0];
      if (!entry) return;
      observerHeroCollapsed.value =
        !entry.isIntersecting && entry.boundingClientRect.bottom <= collapseBottom;
    },
    {
      rootMargin: `-${topOffset}px 0px 0px 0px`,
      threshold: 0,
    }
  );
  heroObserver.observe(el);
});

const productId = computed(() => String(route.params.id || ''));
const isHeroTransitioning = computed(
  () => Boolean(productId.value && activeHeroProductId.value === productId.value)
);
const heroFrameStyle = computed(() => {
  if (!isHeroTransitioning.value) return undefined;
  return { viewTransitionName: SALES_HERO_TRANSITION_NAME };
});

const allVariants = computed(() =>
  Array.isArray(product.value?.variants) ? product.value.variants : []
);

const normalizedVariants = computed(() =>
  allVariants.value.map((variant) => ({
    ...variant,
    _options: parseJsonObject(variant.options_values, {}),
    _available: Number(variant.available_quantity ?? variant.stock_quantity ?? 0),
    _replenishment: Number(variant.replenishment_quantity ?? 0),
  }))
);

const selectedVariant = computed(() => {
  if (selectedVariantId.value) {
    const exact = normalizedVariants.value.find((v) => v.id === selectedVariantId.value);
    if (exact) return exact;
  }
  const activeKeys = Object.keys(selectedOptions).filter((k) => selectedOptions[k]);
  if (activeKeys.length > 0) {
    const matched = normalizedVariants.value.find((variant) =>
      activeKeys.every((k) => String(variant._options?.[k] || '') === String(selectedOptions[k]))
    );
    if (matched) return matched;
  }
  return (
    normalizedVariants.value.find((v) => v._available > 0) ||
    normalizedVariants.value[0] ||
    null
  );
});

const dimensionRows = computed(() => {
  if (!product.value) return [];
  const dims = Array.isArray(product.value.dimensions) ? product.value.dimensions : [];
  const dimMap = product.value.dimension_map || {};
  const keys =
    dims.length > 0
      ? dims.map((d) => ({ key: d.id, label: d.name }))
      : [
          ...new Set(
            normalizedVariants.value.flatMap((v) => Object.keys(v._options || {}))
          ),
        ].map((key) => ({ key, label: dimMap[key] || key }));

  return keys
    .map(({ key, label }) => {
      const lower = String(label || key).toLowerCase();
      const isColor = COLOR_KEYWORDS.some((kw) => lower.includes(kw));
      const valueList = [
        ...new Set(
          normalizedVariants.value
            .map((v) => String(v._options?.[key] || '').trim())
            .filter(Boolean)
        ),
      ];
      if (valueList.length === 0) return null;

      const options = valueList.map((val) => {
        const compatibleVariants = normalizedVariants.value.filter((v) => {
          if (String(v._options?.[key] || '').trim() !== val) return false;
          for (const [otherKey, otherVal] of Object.entries(selectedOptions)) {
            if (otherKey === key || !otherVal) continue;
            if (String(v._options?.[otherKey] || '').trim() !== String(otherVal)) {
              return false;
            }
          }
          return true;
        });

        const fallbackVariants = normalizedVariants.value.filter(
          (v) => String(v._options?.[key] || '').trim() === val
        );
        const pool = compatibleVariants.length > 0 ? compatibleVariants : fallbackVariants;
        const available = pool.reduce((sum, v) => sum + Math.max(0, v._available), 0);
        const replenishment = pool.reduce((sum, v) => sum + Math.max(0, v._replenishment), 0);
        return {
          value: val,
          available,
          replenishment,
          compatible: compatibleVariants.length > 0,
          selectable: pool.length > 0,
        };
      });

      return { key, label, isColor, options };
    })
    .filter(Boolean);
});

const galleryImages = computed(() => {
  const urls = [];
  const pushUnique = (raw) => {
    const resolved = resolveSalesImageUrl(raw);
    if (resolved && !urls.includes(resolved)) urls.push(resolved);
  };
  if (selectedVariant.value?.primaryImage) {
    pushUnique(selectedVariant.value.primaryImage);
  }
  if (Array.isArray(selectedVariant.value?.images)) {
    selectedVariant.value.images.forEach((img) => pushUnique(img?.image_id || img?.url || img));
  }
  if (product.value?.primaryImage) {
    pushUnique(product.value.primaryImage);
  }
  if (Array.isArray(product.value?.images)) {
    product.value.images.forEach((img) => pushUnique(img));
  }
  return urls;
});

const activeImageUrl = computed(
  () => galleryImages.value[activeImageIndex.value] || galleryImages.value[0] || ''
);

const eyebrowText = computed(() =>
  [product.value?.brand, product.value?.series].filter(Boolean).join(' · ')
);

const activeSku = computed(
  () => selectedVariant.value?.sku || product.value?.sku || ''
);

const activeUpstreamCodes = computed(() => {
  if (Array.isArray(selectedVariant.value?.upstream_codes) && selectedVariant.value.upstream_codes.length > 0) {
    return selectedVariant.value.upstream_codes;
  }
  if (Array.isArray(product.value?.upstream_codes) && product.value.upstream_codes.length > 0) {
    return product.value.upstream_codes;
  }
  if (product.value?.primaryUpstreamCode?.system_code) {
    return [product.value.primaryUpstreamCode];
  }
  return [];
});

const fallbackSupplierCode = computed(() =>
  String(product.value?.spu || activeSku.value || '').trim()
);

const activeRetailPrice = computed(() => {
  const candidates = [
    selectedVariant.value?.price,
    product.value?.price,
    activeUpstreamCodes.value[0]?.standard_price,
  ];
  for (const raw of candidates) {
    if (raw === null || raw === undefined || raw === '') continue;
    const num = Number(raw);
    if (Number.isFinite(num) && num > 0) return num;
  }
  return null;
});

const formattedRetailPrice = computed(() =>
  formatEditorialPrice(
    activeRetailPrice.value,
    product.value?.currency || 'CNY',
    locale?.value || 'zh-CN'
  )
);

const collapsedSubline = computed(() => {
  const parts = [];
  if (formattedRetailPrice.value) {
    parts.push(formattedRetailPrice.value.fullText);
  }
  if (activeSku.value) {
    parts.push(activeSku.value);
  }
  return parts.join(' · ');
});

const activeAvailableQty = computed(() => {
  if (selectedVariant.value) return Math.max(0, selectedVariant.value._available);
  if (normalizedVariants.value.length > 0) {
    return normalizedVariants.value.reduce((sum, v) => sum + Math.max(0, v._available), 0);
  }
  return Math.max(0, Number(product.value?.availableQuantity ?? 0));
});

const activeReplenishmentQty = computed(() => {
  if (selectedVariant.value) return Math.max(0, selectedVariant.value._replenishment);
  if (normalizedVariants.value.length > 0) {
    return normalizedVariants.value.reduce((sum, v) => sum + Math.max(0, v._replenishment), 0);
  }
  return Math.max(0, Number(product.value?.replenishmentQuantity ?? 0));
});

const selectedStoreInventory = computed(() => selectedVariant.value?.store_inventory || null);
const selectedOwnStores = computed(() =>
  Array.isArray(selectedStoreInventory.value?.ownStores)
    ? selectedStoreInventory.value.ownStores
    : []
);
const selectedPeerStores = computed(() =>
  Array.isArray(selectedStoreInventory.value?.peerStores)
    ? selectedStoreInventory.value.peerStores
    : []
);
const hasStoreInventoryHint = computed(
  () => selectedOwnStores.value.length > 0 || selectedPeerStores.value.length > 0
);

const canCreatePreOrder = computed(() => Boolean(selectedVariant.value));

const primaryCtaLabel = computed(() => {
  if (canCreatePreOrder.value) {
    return t('sales.detail.orderNowWithQty', { qty: preorderQty.value });
  }
  if (hydratingVariants.value) {
    return t('sales.detail.syncingStock', '同步实时库存中...');
  }
  return t('sales.detail.noActiveVariant', '当前暂无可选在售规格');
});

const bottomBarStatusText = computed(() => {
  if (hydratingVariants.value) {
    return t('sales.detail.syncingStock', '同步实时库存中...');
  }
  if (!selectedVariant.value) {
    return t('sales.detail.noActiveVariant', '当前暂无可选在售规格');
  }
  if (activeAvailableQty.value > 0) {
    return t('sales.detail.bottomBarWithStock', {
      stock: activeAvailableQty.value,
      qty: preorderQty.value,
    });
  }
  return t('sales.detail.bottomBarZeroStock', { qty: preorderQty.value });
});

const matchedCodeFromRoute = computed(() => String(route.query?.matchedCode || '').trim());

const selectedVariantBagQty = computed(() => {
  if (!product.value?.id || !selectedVariant.value?.id) return 0;
  return getBagItemQty(product.value.id, selectedVariant.value.id);
});

const selectedSpecSummary = computed(() => {
  const picked = Object.values(selectedOptions).filter(Boolean);
  if (picked.length > 0) {
    return `${t('sales.detail.selectedPrefix', '已选')} · ${picked.join(' / ')}`;
  }
  if (activeSku.value) {
    return `SKU: ${activeSku.value}`;
  }
  return product.value?.name || '';
});

const specificationRows = computed(() => {
  if (!product.value) return [];
  const rows = [];
  if (product.value.category) rows.push({ label: t('sales.filter.category', '品类'), value: product.value.category });
  if (product.value.brand) rows.push({ label: t('sales.filter.brand', '品牌'), value: product.value.brand });
  if (product.value.series) rows.push({ label: t('sales.filter.series', '系列'), value: product.value.series });
  if (product.value.spu) rows.push({ label: 'SPU', value: product.value.spu });

  const specs = parseJsonObject(product.value.specifications, {});
  for (const [k, v] of Object.entries(specs || {})) {
    if (v === undefined || v === null || String(v).trim() === '') continue;
    rows.push({ label: k, value: String(v) });
  }
  return rows;
});

const resetSelectionState = () => {
  Object.keys(selectedOptions).forEach((k) => delete selectedOptions[k]);
  selectedVariantId.value = '';
  preorderQty.value = 1;
  justAddedToBag.value = false;
  clearTimeout(addedFeedbackTimer);
};

const syncSelectionFromVariant = (variant) => {
  Object.keys(selectedOptions).forEach((k) => delete selectedOptions[k]);
  if (!variant) {
    selectedVariantId.value = '';
    return;
  }
  selectedVariantId.value = variant.id;
  for (const [k, v] of Object.entries(variant._options || {})) {
    if (v) selectedOptions[k] = String(v);
  }
};

const selectFlatVariant = (variantId) => {
  selectedVariantId.value = variantId;
};

const selectDimensionValue = (dimKey, val) => {
  selectedOptions[dimKey] = val;
  // 无现货在售规格同样可直接精准选中，不再跳回其他有货组合
  const exactMatch = normalizedVariants.value.find((v) =>
    Object.entries(selectedOptions).every(
      ([k, optVal]) => !optVal || String(v._options?.[k] || '') === String(optVal)
    )
  );
  if (exactMatch) {
    selectedVariantId.value = exactMatch.id;
    activeImageIndex.value = 0;
    preorderQty.value = 1;
    return;
  }
  const fallbackMatch = normalizedVariants.value.find(
    (v) => String(v._options?.[dimKey] || '') === String(val)
  );
  if (fallbackMatch) {
    syncSelectionFromVariant(fallbackMatch);
    activeImageIndex.value = 0;
    preorderQty.value = 1;
    const switchedSpec = Object.values(fallbackMatch._options || {})
      .filter(Boolean)
      .join(' / ');
    if (switchedSpec && typeof addToast === 'function') {
      addToast({
        message: t('sales.detail.autoSwitchedVariantToast', { spec: switchedSpec }),
        type: 'info',
      });
    }
  }
};

const fetchDetail = async () => {
  const requestId = ++detailRequestId;
  // 切换商品时立即清理上一款商品的规格选态与数量，避免 hydrate 期间底栏残留旧信息
  resetSelectionState();
  observerHeroCollapsed.value = null;

  if (!productId.value) {
    product.value = null;
    loading.value = false;
    hydratingVariants.value = false;
    return;
  }

  // 若从列表卡片经共享元素转场首次进入，第 0 帧即预热主图与头部信息，杜绝骨架屏闪断转场；
  // 手动点击错误重试时不再复用残缺 seed，而是走完整加载骨架恢复
  const canUseSeed = consumedSeedForProductId !== productId.value;
  const seeded = canUseSeed ? getSeedProduct(productId.value) : null;
  if (seeded) {
    consumedSeedForProductId = productId.value;
    product.value = seeded;
    activeImageIndex.value = 0;
    loading.value = false;
    hydratingVariants.value = true;
  } else {
    product.value = null;
    loading.value = true;
    hydratingVariants.value = false;
  }

  const data = await loadSalesProduct(productId.value, {
    includeOutOfStock: true,
    ...(activeSalesStoreId?.value ? { storeId: activeSalesStoreId.value } : {}),
  });
  if (requestId !== detailRequestId) return;
  if (data) {
    product.value = data;
    activeImageIndex.value = 0;
    const preferred =
      normalizedVariants.value.find((v) => v._available > 0) ||
      normalizedVariants.value[0] ||
      null;
    syncSelectionFromVariant(preferred);
  } else if (!seeded) {
    product.value = null;
  }
  loading.value = false;
  hydratingVariants.value = false;
};

const handleBack = () => {
  navigateBackFromProductDetail(router, productId.value, '/sales');
};

const handleAddToBag = (sourceEvent) => {
  if (!product.value || !selectedVariant.value) return;
  const spec = extractVariantSpecFields(
    selectedVariant.value._options,
    product.value.dimension_map || {}
  );
  const stock = activeAvailableQty.value;
  const qty = Math.max(1, Math.trunc(Number(preorderQty.value || 1)));
  const res = addVariantToPreorderBag(
    {
      productId: product.value.id,
      variantId: selectedVariant.value.id,
      productName: product.value.name,
      brand: product.value.brand || '',
      series: product.value.series || '',
      category: product.value.category || '',
      sku: activeSku.value,
      specLabel: spec.specLabel,
      color: spec.color,
      size: spec.size,
      material: spec.material,
      imageUrl: activeImageUrl.value || null,
      unitPrice: activeRetailPrice.value,
      currency: selectedVariant.value.currency || product.value.currency || 'CNY',
      availableStock: stock,
      replenishmentQuantity: activeReplenishmentQty.value,
      preorderQty: qty,
    },
    { sourceEvent }
  );
  if (!res.ok) return;
  justAddedToBag.value = true;
  clearTimeout(addedFeedbackTimer);
  addedFeedbackTimer = setTimeout(() => {
    justAddedToBag.value = false;
  }, 1400);
};

const goCreatePreOrder = () => {
  if (!product.value || !selectedVariant.value) return;
  navigateSalesWithMotion(
    router,
    {
      name: 'SalesCreate',
      query: {
        productId: product.value.id,
        variantId: selectedVariant.value.id,
        qty: String(Math.max(1, Math.trunc(Number(preorderQty.value || 1)))),
      },
    },
    'forward'
  );
};

watch(selectedVariantId, () => {
  preorderQty.value = 1;
});

watch(
  [productId, () => activeSalesStoreId?.value || null],
  ([nextPid], [prevPid]) => {
    if (nextPid !== prevPid) {
      consumedSeedForProductId = '';
    }
    void fetchDetail();
  },
  { immediate: true }
);

onBeforeUnmount(() => {
  detailRequestId += 1;
  clearTimeout(addedFeedbackTimer);
  disconnectHeroObserver();
});
</script>

<style scoped>
/* 穿透 AppButton 内置内容包装 span，使尺码名与库存两行垂直堆叠且不横向粘连 */
.sales-variant-btn :deep(> span) {
  display: block;
  width: 100%;
  min-width: 0;
}
</style>
