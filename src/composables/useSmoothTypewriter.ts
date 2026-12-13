import { getCurrentScope, onScopeDispose, ref, type Ref } from 'vue';

const graphemeSegmenter =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null;

function splitGraphemes(text: string): string[] {
  if (!text) return [];
  if (graphemeSegmenter) {
    return Array.from(graphemeSegmenter.segment(text), (item) => item.segment);
  }
  // 降级：Array.from 按 Unicode 码点切分，绝不劈裂 UTF-16 代理对
  return Array.from(text);
}

/**
 * SOTA 丝滑打字机效果 Composable（字素簇/Unicode 码点安全版）
 *
 * - 使用 Intl.Segmenter / Array.from 按完整字素推进，彻底避免 Emoji / ZWJ / 罕见汉字被劈裂为乱码；
 * - 自适应速度补偿 + RAF 60fps；
 * - 安全守卫 `getCurrentScope()`，避免组件外调用产生 Vue 生命周期警告。
 */
export function useSmoothTypewriter() {
  /** 界面当前显示的文本内容 */
  const displayedContent: Ref<string> = ref('');
  /** 完整的目标内容（用于 markdown 渲染） */
  const fullContent: Ref<string> = ref('');
  /** 是否正在打字中 */
  const isTyping: Ref<boolean> = ref(false);

  let targetContent = '';
  let targetSegments: string[] = [];
  let displayedSegmentCount = 0;
  let lastFrameTime = 0;
  let accumulatedTime = 0;
  let rafId: number | null = null;

  const stopRaf = (): void => {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  };

  if (getCurrentScope()) {
    onScopeDispose(stopRaf);
  }

  const BASE_SPEED = 20;
  const MIN_SPEED = 5;
  const MAX_LAG_CHARS = 50;

  const tick = (timestamp: number): void => {
    if (!lastFrameTime) lastFrameTime = timestamp;
    const deltaTime = timestamp - lastFrameTime;
    lastFrameTime = timestamp;

    accumulatedTime += deltaTime;

    const charsRemaining = targetSegments.length - displayedSegmentCount;
    let currentSpeed = BASE_SPEED;

    if (charsRemaining > MAX_LAG_CHARS) {
      currentSpeed = Math.max(MIN_SPEED, BASE_SPEED - (charsRemaining - MAX_LAG_CHARS));
    }

    let appended = '';
    while (accumulatedTime >= currentSpeed && displayedSegmentCount < targetSegments.length) {
      appended += targetSegments[displayedSegmentCount];
      displayedSegmentCount += 1;
      accumulatedTime -= currentSpeed;
    }

    if (appended) {
      displayedContent.value += appended;
    }

    if (displayedSegmentCount < targetSegments.length) {
      isTyping.value = true;
      rafId = requestAnimationFrame(tick);
    } else {
      isTyping.value = false;
      rafId = null;
      lastFrameTime = 0;
      accumulatedTime = 0;
    }
  };

  const push = (content: string): void => {
    if (!content) return;
    targetContent += content;
    targetSegments = splitGraphemes(targetContent);
    fullContent.value = targetContent;

    if (rafId === null) {
      isTyping.value = true;
      lastFrameTime = 0;
      rafId = requestAnimationFrame(tick);
    }
  };

  const finish = (): void => {
    displayedContent.value = targetContent;
    displayedSegmentCount = targetSegments.length;
    stopRaf();
    isTyping.value = false;
    lastFrameTime = 0;
    accumulatedTime = 0;
  };

  const reset = (): void => {
    targetContent = '';
    targetSegments = [];
    displayedSegmentCount = 0;
    displayedContent.value = '';
    fullContent.value = '';
    isTyping.value = false;
    stopRaf();
    lastFrameTime = 0;
    accumulatedTime = 0;
  };

  return {
    fullContent,
    displayedContent,
    isTyping,
    push,
    finish,
    reset,
  };
}
