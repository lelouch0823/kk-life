import { readonly, ref } from 'vue';

const CHUNK_RELOAD_GUARD_KEY = 'kk_chunk_reload_guard';
const CHUNK_RELOAD_COOLDOWN_MS = 15_000;

const LEGACY_PWA_CACHE_PREFIXES = ['workbox-', 'google-fonts-cache', 'gstatic-fonts-cache'];

const CHUNK_ERROR_PATTERNS = [
  /failed to fetch dynamically imported module/i,
  /importing a module script failed/i,
  /error loading dynamically imported module/i,
  /unable to preload css/i,
  /loading chunk [\w-]+ failed/i,
  /loading css chunk [\w-]+ failed/i,
  /chunkloaderror/i,
];

interface ReloadGuardRecord {
  ts: number;
  target: string;
}

export interface ChunkRecoveryDeps {
  now?: () => number;
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  navigate?: (url: string) => void;
  reload?: () => void;
  currentPath?: () => string;
  isOnline?: () => boolean;
}

const chunkRecoveryNeeded = ref(false);
const pendingReloadTarget = ref<string | null>(null);

function getDefaultStorage(): Storage | null {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage : null;
  } catch {
    return null;
  }
}

function getDefaultCurrentPath(): string {
  if (typeof window === 'undefined' || !window.location) return '/';
  return `${window.location.pathname}${window.location.search}${window.location.hash}` || '/';
}

/**
 * 仅允许站内相对路径，防止开放重定向
 */
export function normalizeSafeReloadTarget(targetUrl?: string | null): string | null {
  if (typeof targetUrl !== 'string') return null;
  const trimmed = targetUrl.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return null;
  return trimmed;
}

function extractErrorText(error: unknown): string {
  if (!error) return '';
  if (typeof error === 'string') return error;
  if (error instanceof Error) {
    return `${error.name || ''} ${error.message || ''}`.trim();
  }
  if (typeof error === 'object') {
    const record = error as Record<string, unknown>;
    const name = typeof record.name === 'string' ? record.name : '';
    const message = typeof record.message === 'string' ? record.message : '';
    return `${name} ${message}`.trim();
  }
  return '';
}

/**
 * 识别 Vite / 浏览器在发版后加载旧 hash JS/CSS chunk 失败的典型报错
 */
export function isChunkLoadError(error: unknown): boolean {
  const text = extractErrorText(error);
  if (!text) return false;
  return CHUNK_ERROR_PATTERNS.some((pattern) => pattern.test(text));
}

function readGuardRecord(
  storage: Pick<Storage, 'getItem'> | null
): ReloadGuardRecord | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(CHUNK_RELOAD_GUARD_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ReloadGuardRecord>;
    if (typeof parsed.ts === 'number' && typeof parsed.target === 'string') {
      return { ts: parsed.ts, target: parsed.target };
    }
  } catch {
    // 忽略损坏或受限的 sessionStorage 数据
  }
  return null;
}

function writeGuardRecord(
  storage: Pick<Storage, 'setItem'> | null,
  record: ReloadGuardRecord
): void {
  if (!storage) return;
  try {
    storage.setItem(CHUNK_RELOAD_GUARD_KEY, JSON.stringify(record));
  } catch {
    // 隐私模式或存储配额不足时静默忽略
  }
}

function clearGuardRecord(storage: Pick<Storage, 'removeItem'> | null): void {
  if (!storage) return;
  try {
    storage.removeItem(CHUNK_RELOAD_GUARD_KEY);
  } catch {
    // ignore
  }
}

/**
 * 触发一次带冷却锁保护的页面自愈重载：
 * - 首次或在冷却窗口外：直接整页跳转到最新资源，用户无感恢复；
 * - 冷却窗口内重复触发（如断网或服务端持续故障）：停止自动刷新并拉起手动刷新提示，避免死循环。
 */
export function recoverFromChunkError(
  targetUrl?: string | null,
  deps: ChunkRecoveryDeps = {}
): boolean {
  const now = deps.now ?? (() => Date.now());
  const storage = deps.storage !== undefined ? deps.storage : getDefaultStorage();
  const currentPath = deps.currentPath ?? getDefaultCurrentPath;
  const isOnline =
    deps.isOnline ??
    (() => (typeof navigator === 'undefined' ? true : navigator.onLine !== false));
  const safeTarget = normalizeSafeReloadTarget(targetUrl);
  const resolvedTarget = safeTarget ?? currentPath();
  const timestamp = now();

  // 离线状态不执行破坏性整页重载（避免用户未保存表单在断网时丢失），转为手动提示恢复
  if (!isOnline()) {
    pendingReloadTarget.value = safeTarget;
    chunkRecoveryNeeded.value = true;
    return false;
  }

  const previous = readGuardRecord(storage);
  const inCooldown =
    previous !== null &&
    timestamp - previous.ts >= 0 &&
    timestamp - previous.ts < CHUNK_RELOAD_COOLDOWN_MS;

  if (inCooldown) {
    pendingReloadTarget.value = safeTarget;
    chunkRecoveryNeeded.value = true;
    return false;
  }

  writeGuardRecord(storage, { ts: timestamp, target: resolvedTarget });
  chunkRecoveryNeeded.value = false;
  pendingReloadTarget.value = null;

  if (safeTarget) {
    if (deps.navigate) {
      deps.navigate(safeTarget);
    } else if (typeof window !== 'undefined' && window.location) {
      window.location.assign(safeTarget);
    }
  } else if (deps.reload) {
    deps.reload();
  } else if (typeof window !== 'undefined' && window.location) {
    window.location.reload();
  }

  return true;
}

/**
 * 用户主动点击“立即刷新”时清除冷却锁并重新加载
 */
export function triggerManualChunkReload(deps: ChunkRecoveryDeps = {}): void {
  const storage = deps.storage !== undefined ? deps.storage : getDefaultStorage();
  const target = pendingReloadTarget.value;
  clearGuardRecord(storage);
  chunkRecoveryNeeded.value = false;
  pendingReloadTarget.value = null;

  if (target) {
    if (deps.navigate) {
      deps.navigate(target);
    } else if (typeof window !== 'undefined' && window.location) {
      window.location.assign(target);
    }
    return;
  }

  if (deps.reload) {
    deps.reload();
  } else if (typeof window !== 'undefined' && window.location) {
    window.location.reload();
  }
}

export function dismissChunkRecoveryPrompt(): void {
  chunkRecoveryNeeded.value = false;
}

export function resetChunkRecoveryStateForTests(): void {
  chunkRecoveryNeeded.value = false;
  pendingReloadTarget.value = null;
}

export function useChunkRecovery() {
  return {
    chunkRecoveryNeeded: readonly(chunkRecoveryNeeded),
    triggerManualReload: () => triggerManualChunkReload(),
    dismissRecoveryPrompt: dismissChunkRecoveryPrompt,
  };
}

/**
 * 启动时清理存量旧版 Service Worker 与 Workbox 遗留缓存（绝不注册新 SW）。
 * 对未安装过 SW 的新用户零副作用、零额外刷新。
 */
export async function cleanupLegacyServiceWorkers(
  deps: {
    serviceWorker?: Pick<ServiceWorkerContainer, 'getRegistrations'> | null;
    cachesStorage?: Pick<CacheStorage, 'keys' | 'delete'> | null;
  } = {}
): Promise<{ unregistered: number; deletedCaches: number }> {
  const swContainer =
    deps.serviceWorker !== undefined
      ? deps.serviceWorker
      : typeof navigator !== 'undefined' && 'serviceWorker' in navigator
        ? navigator.serviceWorker
        : null;

  const cachesStorage =
    deps.cachesStorage !== undefined
      ? deps.cachesStorage
      : typeof window !== 'undefined' && 'caches' in window
        ? window.caches
        : null;

  let unregistered = 0;
  let deletedCaches = 0;

  if (swContainer && typeof swContainer.getRegistrations === 'function') {
    try {
      const registrations = await swContainer.getRegistrations();
      const results = await Promise.all(
        registrations.map((registration) =>
          registration.unregister().catch(() => false)
        )
      );
      unregistered = results.filter(Boolean).length;
    } catch {
      // 浏览器受限或隐私模式下静默忽略
    }
  }

  if (cachesStorage && typeof cachesStorage.keys === 'function') {
    try {
      const keys = await cachesStorage.keys();
      const legacyKeys = keys.filter((key) =>
        LEGACY_PWA_CACHE_PREFIXES.some((prefix) => key.startsWith(prefix))
      );
      const results = await Promise.all(
        legacyKeys.map((key) => cachesStorage.delete(key).catch(() => false))
      );
      deletedCaches = results.filter(Boolean).length;
    } catch {
      // ignore
    }
  }

  return { unregistered, deletedCaches };
}
