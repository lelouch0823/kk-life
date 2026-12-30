import { onActivated, onDeactivated, onMounted, onUnmounted, watch } from 'vue';
import { useAI } from '@/composables/useAI';

type ValueOrGetter<T> = T | (() => T);

export interface AIPageContextOptions {
  path: ValueOrGetter<string>;
  pageTitle: ValueOrGetter<string>;
  selectedId?: ValueOrGetter<string | null>;
  selectedType?: ValueOrGetter<string | null>;
}

function resolveValue<T>(input: ValueOrGetter<T> | undefined, fallback: T): T {
  if (input === undefined) return fallback;
  return typeof input === 'function' ? (input as () => T)() : input;
}

/**
 * 业务页面 AI 上下文注入（Keep-Alive 安全）：
 * - 页面激活（mounted / activated）及选中实体变化时写入 path/pageTitle/selectedId/selectedType；
 * - 失活或卸载时仅在当前全局 AI 上下文仍归属本页选中实体时清理选中态，避免覆盖新激活页面的上下文。
 */
export function useAIPageContext(options: AIPageContextOptions): void {
  const { setContext, context } = useAI();
  let active = true;

  const sync = (): void => {
    if (!active) return;
    setContext({
      path: resolveValue(options.path, ''),
      pageTitle: resolveValue(options.pageTitle, ''),
      selectedId: resolveValue(options.selectedId, null) ?? null,
      selectedType: resolveValue(options.selectedType, null) ?? null,
    });
  };

  const clearIfOwned = (): void => {
    if (!context?.value || typeof context.value !== 'object') return;
    const currentId = resolveValue(options.selectedId, null) ?? null;
    const currentType = resolveValue(options.selectedType, null) ?? null;
    if (context.value.selectedId === currentId && context.value.selectedType === currentType) {
      setContext({ selectedId: null, selectedType: null });
    }
  };

  watch(
    () => [
      resolveValue(options.path, ''),
      resolveValue(options.pageTitle, ''),
      resolveValue(options.selectedId, null),
      resolveValue(options.selectedType, null),
    ],
    () => sync(),
    { immediate: true, flush: 'post' }
  );

  onMounted(() => {
    active = true;
    sync();
  });

  onActivated(() => {
    active = true;
    sync();
  });

  onDeactivated(() => {
    clearIfOwned();
    active = false;
  });

  onUnmounted(() => {
    clearIfOwned();
    active = false;
  });
}
