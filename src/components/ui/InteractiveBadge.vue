<template>
  <span
    v-if="numericCount > 0"
    class="kk-interactive-badge sales-editorial-mono inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] leading-none font-semibold text-(--text-inverse)"
    :class="[hasExternalPosition ? '' : 'relative', { 'is-bumping': isBumping }]"
    :style="badgeStyle"
  >
    <span v-if="isBumping" :key="`ripple-${bumpSeq}`" aria-hidden="true" class="kk-badge-ripple" />
    <RollingNumber :value="displayText" compact class="relative z-10" />
  </span>
</template>

<script setup>
import { computed, onBeforeUnmount, ref, useAttrs, watch } from 'vue';
import RollingNumber from '@/components/ui/RollingNumber.vue';

const attrs = useAttrs();
const hasExternalPosition = computed(() => {
  const raw = attrs.class;
  const text = typeof raw === 'string' ? raw : Array.isArray(raw) ? raw.join(' ') : '';
  return /\b(?:!?(?:absolute|fixed|sticky))\b/.test(text);
});

const props = defineProps({
  count: { type: [Number, String], default: 0 },
  pulse: { type: Number, default: 0 },
  max: { type: Number, default: 99 },
  tone: { type: String, default: 'gold' }, // 'gold' | 'primary' | 'danger'
});

const numericCount = computed(() => {
  const n = Number(props.count);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
});

const displayText = computed(() =>
  numericCount.value > props.max ? `${props.max}+` : String(numericCount.value)
);

const badgeStyle = computed(() => {
  if (props.tone === 'danger') {
    return { backgroundColor: 'var(--color-danger)' };
  }
  if (props.tone === 'primary') {
    return { backgroundColor: 'var(--color-primary)' };
  }
  return { backgroundColor: 'var(--sales-gold-deep, var(--color-primary))' };
});

const bumpSeq = ref(0);
const isBumping = ref(false);
let bumpTimer = null;

const triggerBump = () => {
  bumpSeq.value += 1;
  isBumping.value = false;
  const start = () => {
    isBumping.value = true;
  };
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(start);
  } else {
    start();
  }
  clearTimeout(bumpTimer);
  bumpTimer = setTimeout(() => {
    isBumping.value = false;
  }, 460);
};

watch(
  [numericCount, () => props.pulse],
  ([nextCount, nextPulse], [prevCount, prevPulse]) => {
    if (nextCount > 0 && (nextCount !== prevCount || nextPulse !== prevPulse)) {
      triggerBump();
    }
  }
);

onBeforeUnmount(() => {
  clearTimeout(bumpTimer);
});
</script>

<style scoped>
.kk-interactive-badge {
  font-variant-numeric: tabular-nums;
}

.kk-interactive-badge.is-bumping {
  animation: kk-badge-bounce 420ms var(--ease-spring-bouncy, cubic-bezier(0.34, 1.6, 0.64, 1));
}

.kk-badge-ripple {
  position: absolute;
  inset: -2px;
  border-radius: 9999px;
  border: 1.5px solid var(--sales-gold, var(--color-primary));
  pointer-events: none;
  animation: kk-badge-ripple 440ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) forwards;
}

@media (prefers-reduced-motion: reduce) {
  .kk-interactive-badge.is-bumping {
    animation: none !important;
  }
  .kk-badge-ripple {
    display: none;
  }
}
</style>
