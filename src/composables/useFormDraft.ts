/**
 * 表单草稿自动保存 Composable
 * 将表单数据防抖写入 localStorage，页面重访时提供恢复能力
 *
 * @file src/composables/useFormDraft.ts
 */

import { getCurrentScope, isRef, nextTick, onScopeDispose, ref, toRaw, watch, type Ref } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { getItem, removeItem, setItem } from '@/utils/storage';
import { registerSessionStore } from '@/utils/session-cleanup';

/** localStorage 草稿键前缀 */
export const DRAFT_STORAGE_PREFIX = 'kk-draft:';

/** 草稿快照结构 */
interface DraftSnapshot<T> {
  /** 快照版本，用于识别过期草稿 */
  version: number;
  /** 保存时间戳 (ms) */
  timestamp: number;
  /** 表单数据 */
  data: T;
}

/** useFormDraft 选项 */
export interface FormDraftOptions<T extends Record<string, unknown>> {
  /** 草稿唯一标识，如 'order-create', 'purchase-order-create' */
  key: string;
  /** 需要监听的表单数据 (Ref、ComputedRef 或 reactive 对象) */
  data: Ref<T> | T;
  /** 防抖延迟 (ms)，默认 2000 */
  debounce?: number;
  /** 需要排除的字段名或点分路径列表（如 'uploadedFiles'、'items.image'、'items.*.image'） */
  exclude?: string[];
  /** 快照版本号，变更后旧草稿自动失效，默认 1 */
  version?: number;
  /**
   * 显式恢复回调：用于组合/只读数据源逐字段回填响应式目标。
   * 未提供时将直接向响应式目标逐字段/递归写回（不经 toRaw 绕过响应式代理）。
   */
  onRestore?: (snapshot: Record<string, unknown>) => void;
  /**
   * 自定义有效内容判断：返回 false 时不提示恢复，且自动保存会清除而非落盘默认/空草稿。
   */
  isMeaningful?: (snapshot: Record<string, unknown>) => boolean;
}

/** useFormDraft 返回值 */
export interface FormDraftResult {
  /** 是否检测到可恢复的草稿 */
  hasDraft: Ref<boolean>;
  /** 草稿保存时间戳 */
  draftTimestamp: Ref<number | null>;
  /** 草稿数据（原始 JSON） */
  draftData: Ref<Record<string, unknown> | null>;
  /** 恢复草稿到表单 */
  restoreDraft: () => void;
  /** 清除草稿 */
  clearDraft: () => void;
  /** 获取格式化的相对时间文本 */
  getDraftAgeText: () => string;
}

const DRAFT_VERSION = 1;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (value instanceof Date || value instanceof RegExp) return false;
  if (typeof File !== 'undefined' && value instanceof File) return false;
  if (typeof Blob !== 'undefined' && value instanceof Blob) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isNonSerializableBinary(value: unknown): boolean {
  if (typeof File !== 'undefined' && value instanceof File) return true;
  if (typeof Blob !== 'undefined' && value instanceof Blob) return true;
  return false;
}

interface ExcludeMatcher {
  keyNames: Set<string>;
  paths: string[][];
}

function createExcludeMatcher(exclude: string[] = []): ExcludeMatcher {
  const keyNames = new Set<string>();
  const paths: string[][] = [];

  for (const rawRule of exclude) {
    const rule = typeof rawRule === 'string' ? rawRule.trim() : '';
    if (!rule) continue;
    if (rule.includes('.')) {
      const segments = rule.split('.').filter(Boolean);
      if (segments.length > 0) paths.push(segments);
    } else {
      keyNames.add(rule);
    }
  }

  return { keyNames, paths };
}

function matchPathRule(ruleSegments: string[], currentPath: string[]): boolean {
  // 支持直接精确匹配（含 * 通配符）以及忽略数组索引段的简写路径（如 items.image 匹配 items.0.image）
  const matchExact = (rule: string[], path: string[]): boolean => {
    if (rule.length !== path.length) return false;
    for (let i = 0; i < rule.length; i += 1) {
      if (rule[i] !== '*' && rule[i] !== path[i]) return false;
    }
    return true;
  };

  if (matchExact(ruleSegments, currentPath)) return true;

  const pathWithoutIndices = currentPath.filter((seg) => !/^\d+$/.test(seg));
  if (pathWithoutIndices.length !== currentPath.length) {
    return matchExact(ruleSegments, pathWithoutIndices);
  }
  return false;
}

function isExcludedPath(matcher: ExcludeMatcher, key: string, path: string[]): boolean {
  if (matcher.keyNames.has(key)) return true;
  for (const rule of matcher.paths) {
    if (matchPathRule(rule, path)) return true;
  }
  return false;
}

/**
 * 深拷贝并按排除规则递归过滤对象/数组（自动剔除函数、undefined、File/Blob 与循环引用）
 */
function sanitizeDraftValue(
  value: unknown,
  matcher: ExcludeMatcher,
  path: string[] = [],
  seen = new WeakSet<object>()
): unknown {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    return undefined;
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (isNonSerializableBinary(value)) {
    return undefined;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }

  const rawValue = toRaw(value);
  if (seen.has(rawValue)) {
    return undefined;
  }
  seen.add(rawValue);

  if (Array.isArray(rawValue)) {
    const result: unknown[] = [];
    for (let index = 0; index < rawValue.length; index += 1) {
      const item = sanitizeDraftValue(rawValue[index], matcher, [...path, String(index)], seen);
      if (item !== undefined) {
        result.push(item);
      }
    }
    return result;
  }

  if (isPlainObject(rawValue)) {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(rawValue)) {
      const nextPath = [...path, key];
      if (isExcludedPath(matcher, key, nextPath)) continue;
      const sanitized = sanitizeDraftValue(rawValue[key], matcher, nextPath, seen);
      if (sanitized !== undefined) {
        result[key] = sanitized;
      }
    }
    return result;
  }

  // 处理带 getter 的普通对象（如旧式 reactive({ get a() {...} })）
  const fallbackObj: Record<string, unknown> = {};
  for (const key of Object.keys(rawValue as Record<string, unknown>)) {
    const nextPath = [...path, key];
    if (isExcludedPath(matcher, key, nextPath)) continue;
    const sanitized = sanitizeDraftValue(
      (rawValue as Record<string, unknown>)[key],
      matcher,
      nextPath,
      seen
    );
    if (sanitized !== undefined) {
      fallbackObj[key] = sanitized;
    }
  }
  return fallbackObj;
}

/**
 * 检查快照对象是否包含至少一个非空有效值（支持递归检查嵌套对象/数组）
 */
function hasMeaningfulDraftContent(value: unknown): boolean {
  if (value === null || value === undefined || value === '' || value === 0 || value === false) {
    return false;
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasMeaningfulDraftContent(item));
  }
  if (typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some((entry) =>
      hasMeaningfulDraftContent(entry)
    );
  }
  return true;
}

/**
 * 响应式安全回填：不经 toRaw() 破坏代理，且不向 getter-only 属性直接赋值
 */
function applySnapshotToReactiveTarget(
  target: Record<string, unknown>,
  snapshot: Record<string, unknown>,
  matcher: ExcludeMatcher,
  path: string[] = []
): void {
  const rawTarget = toRaw(target);

  for (const key of Object.keys(snapshot)) {
    const nextPath = [...path, key];
    if (isExcludedPath(matcher, key, nextPath)) continue;

    const nextValue = snapshot[key];
    const descriptor = Object.getOwnPropertyDescriptor(rawTarget, key);
    const isReadonlyGetter = Boolean(descriptor && !descriptor.writable && !descriptor.set);

    if (isReadonlyGetter) {
      const currentValue = target[key];
      if (Array.isArray(currentValue) && Array.isArray(nextValue)) {
        currentValue.splice(0, currentValue.length, ...nextValue);
      } else if (
        currentValue &&
        typeof currentValue === 'object' &&
        !Array.isArray(currentValue) &&
        nextValue &&
        typeof nextValue === 'object' &&
        !Array.isArray(nextValue)
      ) {
        applySnapshotToReactiveTarget(
          currentValue as Record<string, unknown>,
          nextValue as Record<string, unknown>,
          matcher,
          nextPath
        );
      }
      continue;
    }

    const currentValue = target[key];
    if (Array.isArray(currentValue) && Array.isArray(nextValue)) {
      currentValue.splice(0, currentValue.length, ...nextValue);
    } else if (
      currentValue &&
      typeof currentValue === 'object' &&
      !Array.isArray(currentValue) &&
      nextValue &&
      typeof nextValue === 'object' &&
      !Array.isArray(nextValue)
    ) {
      applySnapshotToReactiveTarget(
        currentValue as Record<string, unknown>,
        nextValue as Record<string, unknown>,
        matcher,
        nextPath
      );
    } else {
      target[key] = nextValue;
    }
  }
}

// 活跃草稿实例清理集合：确保会话登出/401 清理 Phase 1 先同步取消所有挂起防抖定时器，
// 防止 2s 定时器在清空 localStorage 后把上一账号草稿重新写回磁盘
const activeDraftCleanupHandlers = new Set<() => void>();

function clearActiveDraftTimersAndMemory(): void {
  for (const handler of activeDraftCleanupHandlers) {
    try {
      handler();
    } catch {
      // ignore
    }
  }
}

/**
 * 清除 localStorage 中所有以 `kk-draft:` 开头的表单草稿（先取消全部挂起定时器，再清空存储）
 */
export function clearAllFormDrafts(): void {
  clearActiveDraftTimersAndMemory();
  try {
    if (typeof localStorage === 'undefined') return;
    const keysToRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key && key.startsWith(DRAFT_STORAGE_PREFIX)) {
        keysToRemove.push(key);
      }
    }
    for (const key of keysToRemove) {
      removeItem(key);
    }
  } catch {
    // 隐私模式或存储不可用时静默忽略
  }
}

registerSessionStore({
  clearMemoryAndTimers: clearActiveDraftTimersAndMemory,
  storageKeys: [{ prefix: DRAFT_STORAGE_PREFIX }],
});

/**
 * 获取当前响应式目标对象（不调用 toRaw，保持 Vue 响应式代理）
 */
function getReactiveTarget<T extends Record<string, unknown>>(data: Ref<T> | T): T {
  return isRef(data) ? data.value : data;
}

/**
 * 表单草稿自动保存 Composable
 *
 * @example
 * ```ts
 * const form = reactive({ name: '', remark: '' });
 * const { hasDraft, restoreDraft, clearDraft, getDraftAgeText } = useFormDraft({
 *   key: 'order-create',
 *   data: form,
 *   debounce: 2000,
 *   exclude: ['uploadedFiles'],
 * });
 * ```
 */
export function useFormDraft<T extends Record<string, unknown>>(
  options: FormDraftOptions<T>
): FormDraftResult {
  const storageKey = `${DRAFT_STORAGE_PREFIX}${options.key}`;
  const debounceMs = options.debounce ?? 2000;
  const excludeMatcher = createExcludeMatcher(options.exclude);
  const schemaVersion = options.version ?? DRAFT_VERSION;

  const hasDraft = ref(false) as Ref<boolean>;
  const draftTimestamp = ref<number | null>(null) as Ref<number | null>;
  const draftData = ref<Record<string, unknown> | null>(null) as Ref<Record<string, unknown> | null>;

  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let isRestoring = false;

  const checkMeaningful = (data: Record<string, unknown>): boolean => {
    if (typeof options.isMeaningful === 'function') {
      return Boolean(options.isMeaningful(data));
    }
    return hasMeaningfulDraftContent(data);
  };

  /**
   * 从当前表单数据构建快照，递归排除指定字段与不可序列化数据
   */
  function buildSnapshot(): DraftSnapshot<Record<string, unknown>> {
    const source = getReactiveTarget(options.data) || ({} as Record<string, unknown>);
    const filtered = (sanitizeDraftValue(source, excludeMatcher) ?? {}) as Record<string, unknown>;

    return {
      version: schemaVersion,
      timestamp: Date.now(),
      data: filtered,
    };
  }

  /**
   * 将快照写入 localStorage；若快照退化为空/初始默认态，则清除而非落盘幽灵草稿
   */
  function saveDraft(): void {
    try {
      const snapshot = buildSnapshot();
      if (!checkMeaningful(snapshot.data)) {
        removeItem(storageKey);
        return;
      }
      setItem(storageKey, JSON.stringify(snapshot));
    } catch {
      // QuotaExceededError 或其他存储错误，静默处理
    }
  }

  /**
   * 防抖保存
   */
  function debouncedSave(): void {
    if (isRestoring) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(saveDraft, debounceMs);
  }

  /**
   * 从 localStorage 读取草稿
   */
  function loadSnapshot(): DraftSnapshot<Record<string, unknown>> | null {
    try {
      const raw = getItem(storageKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as DraftSnapshot<Record<string, unknown>>;
      // 验证基本结构
      if (!parsed || typeof parsed !== 'object' || !parsed.data || typeof parsed.data !== 'object') {
        return null;
      }
      return parsed;
    } catch {
      // JSON 解析失败，清除损坏的草稿
      try {
        removeItem(storageKey);
      } catch {
        // ignore
      }
      return null;
    }
  }

  /**
   * 恢复草稿数据到表单
   */
  function restoreDraft(): void {
    const snapshot = draftData.value;
    if (!snapshot) return;

    const safeSnapshot = (sanitizeDraftValue(snapshot, excludeMatcher) ?? {}) as Record<
      string,
      unknown
    >;

    let restoreToken = 0;
    const currentRestore = ++restoreToken;
    isRestoring = true;
    try {
      if (typeof options.onRestore === 'function') {
        options.onRestore(safeSnapshot);
      } else {
        const current = getReactiveTarget(options.data);
        if (current && typeof current === 'object') {
          applySnapshotToReactiveTarget(
            current as Record<string, unknown>,
            safeSnapshot,
            excludeMatcher
          );
        }
      }
    } finally {
      // Vue deep watch 默认 flush:'pre' 在微任务触发；延迟至 nextTick 后解除保护，
      // 防止恢复草稿自身立即触发一次多余的 debouncedSave()
      void nextTick(() => {
        if (currentRestore === restoreToken) {
          isRestoring = false;
        }
      });
    }

    hasDraft.value = false;
    draftData.value = null;
  }

  /**
   * 清除 localStorage 中的草稿（先取消挂起防抖定时器，防止 2s 内被旧定时器写回复活）
   */
  function clearDraft(): void {
    cleanup();
    try {
      removeItem(storageKey);
    } catch {
      // ignore
    }
    hasDraft.value = false;
    draftTimestamp.value = null;
    draftData.value = null;
  }

  /**
   * 格式化草稿相对时间
   */
  function getDraftAgeText(): string {
    const ts = draftTimestamp.value;
    if (!ts) return '';

    const diffMs = Date.now() - ts;
    const diffSec = Math.floor(diffMs / 1000);
    const diffMin = Math.floor(diffSec / 60);
    const diffHour = Math.floor(diffMin / 60);
    const diffDay = Math.floor(diffHour / 24);

    const { t } = useI18n();
    if (diffSec < 60) return t('formDraft.justNow');
    if (diffMin < 60) return t('formDraft.minutesAgo', { count: diffMin });
    if (diffHour < 24) return t('formDraft.hoursAgo', { count: diffHour });
    return t('formDraft.daysAgo', { count: diffDay });
  }

  /**
   * 清理定时器（供 onUnmounted 或手动调用）
   */
  function cleanup(): void {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  }

  // ---------- 初始化 ----------

  // 立即检查草稿（不依赖 onMounted，兼容组件内外使用）
  const snapshot = loadSnapshot();
  if (snapshot) {
    // 版本不匹配，清除旧草稿
    if (snapshot.version !== schemaVersion) {
      clearDraft();
    } else {
      const sanitized = (sanitizeDraftValue(snapshot.data, excludeMatcher) ?? {}) as Record<
        string,
        unknown
      >;
      // 检查数据是否有效（至少有一个非空/非默认字段）
      if (checkMeaningful(sanitized)) {
        hasDraft.value = true;
        draftTimestamp.value = snapshot.timestamp;
        draftData.value = sanitized;
      }
    }
  }

  // 监听数据变化，防抖自动保存
  watch(
    () => getReactiveTarget(options.data),
    () => {
      debouncedSave();
    },
    { deep: true }
  );

  // 注册到活跃实例集合，保证登出/401 时 Phase 1 同步取消挂起防抖定时器与草稿提示态
  const handleSessionReset = (): void => {
    cleanup();
    hasDraft.value = false;
    draftTimestamp.value = null;
    draftData.value = null;
  };
  activeDraftCleanupHandlers.add(handleSessionReset);

  // 仅在活动 effect scope 内注册清理，避免组件外调用产生 Vue 生命周期警告
  if (getCurrentScope()) {
    onScopeDispose(() => {
      cleanup();
      activeDraftCleanupHandlers.delete(handleSessionReset);
    });
  }

  return {
    hasDraft,
    draftTimestamp,
    draftData,
    restoreDraft,
    clearDraft,
    getDraftAgeText,
  };
}
