<template>
  <Teleport to="body">
    <div
      v-if="flights.length > 0"
      aria-hidden="true"
      class="pointer-events-none fixed inset-0 z-[var(--z-toast,300)] overflow-hidden"
    >
      <div
        v-for="flight in flights"
        :key="flight.id"
        :ref="(el) => bindFlightElement(flight, el)"
        class="kk-fly-capsule fixed top-0 left-0 flex size-9 items-center justify-center rounded-full border-2 bg-(--bg-card) shadow-lg"
        :style="getInitialCapsuleStyle(flight)"
      >
        <img
          v-if="flight.imageUrl"
          :src="flight.imageUrl"
          alt=""
          decoding="async"
          class="size-full rounded-full object-contain p-0.5"
        />
        <AppIcon
          v-else
          name="cube"
          class="size-4"
          style="color: var(--sales-gold-deep, var(--color-primary))"
        />

        <!-- 一次加购多件时在胶囊右下角附带迷你 +N 徽标 -->
        <span
          v-if="flight.qty > 1"
          class="sales-editorial-mono absolute -right-1.5 -bottom-1 inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[9px] leading-none font-semibold text-(--text-inverse)"
          style="background-color: var(--sales-gold-deep, var(--color-primary))"
        >
          +{{ flight.qty > 99 ? '99' : flight.qty }}
        </span>
      </div>
    </div>
  </Teleport>
</template>

<script setup>
import { onBeforeUnmount, watch } from 'vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import { useSalesFlyToBag } from '@/composables/sales/useSalesFlyToBag';

const { flights, completeFlight, flushFlights } = useSalesFlyToBag();

const SAMPLE_STEPS = 18;
const activeAnimations = new Map();
const fallbackTimers = new Map();

// 轻盈加速曲线：起飞干脆，过弧顶后受重力自然加速落入袋口
const easeFlyCurve = (t) => {
  if (t < 0.4) {
    return 0.4 * Math.pow(t / 0.4, 0.85);
  }
  const u = (t - 0.4) / 0.6;
  return 0.4 + 0.6 * (u * u * (1.8 - 0.8 * u));
};

const computeFrameSample = (flight, rawProgress) => {
  const p = Math.min(1, Math.max(0, rawProgress));
  const t = easeFlyCurve(p);
  const inv = 1 - t;

  const x = inv * inv * flight.startX + 2 * inv * t * flight.ctrlX + t * t * flight.endX;
  const y = inv * inv * flight.startY + 2 * inv * t * flight.ctrlY + t * t * flight.endY;

  let scale = 1;
  if (p < 0.22) {
    scale = 0.72 + (p / 0.22) * 0.42;
  } else {
    const down = (p - 0.22) / 0.78;
    scale = 1.14 - down * down * 0.8;
  }

  const deg = -10 + p * 22;
  const opacity = p > 0.88 ? Math.max(0.15, 1 - ((p - 0.88) / 0.12) * 0.85) : 1;

  return {
    transform: `translate3d(${(x - 18).toFixed(1)}px, ${(y - 18).toFixed(1)}px, 0) scale(${scale.toFixed(3)}) rotate(${deg.toFixed(1)}deg)`,
    opacity: Number(opacity.toFixed(3)),
    offset: Number(p.toFixed(4)),
  };
};

const buildKeyframes = (flight) => {
  const frames = [];
  for (let i = 0; i <= SAMPLE_STEPS; i += 1) {
    frames.push(computeFrameSample(flight, i / SAMPLE_STEPS));
  }
  return frames;
};

const getInitialCapsuleStyle = (flight) => {
  const start = computeFrameSample(flight, 0);
  return {
    transform: start.transform,
    opacity: String(start.opacity),
    borderColor: 'var(--sales-gold, var(--color-primary))',
    boxShadow: '0 6px 18px rgba(184, 147, 90, 0.32)',
  };
};

const cleanupFlightRuntime = (flightId) => {
  const anim = activeAnimations.get(flightId);
  if (anim) {
    activeAnimations.delete(flightId);
    try {
      anim.cancel();
    } catch {
      // ignore
    }
  }
  const timer = fallbackTimers.get(flightId);
  if (timer) {
    clearTimeout(timer);
    fallbackTimers.delete(flightId);
  }
};

/**
 * 使用 Web Animations API（WAAPI）将二次贝塞尔飞行直接下沉至浏览器合成器线程，
 * 全程零 Vue 响应式逐帧重绘，低端机亦可稳定 60fps。
 */
const bindFlightElement = (flight, el) => {
  if (!el) {
    cleanupFlightRuntime(flight.id);
    return;
  }
  if (activeAnimations.has(flight.id) || fallbackTimers.has(flight.id)) {
    return;
  }

  if (typeof el.animate === 'function') {
    try {
      const animation = el.animate(buildKeyframes(flight), {
        duration: Math.max(120, Number(flight.duration || 500)),
        easing: 'linear',
        fill: 'forwards',
      });
      activeAnimations.set(flight.id, animation);
      const settle = () => {
        if (!activeAnimations.has(flight.id)) return;
        activeAnimations.delete(flight.id);
        completeFlight(flight.id);
      };
      animation.onfinish = settle;
      animation.oncancel = settle;
      return;
    } catch {
      // 极老内核不支持 WAAPI 时走定时器兜底
    }
  }

  const timer = setTimeout(() => {
    fallbackTimers.delete(flight.id);
    completeFlight(flight.id);
  }, Math.min(360, Number(flight.duration || 300)));
  fallbackTimers.set(flight.id, timer);
};

// 同步清理已从列表提前移除（如并发上限淘汰）的动画句柄
watch(
  () => flights.value.map((f) => f.id),
  (activeIds) => {
    const valid = new Set(activeIds);
    for (const id of [...activeAnimations.keys()]) {
      if (!valid.has(id)) cleanupFlightRuntime(id);
    }
    for (const id of [...fallbackTimers.keys()]) {
      if (!valid.has(id)) cleanupFlightRuntime(id);
    }
  }
);

onBeforeUnmount(() => {
  for (const id of [...activeAnimations.keys()]) {
    cleanupFlightRuntime(id);
  }
  for (const id of [...fallbackTimers.keys()]) {
    cleanupFlightRuntime(id);
  }
  flushFlights();
});
</script>

<style scoped>
.kk-fly-capsule {
  will-change: transform, opacity;
}
</style>
