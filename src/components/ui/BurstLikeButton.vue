<template>
  <button
    type="button"
    :aria-pressed="active ? 'true' : 'false'"
    :aria-label="ariaLabel"
    :title="title || ariaLabel"
    :disabled="disabled"
    class="kk-halo-like relative inline-flex shrink-0 items-center justify-center rounded-full transition-colors focus-visible:ring-2 focus-visible:ring-(--color-focus-ring) focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
    :class="[sizeClass, variantClass, { 'is-active': active, 'is-rim-pulsing': rimPulsing }]"
    :style="buttonStyle"
    @click="handleClick"
  >
    <!-- Halo 霓虹细边流光脉冲环 -->
    <span v-if="rimPulsing" aria-hidden="true" class="kk-halo-rim-pulse" />

    <!-- Halo Burst Like Canvas：仅在触发爆裂动画期按需挂载，播完自动卸载零闲置 GPU 显存 -->
    <canvas
      v-if="canvasActive"
      ref="canvasRef"
      aria-hidden="true"
      class="kk-halo-spark-canvas pointer-events-none absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2"
      :width="CANVAS_CSS_SIZE"
      :height="CANVAS_CSS_SIZE"
    />

    <!-- 原版 Halo Burst Like 三色光谱渐变心形 -->
    <svg
      ref="heartSvgRef"
      aria-hidden="true"
      viewBox="0 0 24 24"
      class="kk-halo-heart relative z-10 shrink-0"
      :class="[iconSizeClass, { 'kk-halo-heart-pop': heartPopping }]"
    >
      <defs>
        <linearGradient :id="gradId" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#d99578" />
          <stop offset="52%" stop-color="#c87a86" />
          <stop offset="100%" stop-color="#9f7b92" />
        </linearGradient>
      </defs>
      <path
        d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"
        :fill="active ? `url(#${gradId})` : 'transparent'"
        :stroke="active ? `url(#${gradId})` : 'currentColor'"
        stroke-width="1.65"
        stroke-linejoin="round"
      />
    </svg>
  </button>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, ref, useId, watch } from 'vue';

// 低饱和 Editorial 光谱粒子（柔陶杏金 / 干枯玫瑰 / 香槟金 / 雾梅紫）
const HALO_SPARK_COLORS = [
  [217, 149, 120], // Soft Terracotta Gold
  [200, 122, 134], // Muted Dusty Rose
  [184, 147, 90],  // Champagne Gold
  [159, 123, 146], // Misty Plum
];

const CANVAS_CSS_SIZE = 96;

const props = defineProps({
  active: { type: Boolean, default: false },
  disabled: { type: Boolean, default: false },
  size: { type: String, default: 'sm' }, // 'sm' | 'md' | 'lg'
  variant: { type: String, default: 'frosted' }, // 'frosted' | 'surface' | 'ghost'
  ariaLabel: { type: String, default: '' },
  title: { type: String, default: '' },
});

const emit = defineEmits(['click']);

const gradId = `kk-halo-heart-grad-${useId()}`;
const canvasRef = ref(null);
const heartSvgRef = ref(null);
const heartPopping = ref(false);
const rimPulsing = ref(false);
const canvasActive = ref(false);

let heartTimer = null;
let rimTimer = null;
let rafId = null;
let lastFrameTime = 0;
let particles = [];
let shockRings = [];

const prefersReducedMotion = () =>
  typeof window !== 'undefined' &&
  Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);

const isDarkDocument = () =>
  typeof document !== 'undefined' &&
  document.documentElement.classList.contains('dark');

const stopCanvasLoop = () => {
  if (rafId !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(rafId);
  }
  rafId = null;
  lastFrameTime = 0;
  canvasActive.value = false;
};

const clearCanvas = () => {
  const canvas = canvasRef.value;
  if (!canvas) return;
  try {
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
  } catch {
    // 非浏览器/无 Canvas2D 测试环境静默跳过
  }
};

const renderCanvasFrame = (now) => {
  const canvas = canvasRef.value;
  if (!canvas) {
    stopCanvasLoop();
    return;
  }

  let ctx = null;
  try {
    ctx = canvas.getContext('2d');
  } catch {
    stopCanvasLoop();
    return;
  }
  if (!ctx) {
    stopCanvasLoop();
    return;
  }

  const dpr = Math.min(2, typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1);
  const targetPx = Math.round(CANVAS_CSS_SIZE * dpr);
  if (canvas.width !== targetPx || canvas.height !== targetPx) {
    canvas.width = targetPx;
    canvas.height = targetPx;
  }

  const dt = lastFrameTime ? Math.min(0.05, (now - lastFrameTime) / 1000) : 1 / 60;
  lastFrameTime = now;

  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, CANVAS_CSS_SIZE, CANVAS_CSS_SIZE);

  // 1. 外扩光学细线冲击波环
  for (let i = shockRings.length - 1; i >= 0; i -= 1) {
    const sr = shockRings[i];
    const p = (now - sr.born) / sr.life;
    if (p >= 1) {
      shockRings.splice(i, 1);
      continue;
    }
    const r = sr.r0 + (sr.r1 - sr.r0) * (1 - Math.pow(1 - p, 2.2));
    const alpha = (1 - p) * (isDarkDocument() ? 0.44 : 0.48);
    ctx.strokeStyle = `rgba(200, 122, 134, ${alpha.toFixed(3)})`;
    ctx.lineWidth = 1.05;
    ctx.beginPath();
    ctx.arc(sr.cx, sr.cy, r, 0, Math.PI * 2);
    ctx.stroke();
  }

  // 2. 物理阻尼四色微火花
  const dark = isDarkDocument();
  const drag = Math.exp(-3.6 * dt);
  for (let i = particles.length - 1; i >= 0; i -= 1) {
    const pt = particles[i];
    const age = now - pt.born;
    if (age >= pt.life) {
      particles.splice(i, 1);
      continue;
    }
    const p = age / pt.life;
    pt.vx *= drag;
    pt.vy *= drag;
    pt.x += pt.vx * dt;
    pt.y += pt.vy * dt;

    const alpha = (1 - Math.pow(p, 1.5)) * (dark ? 0.84 : 0.86);
    const [r, g, b] = pt.rgb;
    if (p < 0.22) {
      ctx.fillStyle = dark
        ? `rgba(250, 244, 239, ${alpha.toFixed(3)})`
        : `rgba(235, 206, 194, ${alpha.toFixed(3)})`;
    } else {
      ctx.fillStyle = `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(3)})`;
    }

    const radius = pt.r * (1 - p * 0.35);
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, radius, 0, Math.PI * 2);
    ctx.fill();
  }

  ctx.restore();

  if (particles.length > 0 || shockRings.length > 0) {
    rafId = requestAnimationFrame(renderCanvasFrame);
  } else {
    stopCanvasLoop();
  }
};

const spawnHaloSparks = ({ count = 20, soft = false } = {}) => {
  if (prefersReducedMotion()) return;
  const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const cx = CANVAS_CSS_SIZE / 2;
  const cy = CANVAS_CSS_SIZE / 2;
  const scaleFactor = props.size === 'lg' ? 1.2 : props.size === 'md' ? 1.08 : 1;

  if (!soft) {
    shockRings.push({
      cx,
      cy,
      r0: 7.5 * scaleFactor,
      r1: 24 * scaleFactor,
      born: now,
      life: 420,
    });
  }

  for (let i = 0; i < count; i += 1) {
    const ang = (i / count) * Math.PI * 2 + (Math.random() - 0.5) * 0.26;
    const spd = ((soft ? 26 : 44) + Math.random() * 28) * scaleFactor;
    const startR = 8 * scaleFactor;
    particles.push({
      x: cx + Math.cos(ang) * startR,
      y: cy + Math.sin(ang) * startR,
      vx: Math.cos(ang) * spd,
      vy: Math.sin(ang) * spd,
      r: (1.05 + Math.random() * 0.85) * scaleFactor,
      rgb: HALO_SPARK_COLORS[i % HALO_SPARK_COLORS.length],
      born: now,
      life: 440 + Math.random() * 170,
    });
  }

  canvasActive.value = true;
  if (rafId === null && typeof requestAnimationFrame === 'function') {
    lastFrameTime = now;
    nextTick(() => {
      if (canvasActive.value && rafId === null) {
        rafId = requestAnimationFrame(renderCanvasFrame);
      }
    });
  }
};

const triggerLikeBurst = () => {
  if (!prefersReducedMotion()) {
    heartPopping.value = false;
    rimPulsing.value = false;
    const start = () => {
      heartPopping.value = true;
      rimPulsing.value = true;
    };
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(start);
    } else {
      start();
    }
    clearTimeout(heartTimer);
    heartTimer = setTimeout(() => {
      heartPopping.value = false;
    }, 420);
    clearTimeout(rimTimer);
    rimTimer = setTimeout(() => {
      rimPulsing.value = false;
    }, 760);
  }
  spawnHaloSparks({ count: 20, soft: false });
};

const triggerUnlikeSoftSparks = () => {
  heartPopping.value = false;
  rimPulsing.value = false;
  clearTimeout(heartTimer);
  clearTimeout(rimTimer);
  spawnHaloSparks({ count: 10, soft: true });
};

let lastClickTriggeredAt = 0;

watch(
  () => props.active,
  (next, prev) => {
    if (Date.now() - lastClickTriggeredAt < 120) return;
    if (next && prev === false) {
      triggerLikeBurst();
    } else if (!next && prev === true) {
      triggerUnlikeSoftSparks();
    }
  }
);

onBeforeUnmount(() => {
  clearTimeout(heartTimer);
  clearTimeout(rimTimer);
  particles = [];
  shockRings = [];
  clearCanvas();
  stopCanvasLoop();
});

const handleClick = (event) => {
  if (props.disabled) return;
  lastClickTriggeredAt = Date.now();
  if (!props.active) {
    triggerLikeBurst();
  } else {
    triggerUnlikeSoftSparks();
  }
  emit('click', event);
};

const sizeClass = computed(() => {
  if (props.size === 'lg') return 'size-11 min-h-11 min-w-11';
  if (props.size === 'md') return 'size-9 after:absolute after:-inset-0.5 after:content-[""]';
  return 'size-8 after:absolute after:-inset-1 after:content-[""]';
});

const iconSizeClass = computed(() => {
  if (props.size === 'lg') return 'size-[21px]';
  if (props.size === 'md') return 'size-[17px]';
  return 'size-[16px]';
});

const variantClass = computed(() => {
  if (props.variant === 'ghost') {
    return 'text-(--text-main) hover:bg-(--bg-hover)';
  }
  if (props.variant === 'surface') {
    return props.active
      ? 'border'
      : 'border border-(--border-color) bg-(--bg-page) text-(--text-secondary) hover:border-(--border-hover) hover:text-(--text-main)';
  }
  return props.active
    ? 'border backdrop-blur-md'
    : 'border border-(--border-color) backdrop-blur-md text-(--text-secondary) hover:border-(--border-hover) hover:text-(--text-main)';
});

const buttonStyle = computed(() => {
  if (props.variant === 'ghost') return undefined;
  if (props.active) {
    return {
      backgroundColor: 'var(--bg-card)',
      borderColor: 'rgba(200, 122, 134, 0.34)',
      boxShadow: '0 0 10px rgba(200, 122, 134, 0.14)',
    };
  }
  if (props.variant === 'frosted') {
    return { backgroundColor: 'var(--bg-card)' };
  }
  return undefined;
});
</script>

<style scoped>
.kk-halo-like {
  overflow: visible;
  transition:
    transform 180ms cubic-bezier(0.34, 1.56, 0.64, 1),
    border-color 220ms ease,
    box-shadow 260ms ease,
    background-color 200ms ease,
    color 200ms ease;
}

.kk-halo-like:active:not(:disabled) {
  transform: scale(0.92);
}

.kk-halo-spark-canvas {
  width: 96px;
  height: 96px;
  z-index: 15;
}

.kk-halo-heart {
  transform-origin: center;
}

.kk-halo-heart-pop {
  will-change: transform;
  animation: kk-halo-heart-spring 380ms cubic-bezier(0.34, 1.56, 0.64, 1);
}

/* Halo 霓虹细边流光脉冲环（同时声明标准 mask 与 -webkit-mask，彻底修复 Firefox 实心圆盘问题） */
.kk-halo-rim-pulse {
  position: absolute;
  inset: -2px;
  border-radius: 9999px;
  padding: 1.5px;
  background: conic-gradient(
    from 180deg,
    #d99578 0%,
    #c87a86 28%,
    #9f7b92 58%,
    #b8935a 82%,
    #d99578 100%
  );
  -webkit-mask:
    linear-gradient(#000 0 0) content-box,
    linear-gradient(#000 0 0);
  mask:
    linear-gradient(#000 0 0) content-box,
    linear-gradient(#000 0 0);
  -webkit-mask-composite: xor;
  mask-composite: exclude;
  pointer-events: none;
  animation: kk-halo-rim-sweep 740ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
}

@keyframes kk-halo-heart-spring {
  0% {
    transform: scale(0.65);
  }
  52% {
    transform: scale(1.28);
  }
  100% {
    transform: scale(1);
  }
}

@keyframes kk-halo-rim-sweep {
  0% {
    opacity: 0.95;
    transform: rotate(0deg) scale(0.96);
  }
  45% {
    opacity: 0.85;
    transform: rotate(150deg) scale(1.06);
  }
  100% {
    opacity: 0;
    transform: rotate(280deg) scale(1.12);
  }
}

@media (prefers-reduced-motion: reduce) {
  .kk-halo-heart-pop,
  .kk-halo-rim-pulse,
  .kk-halo-like {
    animation: none !important;
    transition: none !important;
  }
  .kk-halo-spark-canvas {
    display: none;
  }
}
</style>
