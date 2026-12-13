import {
  computed,
  inject,
  onUnmounted,
  provide,
  ref,
  shallowRef,
  type ComputedRef,
  type InjectionKey,
  type Ref,
} from 'vue';
import { extractErrorMessage } from '@/utils/api-helpers';

export type SettingsLoadStatus = 'loading' | 'ready' | 'error';

export interface SettingsDirtyRegistry {
  register: (id: string, isDirtyRef: ComputedRef<boolean>) => void;
  unregister: (id: string) => void;
  hasDirty: ComputedRef<boolean>;
}

export const SETTINGS_DIRTY_REGISTRY_KEY: InjectionKey<SettingsDirtyRegistry> = Symbol(
  'settings-dirty-registry'
);

let formInstanceSeq = 0;

/**
 * 在 Settings.vue 容器层提供子页签脏状态注册表，用于切换页签或离页前拦截未保存改动。
 */
export function provideSettingsDirtyRegistry(): SettingsDirtyRegistry {
  const entries = shallowRef<Array<{ id: string; isDirty: ComputedRef<boolean> }>>([]);

  const register = (id: string, isDirtyRef: ComputedRef<boolean>): void => {
    const existing = entries.value.findIndex((item) => item.id === id);
    if (existing >= 0) {
      const next = [...entries.value];
      next[existing] = { id, isDirty: isDirtyRef };
      entries.value = next;
    } else {
      entries.value = [...entries.value, { id, isDirty: isDirtyRef }];
    }
  };

  const unregister = (id: string): void => {
    entries.value = entries.value.filter((item) => item.id !== id);
  };

  const hasDirty = computed(() => entries.value.some((entry) => Boolean(entry.isDirty.value)));

  const registry: SettingsDirtyRegistry = {
    register,
    unregister,
    hasDirty,
  };

  provide(SETTINGS_DIRTY_REGISTRY_KEY, registry);
  return registry;
}

export interface UseSettingsFormOptions {
  /** 从服务端加载并水合表单；加载失败须抛错 */
  load: (signal?: AbortSignal) => Promise<void>;
  /** 返回当前表单的规范化快照字符串，用于精确脏检测 */
  getSnapshot: () => string;
  /** 加载失败的默认兜底文案 */
  fallbackError?: string;
}

export interface UseSettingsFormReturn {
  loadStatus: Ref<SettingsLoadStatus>;
  loadError: Ref<string>;
  isLoading: ComputedRef<boolean>;
  isReady: ComputedRef<boolean>;
  isDirty: ComputedRef<boolean>;
  canSave: ComputedRef<boolean>;
  reload: () => Promise<boolean>;
  markClean: () => void;
}

/**
 * 设置页签统一表单状态机：
 * - 强制三态加载闸门（loading / ready / error）：未成功水合前禁用保存，杜绝默认值覆写服务端配置
 * - 精确基线脏检测（isDirty），并自动接入 Settings.vue 切页保护
 * - 支持重试（reload）与并发请求序列号防乱序
 */
export function useSettingsForm(options: UseSettingsFormOptions): UseSettingsFormReturn {
  const instanceId = `settings-form-${++formInstanceSeq}`;
  const loadStatus = ref<SettingsLoadStatus>('loading');
  const loadError = ref('');
  const baselineSnapshot = ref<string | null>(null);

  let requestSeq = 0;
  let activeController: AbortController | null = null;

  const isLoading = computed(() => loadStatus.value === 'loading');
  const isReady = computed(() => loadStatus.value === 'ready');
  const isDirty = computed(() => {
    if (loadStatus.value !== 'ready' || baselineSnapshot.value === null) return false;
    return options.getSnapshot() !== baselineSnapshot.value;
  });
  const canSave = computed(() => loadStatus.value === 'ready');

  const registry = inject(SETTINGS_DIRTY_REGISTRY_KEY, null);
  if (registry) {
    registry.register(instanceId, isDirty);
  }

  const abortActive = () => {
    if (activeController) {
      activeController.abort();
      activeController = null;
    }
  };

  onUnmounted(() => {
    requestSeq += 1;
    abortActive();
    registry?.unregister(instanceId);
  });

  const markClean = (): void => {
    baselineSnapshot.value = options.getSnapshot();
  };

  const reload = async (): Promise<boolean> => {
    const seq = ++requestSeq;
    abortActive();
    const controller = new AbortController();
    activeController = controller;

    loadStatus.value = 'loading';
    loadError.value = '';

    try {
      await options.load(controller.signal);
      if (seq !== requestSeq || controller.signal.aborted) return false;
      baselineSnapshot.value = options.getSnapshot();
      loadStatus.value = 'ready';
      return true;
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return false;
      if (seq !== requestSeq) return false;
      loadError.value = extractErrorMessage(err, options.fallbackError || 'Failed to load settings');
      loadStatus.value = 'error';
      return false;
    } finally {
      if (activeController === controller) {
        activeController = null;
      }
    }
  };

  return {
    loadStatus,
    loadError,
    isLoading,
    isReady,
    isDirty,
    canSave,
    reload,
    markClean,
  };
}
