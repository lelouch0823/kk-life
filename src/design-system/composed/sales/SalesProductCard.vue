<template>
  <!-- Grid Mode: Editorial 3:4 Lookbook Card (Screen 01) -->
  <article
    v-if="layout === 'grid'"
    class="sales-card-surface sales-stagger-item group flex flex-col overflow-hidden rounded-lg border border-(--border-color) bg-(--bg-card) hover:border-(--border-hover)"
    :style="{ '--sales-stagger-idx': staggerIndex }"
  >
    <div
      role="button"
      tabindex="0"
      :data-sales-card-id="product.id"
      :aria-label="product.name"
      class="relative aspect-[3/4] w-full cursor-pointer overflow-hidden focus-visible:ring-2 focus-visible:ring-(--color-primary)/35 focus:outline-none"
      :style="heroFrameStyle"
      @click="$emit('select', product)"
      @keydown.enter.prevent="$emit('select', product)"
      @keydown.space.prevent="$emit('select', product)"
    >
      <img
        v-if="imageSrc"
        :src="imageSrc"
        :alt="product.name"
        :fetchpriority="priority ? 'high' : undefined"
        :loading="priority ? undefined : 'lazy'"
        decoding="async"
        class="size-full object-cover transition-transform duration-500 ease-out group-hover:scale-[1.045]"
      />
      <div v-else class="flex size-full items-center justify-center text-(--text-muted)">
        <AppIcon name="photo" class="size-10 opacity-45" />
      </div>

      <!-- Translucent Top-Left Inventory Capsule -->
      <div
        class="sales-editorial-mono absolute top-2.5 left-2.5 inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium backdrop-blur-sm"
        :class="
          availableQty <= 0 ? 'text-(--color-warning-text)' : 'text-(--text-main)'
        "
        style="background-color: var(--sales-frosted-pill)"
      >
        <span
          class="size-1.5 shrink-0 rounded-full"
          :class="availableQty > 0 ? 'bg-(--color-success)' : 'bg-(--color-warning)'"
        />
        <span>{{ stockPillText }}</span>
      </div>
    </div>

    <div class="flex flex-1 flex-col justify-between gap-2.5 p-3">
      <div
        role="button"
        tabindex="0"
        class="cursor-pointer space-y-1 focus-visible:outline-none"
        @click="$emit('select', product)"
        @keydown.enter.prevent="$emit('select', product)"
        @keydown.space.prevent="$emit('select', product)"
      >
        <p
          v-if="eyebrowText"
          class="truncate text-[10px] font-medium tracking-[0.08em] text-(--text-muted) uppercase"
        >
          {{ eyebrowText }}
        </p>
        <h3 class="line-clamp-2 text-sm leading-snug font-medium text-(--text-main)">
          <template v-for="(seg, idx) in titleSegments" :key="idx">
            <mark v-if="seg.highlighted" class="sales-editorial-mark">{{ seg.text }}</mark>
            <span v-else>{{ seg.text }}</span>
          </template>
        </h3>
        <p
          v-if="displayCode"
          class="sales-editorial-mono truncate text-[11px] text-(--text-muted)"
        >
          {{ displayCode }}
        </p>
      </div>

      <div class="flex items-center justify-between gap-2 pt-1">
        <div class="flex min-w-0 items-center gap-1.5">
          <SalesColorSwatch
            v-for="color in visibleColors"
            :key="color"
            :label="color"
            size="sm"
          />
          <span
            v-if="visibleColors.length === 0 && product.category"
            class="truncate text-[11px] text-(--text-muted)"
          >
            {{ product.category }}
          </span>
        </div>

        <button
          type="button"
          class="sales-spring-press inline-flex h-8 shrink-0 items-center justify-center rounded-md border border-(--border-hover) bg-(--bg-card) px-2.5 text-xs font-medium text-(--text-main) hover:border-(--color-primary) hover:bg-(--color-primary) hover:text-(--text-inverse) focus-visible:ring-2 focus-visible:ring-(--color-primary)/30 focus:outline-none"
          @click.stop="$emit('quick-order', product)"
        >
          {{ quickOrderLabel }}
        </button>
      </div>
    </div>
  </article>

  <!-- Row Mode: High-Craft Horizontal Buyer Card (Screen 03) -->
  <article
    v-else
    class="sales-card-surface sales-stagger-item group flex gap-3.5 rounded-lg border border-(--border-color) bg-(--bg-card) p-3 hover:border-(--border-hover)"
    :style="{ '--sales-stagger-idx': staggerIndex }"
  >
    <div
      role="button"
      tabindex="0"
      :data-sales-card-id="product.id"
      :aria-label="product.name"
      class="relative aspect-[3/4] w-24 shrink-0 cursor-pointer overflow-hidden rounded-md focus-visible:ring-2 focus-visible:ring-(--color-primary)/35 focus:outline-none"
      :style="heroFrameStyle"
      @click="$emit('select', product)"
      @keydown.enter.prevent="$emit('select', product)"
      @keydown.space.prevent="$emit('select', product)"
    >
      <img
        v-if="imageSrc"
        :src="imageSrc"
        :alt="product.name"
        :fetchpriority="priority ? 'high' : undefined"
        :loading="priority ? undefined : 'lazy'"
        decoding="async"
        class="size-full object-cover transition-transform duration-500 ease-out group-hover:scale-[1.05]"
      />
      <div v-else class="flex size-full items-center justify-center text-(--text-muted)">
        <AppIcon name="photo" class="size-7 opacity-45" />
      </div>
    </div>

    <div class="flex min-w-0 flex-1 flex-col justify-between py-0.5">
      <div
        role="button"
        tabindex="0"
        class="cursor-pointer space-y-1 focus-visible:outline-none"
        @click="$emit('select', product)"
        @keydown.enter.prevent="$emit('select', product)"
        @keydown.space.prevent="$emit('select', product)"
      >
        <p
          v-if="eyebrowText"
          class="truncate text-[10px] font-medium tracking-[0.08em] text-(--text-muted) uppercase"
        >
          {{ eyebrowText }}
        </p>
        <h3 class="line-clamp-2 text-[15px] leading-snug font-semibold text-(--text-main)">
          <template v-for="(seg, idx) in titleSegments" :key="idx">
            <mark v-if="seg.highlighted" class="sales-editorial-mark">{{ seg.text }}</mark>
            <span v-else>{{ seg.text }}</span>
          </template>
        </h3>
        <p
          v-if="displayCode"
          class="sales-editorial-mono truncate text-xs text-(--text-muted)"
        >
          {{ displayCode }}
        </p>
      </div>

      <div class="mt-2 flex items-end justify-between gap-2">
        <div class="min-w-0 space-y-1">
          <div v-if="visibleColors.length > 0" class="flex items-center gap-1.5">
            <SalesColorSwatch
              v-for="color in visibleColors"
              :key="color"
              :label="color"
              size="sm"
            />
          </div>
          <p class="sales-editorial-mono truncate text-xs" :class="stockToneClass">
            {{ stockDetailText }}
          </p>
        </div>

        <button
          type="button"
          class="sales-spring-press inline-flex h-9 shrink-0 items-center justify-center rounded-md border border-(--border-hover) bg-(--bg-card) px-3 text-xs font-medium text-(--text-main) hover:border-(--color-primary) hover:bg-(--color-primary) hover:text-(--text-inverse) focus-visible:ring-2 focus-visible:ring-(--color-primary)/30 focus:outline-none"
          @click.stop="$emit('quick-order', product)"
        >
          {{ quickOrderLabel }}
        </button>
      </div>
    </div>
  </article>
</template>

<script setup>
import { computed } from 'vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import SalesColorSwatch from './SalesColorSwatch.vue';
import { resolveSalesImageUrl, splitHighlightSegments } from '@/utils/sales-editorial';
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
  quickOrderLabel: { type: String, default: '+ 加预订' },
  inStockLabel: { type: String, default: '现货' },
  replenishingLabel: { type: String, default: '在途' },
  outOfStockPreorderLabel: { type: String, default: '无现货 · 可预订' },
  outOfStockShortLabel: { type: String, default: '无现货' },
  unitLabel: { type: String, default: '件' },
});

defineEmits(['select', 'quick-order']);

const { activeHeroProductId } = useSalesTransition();
const isHeroTransitioning = computed(
  () => Boolean(props.product?.id && activeHeroProductId.value === props.product.id)
);

const heroFrameStyle = computed(() => {
  const style = { backgroundColor: 'var(--sales-photo-bg)' };
  if (isHeroTransitioning.value) {
    style.viewTransitionName = SALES_HERO_TRANSITION_NAME;
  }
  return style;
});

const imageSrc = computed(() =>
  resolveSalesImageUrl(props.product.primaryImage || props.product.images?.[0] || '')
);

const eyebrowText = computed(() => {
  const parts = [props.product.brand, props.product.series].filter(Boolean);
  return parts.join(' · ');
});

const displayCode = computed(() => props.product.sku || props.product.spu || '');

const visibleColors = computed(() =>
  Array.isArray(props.product.colorSwatches) ? props.product.colorSwatches.slice(0, 4) : []
);

const titleSegments = computed(() =>
  splitHighlightSegments(props.product.name || '', props.highlightQuery)
);

const availableQty = computed(() => Number(props.product.availableQuantity ?? 0));
const replenishmentQty = computed(() => Number(props.product.replenishmentQuantity ?? 0));

const stockPillText = computed(() => {
  if (availableQty.value <= 0) {
    if (replenishmentQty.value > 0) {
      return `${props.outOfStockShortLabel} · ${props.replenishingLabel} +${replenishmentQty.value}`;
    }
    return props.outOfStockPreorderLabel;
  }
  if (replenishmentQty.value > 0) {
    return `${props.inStockLabel} ${availableQty.value} · ${props.replenishingLabel} +${replenishmentQty.value}`;
  }
  return `${props.inStockLabel} ${availableQty.value}`;
});

const stockDetailText = computed(() => {
  if (availableQty.value <= 0) {
    if (replenishmentQty.value > 0) {
      return `${props.outOfStockShortLabel}（0 ${props.unitLabel}）· ${props.replenishingLabel} +${replenishmentQty.value}`;
    }
    return props.outOfStockPreorderLabel;
  }
  if (replenishmentQty.value > 0) {
    return `${props.inStockLabel} ${availableQty.value} ${props.unitLabel} · ${props.replenishingLabel} +${replenishmentQty.value}`;
  }
  return `${props.inStockLabel} ${availableQty.value} ${props.unitLabel}`;
});

const stockToneClass = computed(() =>
  availableQty.value <= 0 || replenishmentQty.value > 0
    ? 'text-(--color-warning-text)'
    : 'text-(--color-success-text)'
);
</script>
