<template>
  <span class="kk-rolling-number inline-flex items-baseline tabular-nums">
    <!-- 静止态输出单一文本节点，彻底消除读屏器逐字拼读与多余 DOM 节点 -->
    <template v-if="!isRolling">{{ textValue }}</template>
    <!-- 滚动期仅由 sr-only 提供完整读屏文本，视觉滚轮轨道标 aria-hidden -->
    <template v-else>
      <span class="sr-only">{{ textValue }}</span>
      <span aria-hidden="true" class="inline-flex items-baseline">
        <template v-for="slot in renderedSlots" :key="slot.key">
          <span
            v-if="slot.rolling"
            class="kk-reel-box"
            :class="compact ? 'kk-reel-box--compact' : ''"
          >
            <span
              :key="`${slot.key}-${rollSeq}`"
              class="kk-reel-track"
              :class="slot.dir === 'down' ? 'kk-reel-anim-down' : 'kk-reel-anim-up'"
              :data-prev="slot.prevChar"
            >
              <span class="kk-reel-cell">{{ slot.char }}</span>
            </span>
          </span>
          <span v-else>{{ slot.char }}</span>
        </template>
      </span>
    </template>
  </span>
</template>

<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue';

const props = defineProps({
  /** 支持纯数字或包含数字的格式化文本（如 12、99+、¥1,280.00、袋内 3） */
  value: { type: [Number, String], default: 0 },
  /** 极小字号（如 10px 角标）启用更紧凑的上下羽化遮罩 */
  compact: { type: Boolean, default: false },
});

const parseComparableNumber = (raw) => {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  const cleaned = String(raw ?? '').replace(/,/g, '');
  const match = cleaned.match(/-?\d+(?:\.\d+)?/);
  return match ? Number(match[0]) : null;
};

const isDigitChar = (ch) => ch >= '0' && ch <= '9';

const textValue = computed(() => String(props.value ?? ''));
const prevText = ref(textValue.value);
const isRolling = ref(false);
const rollDirection = ref('up');
const rollSeq = ref(0);
let settleTimer = null;

watch(textValue, (next, prev) => {
  if (next === prev) return;
  prevText.value = prev;

  const nextNum = parseComparableNumber(next);
  const prevNum = parseComparableNumber(prev);
  if (nextNum !== null && prevNum !== null && nextNum !== prevNum) {
    rollDirection.value = nextNum > prevNum ? 'up' : 'down';
  } else {
    rollDirection.value = next > prev ? 'up' : 'down';
  }

  rollSeq.value += 1;
  isRolling.value = true;
  clearTimeout(settleTimer);
  settleTimer = setTimeout(() => {
    isRolling.value = false;
    prevText.value = textValue.value;
  }, 420);
});

onBeforeUnmount(() => {
  clearTimeout(settleTimer);
});

const renderedSlots = computed(() => {
  if (!isRolling.value) return [];

  const nextChars = Array.from(textValue.value);
  const prevChars = Array.from(prevText.value);
  const nextLen = nextChars.length;
  const prevLen = prevChars.length;
  const dir = rollDirection.value;

  return nextChars.map((char, idx) => {
    const rightPos = nextLen - 1 - idx;
    const prevIdx = prevLen - 1 - rightPos;
    const oldChar = prevIdx >= 0 ? prevChars[prevIdx] : '';

    // 仅对真正发生变化的数字位展开上下滚动；旧字符交由 CSS 伪元素渲染
    const shouldRoll = isDigitChar(char) && oldChar !== char;
    const fallbackOld = isDigitChar(oldChar) ? oldChar : '\u00A0';

    return {
      key: `rl-${rightPos}`,
      char,
      prevChar: fallbackOld,
      rolling: shouldRoll,
      dir,
    };
  });
});
</script>

<style scoped>
.kk-rolling-number {
  font-variant-numeric: tabular-nums;
}

.kk-reel-box {
  display: inline-block;
  height: 1.22em;
  line-height: 1.22em;
  overflow: hidden;
  vertical-align: -0.16em;
  -webkit-mask-image: linear-gradient(
    to bottom,
    transparent 0%,
    #000 18%,
    #000 82%,
    transparent 100%
  );
  mask-image: linear-gradient(
    to bottom,
    transparent 0%,
    #000 18%,
    #000 82%,
    transparent 100%
  );
}

.kk-reel-box--compact {
  height: 1.15em;
  line-height: 1.15em;
  vertical-align: -0.1em;
  -webkit-mask-image: linear-gradient(
    to bottom,
    transparent 0%,
    #000 10%,
    #000 90%,
    transparent 100%
  );
  mask-image: linear-gradient(
    to bottom,
    transparent 0%,
    #000 10%,
    #000 90%,
    transparent 100%
  );
}

.kk-reel-track {
  display: flex;
  flex-direction: column;
  will-change: transform;
}

.kk-reel-cell,
.kk-reel-anim-up::before,
.kk-reel-anim-down::after {
  display: block;
  height: 1.22em;
  line-height: 1.22em;
  text-align: center;
}

.kk-reel-box--compact .kk-reel-cell,
.kk-reel-box--compact .kk-reel-anim-up::before,
.kk-reel-box--compact .kk-reel-anim-down::after {
  height: 1.15em;
  line-height: 1.15em;
}

/* 递增：旧数字在上方伪元素，新数字在下方真实 DOM，整体上滚 -50% */
.kk-reel-anim-up::before {
  content: attr(data-prev);
}

.kk-reel-anim-up {
  animation: kk-digit-reel-up 400ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
}

/* 递减：新数字在上方真实 DOM，旧数字在下方伪元素，整体从 -50% 下滚回 0% */
.kk-reel-anim-down::after {
  content: attr(data-prev);
}

.kk-reel-anim-down {
  animation: kk-digit-reel-down 400ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
}

@keyframes kk-digit-reel-up {
  from {
    transform: translate3d(0, 0%, 0);
  }
  to {
    transform: translate3d(0, -50%, 0);
  }
}

@keyframes kk-digit-reel-down {
  from {
    transform: translate3d(0, -50%, 0);
  }
  to {
    transform: translate3d(0, 0%, 0);
  }
}

@media (prefers-reduced-motion: reduce) {
  .kk-reel-anim-up::before,
  .kk-reel-anim-down::after {
    display: none;
  }
  .kk-reel-anim-up,
  .kk-reel-anim-down {
    animation: none !important;
  }
}
</style>
