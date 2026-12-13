<template>
  <button
    type="button"
    role="switch"
    :aria-checked="isDark ? 'true' : 'false'"
    :aria-label="resolvedAriaLabel"
    :title="title || resolvedAriaLabel"
    class="kk-theme-switch group relative inline-flex h-8 w-[44px] shrink-0 cursor-pointer items-center rounded-full border p-[3px] transition-colors duration-300 after:absolute after:-inset-y-1.5 after:inset-x-0 after:content-[''] focus-visible:ring-2 focus-visible:ring-(--color-primary) focus-visible:ring-offset-1 focus-visible:ring-offset-(--bg-page) focus:outline-none sm:h-9 sm:w-[54px] sm:after:hidden"
    :class="
      isDark
        ? 'border-(--border-strong) bg-(--bg-muted)'
        : 'border-(--border-control) bg-(--bg-muted)'
    "
    @click="$emit('toggle')"
  >
    <!-- 轨道背景装饰微星（暗色显现） -->
    <span aria-hidden="true" class="pointer-events-none absolute inset-0 overflow-hidden rounded-full">
      <span
        class="kk-theme-star absolute top-[7px] left-[9px] size-[3px] rounded-full bg-(--text-secondary)"
        :class="isDark ? 'scale-100 opacity-70' : 'scale-0 opacity-0'"
      />
      <span
        class="kk-theme-star absolute bottom-[8px] left-[16px] size-[2px] rounded-full bg-(--text-muted)"
        :class="isDark ? 'scale-100 opacity-60' : 'scale-0 opacity-0'"
      />
    </span>

    <!-- 珍珠触感滑动圆钮（内嵌日月形变 SVG） -->
    <span
      class="kk-theme-knob relative z-10 flex size-[22px] items-center justify-center rounded-full border border-(--border-subtle) bg-(--bg-card) text-(--text-main) shadow-sm sm:size-[26px]"
      :class="{ 'is-dark': isDark }"
    >
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 24 24"
        aria-hidden="true"
        class="kk-theme-glyph size-[15px]"
        :class="{ 'is-dark': isDark }"
      >
        <mask :id="maskId">
          <rect x="0" y="0" width="24" height="24" fill="white" />
          <circle
            :cx="isDark ? 17 : 25"
            :cy="isDark ? 8 : 4"
            r="6.5"
            fill="black"
            class="kk-theme-mask-cut"
          />
        </mask>
        <circle
          cx="12"
          cy="12"
          :r="isDark ? 7 : 5"
          fill="currentColor"
          :mask="`url(#${maskId})`"
          class="kk-theme-core"
        />
        <g
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          class="kk-theme-rays"
          :class="isDark ? 'scale-50 opacity-0' : 'scale-100 opacity-100'"
        >
          <line x1="12" y1="2" x2="12" y2="4.2" />
          <line x1="12" y1="19.8" x2="12" y2="22" />
          <line x1="4.22" y1="4.22" x2="5.78" y2="5.78" />
          <line x1="18.22" y1="18.22" x2="19.78" y2="19.78" />
          <line x1="2" y1="12" x2="4.2" y2="12" />
          <line x1="19.8" y1="12" x2="22" y2="12" />
          <line x1="4.22" y1="19.78" x2="5.78" y2="18.22" />
          <line x1="18.22" y1="5.78" x2="19.78" y2="4.22" />
        </g>
      </svg>
    </span>
  </button>
</template>

<script setup>
import { computed, useId } from 'vue';
import { useI18n } from '@/composables/useI18n';

const { t } = useI18n();

const props = defineProps({
  isDark: { type: Boolean, default: false },
  ariaLabel: { type: String, default: '' },
  title: { type: String, default: '' },
});

defineEmits(['toggle']);

const resolvedAriaLabel = computed(
  () =>
    props.ariaLabel ||
    (props.isDark
      ? t('header.lightMode', '切换亮色模式')
      : t('header.darkMode', '切换暗色模式'))
);

const maskId = `kk-theme-mask-${useId()}`;
</script>

<style scoped>
.kk-theme-switch {
  box-shadow: inset 0 1px 2px rgba(0, 0, 0, 0.08);
}

.kk-theme-knob {
  transform: translateX(0);
  transition:
    transform 380ms var(--ease-spring-snappy, cubic-bezier(0.34, 1.48, 0.64, 1)),
    background-color 240ms ease;
}

.kk-theme-knob.is-dark {
  transform: translateX(14px);
}

@media (min-width: 640px) {
  .kk-theme-knob.is-dark {
    transform: translateX(20px);
  }
}

.kk-theme-switch:active .kk-theme-knob {
  scale: 0.92;
}

.kk-theme-glyph {
  transition: transform 420ms var(--ease-spring-soft, cubic-bezier(0.34, 1.26, 0.64, 1));
}

.kk-theme-glyph.is-dark {
  transform: rotate(-22deg);
}

.kk-theme-mask-cut,
.kk-theme-core {
  transform-origin: center;
  transition:
    transform 340ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)),
    opacity 340ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1));
}

.kk-theme-rays,
.kk-theme-star {
  transform-origin: center;
  transition:
    transform 340ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)),
    opacity 340ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1));
}

@media (prefers-reduced-motion: reduce) {
  .kk-theme-knob,
  .kk-theme-glyph,
  .kk-theme-mask-cut,
  .kk-theme-core,
  .kk-theme-rays,
  .kk-theme-star {
    transition: none !important;
  }
}
</style>
