import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cleanupLegacyServiceWorkers,
  dismissChunkRecoveryPrompt,
  isChunkLoadError,
  normalizeSafeReloadTarget,
  recoverFromChunkError,
  resetChunkRecoveryStateForTests,
  triggerManualChunkReload,
  useChunkRecovery,
} from '../chunk-recovery';

function createMemoryStorage() {
  const store = new Map();
  return {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => {
      store.set(key, String(value));
    },
    removeItem: (key) => {
      store.delete(key);
    },
  };
}

describe('chunk-recovery', () => {
  beforeEach(() => {
    resetChunkRecoveryStateForTests();
  });

  it('identifies cross-browser dynamic chunk & preload errors', () => {
    expect(
      isChunkLoadError(
        new TypeError('Failed to fetch dynamically imported module: https://example.com/js/A.js')
      )
    ).toBe(true);
    expect(isChunkLoadError(new TypeError('Importing a module script failed.'))).toBe(true);
    expect(isChunkLoadError(new Error('error loading dynamically imported module'))).toBe(true);
    expect(isChunkLoadError(new Error('Unable to preload CSS for /assets/foo.css'))).toBe(true);
    expect(isChunkLoadError({ name: 'ChunkLoadError', message: 'Loading chunk 12 failed.' })).toBe(
      true
    );

    // 普通业务异常不误判为 chunk 加载失败
    expect(isChunkLoadError(new Error('Network request failed'))).toBe(false);
    expect(isChunkLoadError(new Error('HTTP 401 Unauthorized'))).toBe(false);
    expect(isChunkLoadError(null)).toBe(false);
  });

  it('only permits safe same-origin relative paths for reload targets', () => {
    expect(normalizeSafeReloadTarget('/admin/orders?page=2')).toBe('/admin/orders?page=2');
    expect(normalizeSafeReloadTarget('  /sales/spaces  ')).toBe('/sales/spaces');
    expect(normalizeSafeReloadTarget('//evil.example/phish')).toBeNull();
    expect(normalizeSafeReloadTarget('https://evil.example/admin')).toBeNull();
    expect(normalizeSafeReloadTarget('javascript:alert(1)')).toBeNull();
    expect(normalizeSafeReloadTarget('')).toBeNull();
  });

  it('auto-reloads once, throttles within cooldown to show prompt, and allows manual retry', () => {
    const storage = createMemoryStorage();
    const navigate = vi.fn();
    const reload = vi.fn();
    let nowValue = 1_000_000;

    const { chunkRecoveryNeeded } = useChunkRecovery();

    // 1. 首次触发：直接整页跳转到目标路由
    const first = recoverFromChunkError('/admin/products', {
      now: () => nowValue,
      storage,
      navigate,
      reload,
      currentPath: () => '/admin/dashboard',
    });
    expect(first).toBe(true);
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith('/admin/products');
    expect(chunkRecoveryNeeded.value).toBe(false);

    // 2. 冷却期内（5s 后）再次失败：停止自动刷新，拉起手动提示防止死循环
    nowValue += 5_000;
    const second = recoverFromChunkError('/admin/products', {
      now: () => nowValue,
      storage,
      navigate,
      reload,
      currentPath: () => '/admin/products',
    });
    expect(second).toBe(false);
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(chunkRecoveryNeeded.value).toBe(true);

    // 3. 手动点击刷新：清除冷却锁并重新加载
    triggerManualChunkReload({ storage, navigate, reload });
    expect(navigate).toHaveBeenCalledTimes(2);
    expect(navigate).toHaveBeenLastCalledWith('/admin/products');
    expect(chunkRecoveryNeeded.value).toBe(false);

    // 4. 关闭提示
    recoverFromChunkError('/admin/orders', { now: () => nowValue, storage, navigate, reload });
    recoverFromChunkError('/admin/orders', { now: () => nowValue + 1_000, storage, navigate, reload });
    expect(chunkRecoveryNeeded.value).toBe(true);
    dismissChunkRecoveryPrompt();
    expect(chunkRecoveryNeeded.value).toBe(false);

    // 5. 超过冷却窗口（16s 后）无 target 时触发 reload()
    nowValue += 16_000;
    const third = recoverFromChunkError(undefined, {
      now: () => nowValue,
      storage,
      navigate,
      reload,
      currentPath: () => '/admin/orders',
    });
    expect(third).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('unregisters legacy service workers and deletes only legacy PWA caches', async () => {
    const unregisterA = vi.fn().mockResolvedValue(true);
    const unregisterB = vi.fn().mockResolvedValue(true);
    const deleteCache = vi.fn().mockResolvedValue(true);

    const result = await cleanupLegacyServiceWorkers({
      serviceWorker: {
        getRegistrations: vi.fn().mockResolvedValue([
          { unregister: unregisterA },
          { unregister: unregisterB },
        ]),
      },
      cachesStorage: {
        keys: vi
          .fn()
          .mockResolvedValue([
            'workbox-precache-v2-https://index.kaylaart.com/',
            'google-fonts-cache',
            'gstatic-fonts-cache',
            'custom-unrelated-cache',
          ]),
        delete: deleteCache,
      },
    });

    expect(result).toEqual({ unregistered: 2, deletedCaches: 3 });
    expect(unregisterA).toHaveBeenCalledTimes(1);
    expect(unregisterB).toHaveBeenCalledTimes(1);
    expect(deleteCache).toHaveBeenCalledTimes(3);
    expect(deleteCache).not.toHaveBeenCalledWith('custom-unrelated-cache');
  });

  it('shows manual prompt without force-reloading when browser is offline', () => {
    const storage = createMemoryStorage();
    const navigate = vi.fn();
    const reload = vi.fn();
    const { chunkRecoveryNeeded } = useChunkRecovery();

    const triggered = recoverFromChunkError('/admin/orders', {
      storage,
      navigate,
      reload,
      isOnline: () => false,
    });

    expect(triggered).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    expect(chunkRecoveryNeeded.value).toBe(true);
  });
});
