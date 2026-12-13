import { beforeEach, describe, expect, it, vi } from 'vitest';
import { effectScope, ref } from 'vue';
import { runSessionCleanup } from '@/utils/session-cleanup';
import { useScopedStorage } from '../useScopedStorage';

const mockCurrentUser = ref<{ id?: string } | null>({ id: 'user-a' });

vi.mock('@/composables/useAuth', () => ({
  useAuth: () => ({
    currentUser: mockCurrentUser,
  }),
}));

describe('useScopedStorage', () => {
  beforeEach(() => {
    localStorage.clear();
    mockCurrentUser.value = { id: 'user-a' };
  });

  it('isolates persisted values per account scope and migrates legacy key safely', () => {
    localStorage.setItem('kk_test_legacy', JSON.stringify(['迷宫碟', '汤盘']));

    const scope = effectScope();
    scope.run(() => {
      const store = useScopedStorage<string[]>('kk_test_recent', [], {
        legacyKey: 'kk_test_legacy',
      });

      // 首次读取自动迁移历史无作用域键到 user-a 分桶并删除旧键
      expect(store.state.value).toEqual(['迷宫碟', '汤盘']);
      expect(localStorage.getItem('kk_test_legacy')).toBeNull();
      expect(localStorage.getItem('kk_test_recent:user-a')).toBe(
        JSON.stringify(['迷宫碟', '汤盘'])
      );

      // 切换到 user-b 时不串读 user-a 数据
      mockCurrentUser.value = { id: 'user-b' };
      expect(store.state.value).toEqual([]);
      store.write(['花瓶']);
      expect(localStorage.getItem('kk_test_recent:user-b')).toBe(JSON.stringify(['花瓶']));

      // 切回 user-a 恢复原分桶
      mockCurrentUser.value = { id: 'user-a' };
      expect(store.state.value).toEqual(['迷宫碟', '汤盘']);
    });
    scope.stop();
  });

  it('syncs updates across browser tabs via storage event and clears memory + storage on session cleanup', () => {
    const scope = effectScope();
    scope.run(() => {
      const store = useScopedStorage<string>('kk_test_layout', 'row', {
        deserialize: (raw) => (raw === 'grid' || raw === 'row' ? raw : 'row'),
        serialize: (v) => v,
      });

      store.write('grid');
      expect(store.state.value).toBe('grid');

      // 模拟另一标签页修改同分桶值
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: 'kk_test_layout:user-a',
          newValue: 'row',
        })
      );
      expect(store.state.value).toBe('row');

      // 登出两阶段清理：同时清内存与 localStorage 前缀分桶
      store.write('grid');
      runSessionCleanup();
      expect(store.state.value).toBe('row');
      expect(localStorage.getItem('kk_test_layout:user-a')).toBeNull();
    });
    scope.stop();
  });
});
