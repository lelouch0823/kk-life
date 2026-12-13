<template>
  <!-- Grid Mode: Editorial 1:1 Uncropped Card (Screen 01) -->
  <TiltSurface
    v-if="layout === 'grid'"
    :active="!isHeroTransitioning"
    :max-tilt="3"
    class="relative rounded-lg"
  >
    <!-- 独立浮层 Halo 粒子收藏按钮（位于 overflow-hidden 卡片外，火花与冲击波不被裁切且无按钮嵌套） -->
    <BurstLikeButton
      v-if="showFavorite"
      data-testid="sales-card-favorite-btn"
      size="sm"
      variant="frosted"
      :active="favorited"
      :disabled="favoritePending"
      :aria-label="
        favorited
          ? t('sales.favorites.unfavoriteAria', '取消收藏')
          : t('sales.favorites.favoriteAria', '收藏商品')
      "
      class="!absolute top-2 right-2 z-20"
      @click.stop="$emit('toggle-favorite', product)"
    />

    <article
      class="sales-product-card-cq sales-card-surface sales-stagger-item group relative flex h-full flex-col overflow-hidden rounded-lg border border-(--border-color) bg-(--bg-card) hover:border-(--border-hover)"
      :class="isHeroTransitioning ? '' : 'sales-card-cv-grid'"
      :style="{ '--sales-stagger-idx': staggerIndex }"
    >
      <!-- 单一语义主交互区（图 + 文本合一，消除双 Tab 停靠点与缺焦点环问题） -->
      <div
        role="button"
        tabindex="0"
        :data-sales-card-id="product.id"
        :aria-label="product.name"
        class="flex flex-1 cursor-pointer flex-col focus-visible:ring-2 focus-visible:ring-(--sales-focus-ring,var(--color-primary)) focus-visible:ring-inset focus:outline-none"
        @click="$emit('select', product)"
        @keydown.enter.prevent="$emit('select', product)"
        @keydown.space.prevent="$emit('select', product)"
      >
        <div
          class="relative aspect-square w-full overflow-hidden border-b border-(--border-subtle) bg-(--bg-card)"
          :style="heroFrameStyle"
        >
          <template v-if="imageSrc && !imageFailed">
            <div
              v-if="showImageSkeleton"
              aria-hidden="true"
              class="sales-skeleton-shimmer pointer-events-none absolute inset-0"
            />
            <img
              ref="imgRef"
              :src="imageSrc"
              :alt="product.name"
              :fetchpriority="priority ? 'high' : undefined"
              :loading="priority ? undefined : 'lazy'"
              decoding="async"
              class="size-full object-contain"
              :class="[
                isHeroTransitioning
                  ? 'transition-none opacity-100'
                  : 'transition-[opacity,transform] duration-500 ease-out group-hover:scale-[1.03]',
                hideImageUntilLoaded ? 'opacity-0' : 'opacity-100',
              ]"
              @load="handleImageLoad"
              @error="handleImageError"
            />
          </template>
          <div v-else class="flex size-full items-center justify-center text-(--text-muted)">
            <AppIcon name="photo" class="size-10 opacity-45" />
          </div>

          <!-- 单变体已在袋微徽标 -->
          <span
            v-if="isSingleVariant && bagQty > 0"
            data-testid="sales-card-bag-badge"
            class="sales-editorial-mono absolute right-2 bottom-2 inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium shadow-xs backdrop-blur-sm"
            style="
              background-color: var(--sales-gold-soft);
              color: var(--sales-gold-deep);
              border-color: var(--sales-gold-border);
            "
          >
            <AppIcon name="shopping-bag" class="size-3" />
            <RollingNumber :value="t('sales.catalog.inBagCount', { count: bagQty })" compact />
          </span>
        </div>

        <div class="flex flex-1 flex-col space-y-1 px-2.5 pt-2.5 pb-2 @[165px]:px-3 @[165px]:pt-2.5 @[165px]:pb-2.5">
          <!-- 统一正文首行库存状态微标 + 可选以图搜图相似度徽章 -->
          <div class="flex items-center justify-between gap-1.5">
            <div
              data-testid="sales-card-stock-status"
              class="sales-editorial-mono flex min-w-0 items-center gap-1.5 text-[10px] leading-none font-medium"
              :class="availableQty > 0 ? 'text-(--color-success-text)' : 'text-(--color-warning-text)'"
            >
              <span
                class="size-1.5 shrink-0 rounded-full"
                :class="availableQty > 0 ? 'bg-(--color-success)' : 'bg-(--color-warning)'"
              />
              <span class="truncate">{{ stockPillText }}</span>
            </div>
            <span
              v-if="visualMatchBadge"
              data-testid="sales-card-visual-badge"
              :data-tier="visualMatchBadge.tier"
              :title="visualMatchBadge.title"
              class="shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] leading-none font-medium whitespace-nowrap"
              :class="visualMatchBadge.className"
              :style="visualMatchBadge.style"
            >
              {{ visualMatchBadge.label }}
            </span>
          </div>
          <p
            v-if="gridEyebrowPrimary"
            data-testid="sales-card-eyebrow"
            class="truncate text-[10px] font-medium tracking-[0.08em] text-(--text-muted) uppercase"
            :title="eyebrowText"
          >
            <span>{{ gridEyebrowPrimary }}</span>
            <span v-if="gridEyebrowSeries" class="hidden @[220px]:inline"> · {{ gridEyebrowSeries }}</span>
          </p>
          <h3 class="line-clamp-2 text-sm leading-snug font-medium text-(--text-main)">
            <template v-for="(seg, idx) in titleSegments" :key="idx">
              <mark v-if="seg.highlighted" class="sales-editorial-mark">{{ seg.text }}</mark>
              <span v-else>{{ seg.text }}</span>
            </template>
          </h3>
          <div v-if="displayCode" class="flex min-w-0 items-center gap-1.5">
            <span
              data-testid="sales-card-sku"
              class="sales-editorial-mono min-w-0 truncate text-[11px] text-(--text-muted)"
              :title="displayCode"
            >
              {{ displayCode }}
            </span>
            <span
              v-if="extraCodeGroupCount > 0"
              data-testid="sales-card-more-codes"
              :title="multiCodeBadgeText"
              :aria-label="multiCodeBadgeText"
              class="sales-editorial-mono shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] leading-none font-medium"
              style="
                background-color: var(--sales-gold-soft);
                color: var(--sales-gold-deep);
                border-color: var(--sales-gold-border);
              "
            >
              {{ compactCodeCountText }}
            </span>
          </div>
          <p
            v-if="matchedUpstreamHint"
            class="sales-editorial-mono truncate rounded border border-(--border-warning) bg-(--color-warning-bg)/45 px-1.5 py-0.5 text-[11px] font-medium text-(--color-warning-text)"
            :title="matchedUpstreamHint"
          >
            {{ matchedUpstreamHint }}
          </p>
          <div v-if="visibleColors.length > 0" class="flex items-center gap-1.5 pt-0.5">
            <SalesColorSwatch
              v-for="color in visibleColors"
              :key="color"
              :label="color"
              size="sm"
            />
            <span
              v-if="extraColorCount > 0"
              data-testid="sales-card-more-colors"
              class="sales-editorial-mono text-[10px] font-medium text-(--text-muted)"
            >
              +{{ extraColorCount }}
            </span>
          </div>
        </div>
      </div>

      <div class="flex items-center justify-between gap-1.5 border-t border-(--border-subtle) px-2.5 py-1.5 @[165px]:px-3">
        <div class="min-w-0">
          <div
            v-if="formattedPrice"
            data-testid="sales-card-price"
            class="sales-editorial-mono flex shrink-0 items-baseline gap-[1px] whitespace-nowrap text-(--text-main)"
          >
            <span class="shrink-0 text-[11px] font-medium text-(--text-secondary)">
              {{ formattedPrice.symbol }}
            </span>
            <span class="text-[14px] leading-none font-semibold tracking-[-0.025em] @[175px]:text-[15px]">
              {{ formattedPrice.int }}
            </span>
            <span
              v-if="formattedPrice.dec"
              class="shrink-0 text-[10px] font-medium text-(--text-secondary)"
            >
              {{ formattedPrice.decimalSeparator }}{{ formattedPrice.dec }}
            </span>
          </div>
          <span
            v-else-if="product.category"
            class="block truncate text-[11px] text-(--text-muted)"
          >
            {{ product.category }}
          </span>
        </div>

        <button
          type="button"
          data-testid="sales-card-quick-action"
          class="sales-spring-press relative inline-flex min-h-9 shrink-0 items-center justify-center gap-1 rounded-full border px-2.5 text-[11px] font-medium whitespace-nowrap transition-colors focus-visible:ring-2 focus-visible:ring-(--sales-focus-ring,var(--color-primary)) focus:outline-none after:absolute after:-inset-y-1 after:inset-x-0 after:content-[''] @[175px]:px-3"
          :class="
            justAdded
              ? 'border-(--border-success) bg-(--color-success-bg) text-(--color-success-text)'
              : 'border-(--border-color) bg-(--bg-page) text-(--text-main) hover:border-(--color-primary) hover:bg-(--color-primary) hover:text-(--text-inverse)'
          "
          @click.stop="handleQuickOrderClick($event)"
        >
          <AppIcon v-if="justAdded" name="check" class="sales-chip-check size-3" />
          <span>{{ actionButtonText }}</span>
        </button>
      </div>
    </article>
  </TiltSurface>

  <!-- Row Mode: High-Craft Horizontal Buyer Card (Screen 03) -->
  <article
    v-else
    class="sales-product-card-cq sales-card-surface sales-stagger-item group flex flex-col gap-2.5 rounded-lg border border-(--border-color) bg-(--bg-card) p-3 hover:border-(--border-hover)"
    :class="isHeroTransitioning ? '' : 'sales-card-cv-row'"
    :style="{ '--sales-stagger-idx': staggerIndex }"
  >
    <!-- 单一语义主交互区（封面图 + 信息体合一） -->
    <div
      role="button"
      tabindex="0"
      :data-sales-card-id="product.id"
      :aria-label="product.name"
      class="flex cursor-pointer gap-3 rounded-md focus-visible:ring-2 focus-visible:ring-(--sales-focus-ring,var(--color-primary)) focus:outline-none @[340px]:gap-3.5"
      @click="$emit('select', product)"
      @keydown.enter.prevent="$emit('select', product)"
      @keydown.space.prevent="$emit('select', product)"
    >
      <div
        class="relative aspect-square w-20 shrink-0 overflow-hidden rounded-md border border-(--border-subtle) bg-(--bg-card) @[340px]:w-24"
        :style="heroFrameStyle"
      >
        <template v-if="imageSrc && !imageFailed">
          <div
            v-if="showImageSkeleton"
            aria-hidden="true"
            class="sales-skeleton-shimmer pointer-events-none absolute inset-0"
          />
          <img
            ref="imgRef"
            :src="imageSrc"
            :alt="product.name"
            :fetchpriority="priority ? 'high' : undefined"
            :loading="priority ? undefined : 'lazy'"
            decoding="async"
            class="size-full object-contain"
            :class="[
              isHeroTransitioning
                ? 'transition-none opacity-100'
                : 'transition-[opacity,transform] duration-500 ease-out group-hover:scale-[1.03]',
              hideImageUntilLoaded ? 'opacity-0' : 'opacity-100',
            ]"
            @load="handleImageLoad"
            @error="handleImageError"
          />
        </template>
        <div v-else class="flex size-full items-center justify-center text-(--text-muted)">
          <AppIcon name="photo" class="size-7 opacity-45" />
        </div>

        <span
          v-if="isSingleVariant && bagQty > 0"
          data-testid="sales-card-bag-badge"
          class="sales-editorial-mono absolute right-1 bottom-1 inline-flex items-center rounded-full border px-1.5 py-0.5 text-[10px] leading-none font-medium backdrop-blur-sm"
          style="
            background-color: var(--sales-gold-soft);
            color: var(--sales-gold-deep);
            border-color: var(--sales-gold-border);
          "
        >
          <RollingNumber :value="bagQty" compact />
        </span>
      </div>

      <div class="flex min-w-0 flex-1 flex-col justify-between gap-1.5 py-0.5">
        <div class="space-y-1">
          <div
            v-if="eyebrowText || visualMatchBadge"
            class="flex items-center justify-between gap-2"
          >
            <p
              v-if="eyebrowText"
              class="min-w-0 truncate text-[10px] font-medium tracking-[0.08em] text-(--text-muted) uppercase"
            >
              {{ eyebrowText }}
            </p>
            <span
              v-if="visualMatchBadge"
              data-testid="sales-card-visual-badge"
              :data-tier="visualMatchBadge.tier"
              :title="visualMatchBadge.title"
              class="shrink-0 rounded-full border px-2 py-0.5 text-[10px] leading-none font-medium whitespace-nowrap"
              :class="visualMatchBadge.className"
              :style="visualMatchBadge.style"
            >
              {{ visualMatchBadge.label }}
            </span>
          </div>
          <h3 class="line-clamp-2 text-[15px] leading-snug font-semibold text-(--text-main)">
            <template v-for="(seg, idx) in titleSegments" :key="idx">
              <mark v-if="seg.highlighted" class="sales-editorial-mark">{{ seg.text }}</mark>
              <span v-else>{{ seg.text }}</span>
            </template>
          </h3>
          <div v-if="displayCode" class="flex min-w-0 flex-wrap items-center gap-1.5">
            <span
              data-testid="sales-card-sku"
              class="sales-editorial-mono min-w-0 truncate text-xs text-(--text-muted)"
              :title="displayCode"
            >
              {{ displayCode }}
            </span>
            <span
              v-if="extraCodeGroupCount > 0"
              data-testid="sales-card-more-codes"
              class="sales-editorial-mono shrink-0 rounded-full border px-2 py-0.5 text-[11px] leading-none font-medium"
              style="
                background-color: var(--sales-gold-soft);
                color: var(--sales-gold-deep);
                border-color: var(--sales-gold-border);
              "
            >
              {{ multiCodeBadgeText }}
            </span>
          </div>

          <p
            v-if="matchedUpstreamHint"
            class="sales-editorial-mono line-clamp-2 break-all rounded border border-(--border-warning) bg-(--color-warning-bg)/45 px-2 py-0.5 text-[11px] leading-snug font-medium text-(--color-warning-text)"
            :title="matchedUpstreamHint"
          >
            {{ matchedUpstreamHint }}
          </p>
        </div>

        <div class="flex flex-wrap items-center gap-1.5 pt-0.5">
          <span
            class="sales-editorial-mono inline-flex items-center gap-1 text-[11px] font-medium"
            :class="availableQty > 0 ? 'text-(--color-success-text)' : 'text-(--color-warning-text)'"
          >
            <span
              class="size-1.5 shrink-0 rounded-full"
              :class="availableQty > 0 ? 'bg-(--color-success)' : 'bg-(--color-warning)'"
            />
            <span>{{ rowPrimaryStockText }}</span>
          </span>
          <span
            v-if="replenishmentQty > 0"
            class="sales-editorial-mono inline-flex items-center rounded-full border border-(--border-warning) bg-(--color-warning-bg)/60 px-2 py-0.5 text-[10px] leading-none font-medium text-(--color-warning-text)"
          >
            {{ `${resolvedReplenishingLabel} +${replenishmentQty}` }}
          </span>
        </div>
      </div>
    </div>

    <!-- 底部操作栏：价格 + 多色色点 + >=44px 快捷预订/选规格按钮 -->
    <div class="flex items-center justify-between gap-2.5 border-t border-(--border-subtle) pt-2">
      <div class="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
        <div
          v-if="formattedPrice"
          data-testid="sales-card-price"
          class="sales-editorial-mono flex items-baseline gap-0.5 text-(--text-main)"
        >
          <span class="text-xs font-medium text-(--text-secondary)">
            {{ formattedPrice.symbol }}
          </span>
          <span class="text-[17px] leading-none font-semibold tracking-[-0.015em]">
            {{ formattedPrice.int }}
          </span>
          <span
            v-if="formattedPrice.dec"
            class="text-xs font-medium text-(--text-secondary)"
          >
            {{ formattedPrice.decimalSeparator }}{{ formattedPrice.dec }}
          </span>
        </div>
        <div v-if="visibleColors.length > 0" class="flex shrink-0 items-center gap-1">
          <SalesColorSwatch
            v-for="color in visibleColors"
            :key="color"
            :label="color"
            size="sm"
          />
          <span
            v-if="extraColorCount > 0"
            data-testid="sales-card-more-colors"
            class="sales-editorial-mono text-[10px] font-medium text-(--text-muted)"
          >
            +{{ extraColorCount }}
          </span>
        </div>
      </div>

      <div class="flex shrink-0 items-center gap-1.5">
        <BurstLikeButton
          v-if="showFavorite"
          data-testid="sales-card-favorite-btn"
          size="md"
          variant="surface"
          :active="favorited"
          :disabled="favoritePending"
          :aria-label="
            favorited
              ? t('sales.favorites.unfavoriteAria', '取消收藏')
              : t('sales.favorites.favoriteAria', '收藏商品')
          "
          @click.stop="$emit('toggle-favorite', product)"
        />

        <button
          type="button"
          data-testid="sales-card-quick-action"
          class="sales-spring-press relative inline-flex min-h-10 shrink-0 items-center justify-center gap-1.5 rounded-full border px-3.5 text-xs font-medium whitespace-nowrap transition-colors focus-visible:ring-2 focus-visible:ring-(--sales-focus-ring,var(--color-primary)) focus:outline-none after:absolute after:-inset-y-1 after:inset-x-0 after:content-['']"
          :class="
            justAdded
              ? 'border-(--border-success) bg-(--color-success-bg) text-(--color-success-text)'
              : 'border-(--border-color) bg-(--bg-page) text-(--text-main) hover:border-(--color-primary) hover:bg-(--color-primary) hover:text-(--text-inverse)'
          "
          @click.stop="handleQuickOrderClick($event)"
        >
          <AppIcon v-if="justAdded" name="check" class="sales-chip-check size-3.5" />
          <span>{{ actionButtonText }}</span>
        </button>
      </div>
    </div>
  </article>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from '@/composables/useI18n';
import AppIcon from '@/components/ui/AppIcon.vue';
import BurstLikeButton from '@/components/ui/BurstLikeButton.vue';
import RollingNumber from '@/components/ui/RollingNumber.vue';
import TiltSurface from '@/components/ui/TiltSurface.vue';
import SalesColorSwatch from './SalesColorSwatch.vue';
import {
  formatEditorialPrice,
  resolveSalesImageUrl,
  splitHighlightSegments,
} from '@/utils/sales-editorial';
import {
  SALES_HERO_TRANSITION_NAME,
  useSalesTransition,
} from '@/composables/sales/useSalesTransition';

const props = defineProps({
  product: { type: Object, required: true },
  layout: { type: String, default: 'grid' }, // 'grid' | 'row'
  highlightQuery: { type: String, default: '' },
  priority: { type: Boolean, default: false },
  staggerIndex: { type: Number, default: 0 },
  bagQty: { type: Number, default: 0 },
  showFavorite: { type: Boolean, default: false },
  favorited: { type: Boolean, default: false },
  favoritePending: { type: Boolean, default: false },
  quickOrderLabel: { type: String, default: '' },
  selectVariantLabel: { type: String, default: '' },
  inStockLabel: { type: String, default: '' },
  replenishingLabel: { type: String, default: '' },
  outOfStockPreorderLabel: { type: String, default: '' },
  outOfStockShortLabel: { type: String, default: '' },
  unitLabel: { type: String, default: '' },
});

const emit = defineEmits(['select', 'quick-order', 'toggle-favorite']);

const { t, locale } = useI18n();
const { activeHeroProductId } = useSalesTransition();
const isHeroTransitioning = computed(
  () => Boolean(props.product?.id && activeHeroProductId.value === props.product.id)
);

const imgRef = ref(null);
const imageLoaded = ref(false);
const imageFailed = ref(false);
const justAdded = ref(false);
let addedFeedbackTimer = null;

const triggerJustAddedFeedback = () => {
  justAdded.value = true;
  clearTimeout(addedFeedbackTimer);
  addedFeedbackTimer = setTimeout(() => {
    justAdded.value = false;
  }, 1200);
};

// 当实际袋内数量真实递增时自动点亮绿色对勾，确保加袋失败（如 bag_full）绝不误闪成功态
watch(
  () => props.bagQty,
  (nextQty, prevQty) => {
    if (typeof prevQty === 'number' && nextQty > prevQty && isSingleVariant.value) {
      triggerJustAddedFeedback();
    }
  }
);

const heroFrameStyle = computed(() => {
  if (!isHeroTransitioning.value) return undefined;
  return { viewTransitionName: SALES_HERO_TRANSITION_NAME };
});

const imageSrc = computed(() =>
  resolveSalesImageUrl(props.product.primaryImage || props.product.images?.[0] || '')
);

const syncCachedImage = () => {
  if (imgRef.value?.complete && imgRef.value?.naturalWidth > 0) {
    imageLoaded.value = true;
    imageFailed.value = false;
  }
};

watch(imageSrc, () => {
  imageLoaded.value = false;
  imageFailed.value = false;
  nextTick(syncCachedImage);
});

onMounted(syncCachedImage);

const handleImageLoad = () => {
  imageLoaded.value = true;
  imageFailed.value = false;
};

const handleImageError = () => {
  imageLoaded.value = false;
  imageFailed.value = true;
};

const showImageSkeleton = computed(
  () => Boolean(imageSrc.value) && !imageLoaded.value && !imageFailed.value && !isHeroTransitioning.value
);

const hideImageUntilLoaded = computed(
  () => !imageLoaded.value && !props.priority && !isHeroTransitioning.value
);

const isSingleVariant = computed(() => Boolean(props.product?.singleVariant?.id));

const resolvedQuickOrderLabel = computed(
  () => props.quickOrderLabel || t('sales.catalog.quickAddBag', '+ 加预订')
);
const resolvedSelectVariantLabel = computed(
  () => props.selectVariantLabel || t('sales.catalog.selectVariant', '选规格')
);
const resolvedInStockLabel = computed(
  () => props.inStockLabel || t('sales.stock.inStock', '现货')
);
const resolvedReplenishingLabel = computed(
  () => props.replenishingLabel || t('sales.stock.replenishing', '在途')
);
const resolvedOutOfStockPreorderLabel = computed(
  () => props.outOfStockPreorderLabel || t('sales.stock.outOfStockPreorder', '无现货 · 可预订')
);
const resolvedOutOfStockShortLabel = computed(
  () => props.outOfStockShortLabel || t('sales.stock.outOfStockShort', '无现货')
);
const resolvedUnitLabel = computed(
  () => props.unitLabel || t('sales.stock.unit', '件')
);

const actionButtonText = computed(() => {
  if (!isSingleVariant.value) {
    return resolvedSelectVariantLabel.value;
  }
  return resolvedQuickOrderLabel.value;
});

const handleQuickOrderClick = (event) => {
  // 透传 confirmAdded 回调供未绑定 bagQty 的调用方显式确认成功；已绑定 bagQty 时由真实增量触发
  emit('quick-order', props.product, event, triggerJustAddedFeedback);
};

onBeforeUnmount(() => {
  clearTimeout(addedFeedbackTimer);
});

const eyebrowText = computed(() => {
  const parts = [props.product.brand, props.product.series].filter(Boolean);
  return parts.join(' · ');
});

const gridEyebrowPrimary = computed(() =>
  String(props.product.brand || props.product.series || '').trim()
);

const gridEyebrowSeries = computed(() => {
  const brand = String(props.product.brand || '').trim();
  const series = String(props.product.series || '').trim();
  if (!brand || !series || brand.toLowerCase() === series.toLowerCase()) return '';
  return series;
});

const displayCode = computed(() => {
  const primarySys = String(props.product.primaryUpstreamCode?.system_code || '').trim();
  if (primarySys) return primarySys;
  return String(props.product.sku || props.product.spu || '').trim();
});

const formattedPrice = computed(() =>
  formatEditorialPrice(
    props.product.price ?? props.product.primaryUpstreamCode?.standard_price ?? null,
    props.product.currency || 'CNY',
    locale?.value || 'zh-CN'
  )
);

const totalCodeGroupCount = computed(() => Number(props.product.upstreamCodeCount || 0));
const extraCodeGroupCount = computed(() => Math.max(0, totalCodeGroupCount.value - 1));

const multiCodeBadgeText = computed(() =>
  t('sales.upstreamCodes.cardCountBadge', { count: totalCodeGroupCount.value })
);

const compactCodeCountText = computed(() => `+${extraCodeGroupCount.value}`);

const matchedUpstreamHint = computed(() => {
  const hit = props.product.matchedUpstreamCode;
  if (!hit?.code) return '';
  if (extraCodeGroupCount.value > 0) {
    return t('sales.upstreamCodes.cardMatchedMoreHint', {
      code: hit.code,
      count: extraCodeGroupCount.value,
    });
  }
  return t('sales.upstreamCodes.cardMatchedHint', { code: hit.code });
});

const allColors = computed(() =>
  Array.isArray(props.product.colorSwatches) ? props.product.colorSwatches : []
);
const visibleColors = computed(() => allColors.value.slice(0, 4));
const extraColorCount = computed(() => Math.max(0, allColors.value.length - 4));

const titleSegments = computed(() =>
  splitHighlightSegments(props.product.name || '', props.highlightQuery)
);

const visualMatchBadge = computed(() => {
  const vm = props.product?.visualMatch;
  if (!vm || !vm.tier) return null;
  const pct = Number.isFinite(Number(vm.similarity))
    ? Math.round(Math.max(0, Math.min(1, Number(vm.similarity))) * 100)
    : null;
  if (vm.tier === 'high') {
    const label = t('sales.visualSearch.tierHigh', '高度相似');
    return {
      tier: 'high',
      label,
      title: pct !== null ? `${label} · ${pct}%` : label,
      className: '',
      style: {
        backgroundColor: 'var(--sales-gold-soft)',
        color: 'var(--sales-gold-deep)',
        borderColor: 'var(--sales-gold-border)',
      },
    };
  }
  if (vm.tier === 'medium') {
    const label = t('sales.visualSearch.tierMedium', '同器型相似');
    return {
      tier: 'medium',
      label,
      title: pct !== null ? `${label} · ${pct}%` : label,
      className: 'border-(--border-color) bg-(--bg-muted) text-(--text-main)',
      style: undefined,
    };
  }
  const label = t('sales.visualSearch.tierLow', '关联参考');
  return {
    tier: 'reference',
    label,
    title: pct !== null ? `${label} · ${pct}%` : label,
    className: 'border-(--border-subtle) bg-(--bg-page) text-(--text-muted)',
    style: undefined,
  };
});

const availableQty = computed(() => Number(props.product.availableQuantity ?? 0));
const replenishmentQty = computed(() => Number(props.product.replenishmentQuantity ?? 0));

const stockPillText = computed(() => {
  if (availableQty.value <= 0) {
    if (replenishmentQty.value > 0) {
      return `${resolvedOutOfStockShortLabel.value} · ${resolvedReplenishingLabel.value} +${replenishmentQty.value}`;
    }
    return resolvedOutOfStockPreorderLabel.value;
  }
  if (replenishmentQty.value > 0) {
    return `${resolvedInStockLabel.value} ${availableQty.value} · ${resolvedReplenishingLabel.value} +${replenishmentQty.value}`;
  }
  return `${resolvedInStockLabel.value} ${availableQty.value}`;
});

const rowPrimaryStockText = computed(() => {
  if (availableQty.value <= 0) {
    return replenishmentQty.value > 0
      ? `${resolvedOutOfStockShortLabel.value}（0 ${resolvedUnitLabel.value}）`
      : resolvedOutOfStockPreorderLabel.value;
  }
  return `${resolvedInStockLabel.value} ${availableQty.value} ${resolvedUnitLabel.value}`;
});
</script>

<style scoped>
.sales-product-card-cq {
  container-type: inline-size;
}

.sales-card-cv-grid {
  content-visibility: auto;
  contain-intrinsic-size: auto 310px;
}

.sales-card-cv-row {
  content-visibility: auto;
  contain-intrinsic-size: auto 156px;
}
</style>
