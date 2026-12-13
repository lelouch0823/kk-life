<template>
  <div
    ref="surfaceRef"
    class="kk-tilt-surface relative"
    :class="{ 'is-tilting': isHovering && active, 'is-settling': isSettling && active }"
    :style="tiltStyle"
    @pointerenter="handlePointerEnter"
    @pointermove="handlePointerMove"
    @pointerleave="handlePointerLeave"
  >
    <slot />
    <!-- 极柔和镜面扫光层（仅精细指针设备悬停时浮现，不拦截任何交互） -->
    <span
      v-if="active && glare"
      aria-hidden="true"
      class="kk-tilt-glare pointer-events-none absolute inset-0 rounded-[inherit]"
    />
  </div>
</template>

<script setup>
import { computed, onBeforeUnmount, ref } from 'vue';

const props = defineProps({
  active: { type: Boolean, default: true },
  maxTilt: { type: Number, default: 4.5 },
  glare: { type: Boolean, default: true },
});

const surfaceRef = ref(null);
const isHovering = ref(false);
const isSettling = ref(false);
const rotateX = ref(0);
const rotateY = ref(0);
const glareX = ref(50);
const glareY = ref(50);

let rafId = null;
let settleTimer = null;

const canTiltPointer = (event) => {
  if (!props.active) return false;
  if (event?.pointerType && event.pointerType !== 'mouse') return false;
  if (
    typeof window !== 'undefined' &&
    window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches
  ) {
    return false;
  }
  return true;
};

const handlePointerEnter = (event) => {
  if (!canTiltPointer(event)) return;
  if (settleTimer) {
    clearTimeout(settleTimer);
    settleTimer = null;
  }
  isSettling.value = false;
  isHovering.value = true;
};

const handlePointerMove = (event) => {
  if (!canTiltPointer(event) || !surfaceRef.value) return;
  const rect = surfaceRef.value.getBoundingClientRect();
  if (!rect.width || !rect.height) return;

  const px = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
  const py = Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height));

  if (rafId !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(rafId);
  }
  const apply = () => {
    rafId = null;
    rotateY.value = Number(((px - 0.5) * 2 * props.maxTilt).toFixed(2));
    rotateX.value = Number(((0.5 - py) * 2 * props.maxTilt).toFixed(2));
    glareX.value = Math.round(px * 100);
    glareY.value = Math.round(py * 100);
  };
  if (typeof requestAnimationFrame === 'function') {
    rafId = requestAnimationFrame(apply);
  } else {
    apply();
  }
};

const handlePointerLeave = () => {
  if (rafId !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(rafId);
    rafId = null;
  }
  const wasHovering = isHovering.value;
  isHovering.value = false;
  rotateX.value = 0;
  rotateY.value = 0;
  glareX.value = 50;
  glareY.value = 50;
  if (wasHovering) {
    isSettling.value = true;
    clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      isSettling.value = false;
    }, 340);
  }
};

onBeforeUnmount(() => {
  if (rafId !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(rafId);
  }
  clearTimeout(settleTimer);
});

const tiltStyle = computed(() => {
  if (!props.active || (!isHovering.value && !isSettling.value)) {
    return undefined;
  }
  return {
    '--kk-tilt-rx': `${rotateX.value}deg`,
    '--kk-tilt-ry': `${rotateY.value}deg`,
    '--kk-tilt-gx': `${glareX.value}%`,
    '--kk-tilt-gy': `${glareY.value}%`,
  };
});
</script>

<style scoped>
/* 静止态零 transform / preserve-3d，防止为每个卡片无谓创建 GPU 合成层及破坏子元素 fixed 上下文 */
.kk-tilt-surface.is-tilting,
.kk-tilt-surface.is-settling {
  transform: perspective(900px) rotateX(var(--kk-tilt-rx, 0deg)) rotateY(var(--kk-tilt-ry, 0deg));
  transform-style: preserve-3d;
}

.kk-tilt-surface.is-settling {
  transition: transform 320ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1));
}

.kk-tilt-surface.is-tilting {
  transition: transform 90ms linear;
  will-change: transform;
}

.kk-tilt-glare {
  opacity: 0;
  background: radial-gradient(
    circle 180px at var(--kk-tilt-gx, 50%) var(--kk-tilt-gy, 50%),
    rgba(255, 255, 255, 0.14) 0%,
    transparent 70%
  );
  transition: opacity 260ms ease;
}

.kk-tilt-surface.is-tilting .kk-tilt-glare {
  opacity: 1;
}

@media (hover: none), (pointer: coarse), (prefers-reduced-motion: reduce) {
  .kk-tilt-surface.is-tilting,
  .kk-tilt-surface.is-settling {
    transform: none !important;
    transition: none !important;
  }
  .kk-tilt-glare {
    display: none !important;
  }
}
</style>
