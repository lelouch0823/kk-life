<template>
  <section
    data-testid="visual-search-banner"
    class="flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border bg-(--bg-card) p-3"
    style="border-color: var(--sales-gold-border); box-shadow: var(--shadow-card)"
  >
    <div class="flex min-w-0 items-center gap-3">
      <div
        class="relative size-12 shrink-0 overflow-hidden rounded-lg border border-(--border-subtle) bg-(--bg-page)"
      >
        <img
          v-if="previewUrl"
          :src="previewUrl"
          :alt="t('sales.visualSearch.cropPreviewAlt', '待识别商品预览')"
          loading="lazy"
          decoding="async"
          class="size-full object-cover"
        />
        <div v-else class="flex size-full items-center justify-center text-(--text-muted)">
          <AppIcon name="camera" class="size-5 opacity-60" />
        </div>
        <!-- 以图搜图识别中：香槟金光学扫描光幕 + 取景角标 -->
        <div
          v-if="loading"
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
          <span v-if="loading" class="kk-rhythm-bars scale-90" aria-hidden="true">
            <span />
            <span />
            <span />
          </span>
          <span
            v-else-if="cacheHit"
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
            loading
              ? t('loadingStage.visualScanning', '正在解析廓形与材质特征…')
              : t('sales.visualSearch.activeBannerSub', { count: total })
          }}
        </p>
      </div>
    </div>

    <div class="flex shrink-0 items-center gap-1.5">
      <AppButton
        v-if="canRecrop"
        variant="surface"
        size="sm"
        data-testid="visual-recrop-btn"
        class="relative !min-h-9 !rounded-full !border-(--border-color) px-3 text-[11px] after:absolute after:-inset-y-1 after:inset-x-0 after:content-['']"
        @click="emit('recrop')"
      >
        {{ t('sales.visualSearch.recropBtn', '重框选') }}
      </AppButton>
      <AppButton
        variant="surface"
        size="sm"
        data-testid="visual-change-btn"
        class="relative !min-h-9 !rounded-full !border-(--border-color) px-3 text-[11px] after:absolute after:-inset-y-1 after:inset-x-0 after:content-['']"
        @click="emit('change')"
      >
        {{ t('sales.visualSearch.changePhotoBtn', '换图') }}
      </AppButton>
      <AppButton
        variant="ghost"
        size="sm"
        data-testid="visual-exit-btn"
        class="relative !min-h-9 !rounded-full px-2.5 text-[11px] text-(--text-muted) hover:text-(--text-main) after:absolute after:-inset-y-1 after:inset-x-0 after:content-['']"
        @click="emit('exit')"
      >
        {{ t('sales.visualSearch.exitVisualBtn', '退出图搜') }}
      </AppButton>
    </div>
  </section>
</template>

<script setup>
import { useI18n } from '@/composables/useI18n';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';

defineProps({
  previewUrl: { type: String, default: '' },
  loading: { type: Boolean, default: false },
  cacheHit: { type: Boolean, default: false },
  total: { type: Number, default: 0 },
  canRecrop: { type: Boolean, default: false },
});

const emit = defineEmits(['recrop', 'change', 'exit']);
const { t } = useI18n();
</script>
