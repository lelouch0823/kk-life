<template>
  <Teleport to="body">
    <div
      v-if="flights.length > 0"
      aria-hidden="true"
      class="pointer-events-none fixed inset-0 z-[10500] overflow-hidden"
    >
      <div
        v-for="flight in flights"
        :key="flight.id"
        class="kk-fly-capsule fixed top-0 left-0 flex size-9 items-center justify-center rounded-full border-2 bg-(--bg-card) shadow-lg"
        :style="getFlightStyle(flight)"
      >
        <img
          v-if="flight.imageUrl"
          :src="flight.imageUrl"
          alt=""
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
import { onBeforeUnmount, reactive, watch } from 'vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import { useSalesFlyToBag } from '@/composables/sales/useSalesFlyToBag';

const { flights, completeFlight, flushFlights } = useSalesFlyToBag();

const frameStyles = reactive({});
let rafId = null;

// 轻盈加速曲线：起飞干脆，过弧顶后受“重力”自然加速落入袋口
const easeFlyCurve = (t) => {
  if (t < 0.4) {
    return 0.4 * Math.pow(t / 0.4, 0.85);
  }
  const u = (t - 0.4) / 0.6;
  return 0.4 + 0.6 * (u * u * (1.8 - 0.8 * u));
};

const computeCapsuleStyle = (flight, rawProgress) => {
  const p = Math.min(1, Math.max(0, rawProgress));
  const t = easeFlyCurve(p);
  const inv = 1 - t;

  // 二次贝塞尔抛物线坐标
  const x = inv * inv * flight.startX + 2 * inv * t * flight.ctrlX + t * t * flight.endX;
  const y = inv * inv * flight.startY + 2 * inv * t * flight.ctrlY + t * t * flight.endY;

  // 缩放曲线：0->0.22 弹射放大至 1.14，0.22->1.0 收束落入袋口至 0.34
  let scale = 1;
  if (p < 0.22) {
    scale = 0.72 + (p / 0.22) * 0.42;
  } else {
    const down = (p - 0.22) / 0.78;
    scale = 1.14 - down * down * 0.8;
  }

  // 微旋转倾角
  const deg = -10 + p * 22;
  // 末段 12% 柔和融入袋口
  const opacity = p > 0.88 ? Math.max(0.15, 1 - ((p - 0.88) / 0.12) * 0.85) : 1;

  return {
    transform: `translate3d(${(x - 18).toFixed(1)}px, ${(y - 18).toFixed(1)}px, 0) scale(${scale.toFixed(3)}) rotate(${deg.toFixed(1)}deg)`,
    opacity: opacity.toFixed(3),
    borderColor: 'var(--sales-gold, var(--color-primary))',
    boxShadow: '0 6px 18px rgba(184, 147, 90, 0.32)',
  };
};

const getFlightStyle = (flight) =>
  frameStyles[flight.id] || computeCapsuleStyle(flight, 0);

const stopLoop = () => {
  if (rafId !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(rafId);
  }
  rafId = null;
};

const tick = (now) => {
  const active = [...flights.value];
  if (active.length === 0) {
    stopLoop();
    return;
  }

  const landedIds = [];
  for (const flight of active) {
    const raw = (now - flight.startedAt) / flight.duration;
    if (raw >= 1) {
      landedIds.push(flight.id);
    } else {
      frameStyles[flight.id] = computeCapsuleStyle(flight, raw);
    }
  }

  for (const id of landedIds) {
    delete frameStyles[id];
    completeFlight(id);
  }

  if (flights.value.length > 0 && typeof requestAnimationFrame === 'function') {
    rafId = requestAnimationFrame(tick);
  } else {
    stopLoop();
  }
};

watch(
  () => flights.value.length,
  (len) => {
    if (len > 0 && rafId === null && typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(tick);
    } else if (len === 0) {
      stopLoop();
    }
  },
  { immediate: true }
);

onBeforeUnmount(() => {
  stopLoop();
  flushFlights();
});
</script>

<style scoped>
.kk-fly-capsule {
  will-change: transform, opacity;
}
</style>
