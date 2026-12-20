import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { effectScope, ref } from 'vue';

const routerPushMock = vi.fn();
const authFetchMock = vi.fn();
const permissionsLoaded = ref(true);
const hasPermissionMock = vi.fn((_permission: string) => true);

vi.mock('vue-router', () => ({
  useRouter: () => ({
    push: routerPushMock,
  }),
}));

vi.mock('@/composables/useAuth', () => ({
  useAuth: () => ({
    authFetch: authFetchMock,
  }),
}));

vi.mock('@/composables/useAccessControl', () => ({
  useAccessControl: () => ({
    hasPermission: hasPermissionMock,
    permissionsLoaded,
  }),
}));

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
  }),
}));

import { resetCommandPaletteState, useCommandPalette } from '../useCommandPalette';

describe('useCommandPalette (single ordered source of truth & entity deep-link)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    permissionsLoaded.value = true;
    hasPermissionMock.mockReturnValue(true);
    resetCommandPaletteState();
  });

  afterEach(() => {
    resetCommandPaletteState();
    vi.useRealTimers();
  });

  it('derives built-in commands solely from admin-features without duplicate settings entry', () => {
    const scope = effectScope();
    let palette!: ReturnType<typeof useCommandPalette>;
    scope.run(() => {
      palette = useCommandPalette();
    });

    const ids = palette.filteredCommands.value.map((cmd) => cmd.id);
    expect(ids).not.toContain('action-settings');
    expect(ids.filter((id) => id.includes('settings')).length).toBeLessThanOrEqual(1);

    scope.stop();
  });

  it('keeps groupedResults and flatOrderedItems 100% aligned when remote entities arrive out of category order, and navigates with entity id', async () => {
    // 故意按乱序返回：customer -> order -> file -> product
    authFetchMock.mockResolvedValueOnce({
      json: async () => ({
        success: true,
        data: [
          { result_type: 'customer', id: 'cust-7', name: '张总', phone: '13800001111' },
          { result_type: 'order', id: 'ord-42', order_no: 'ORD-2026-042', customer_name: '张总' },
          { result_type: 'file', id: 'file-9', name: '报价单.pdf', path: '/docs' },
          { result_type: 'product', id: 'prod-3', name: '托特包', sku: 'TB-03' },
        ],
      }),
    });

    const scope = effectScope();
    let palette!: ReturnType<typeof useCommandPalette>;
    scope.run(() => {
      palette = useCommandPalette();
      palette.open();
      palette.query.value = 'zz-no-local-cmd-match';
    });

    await vi.advanceTimersByTimeAsync(350);

    // 分组顺序必须严格按 files -> products -> orders -> customers，且与 flatOrderedItems 一一对应
    const categories = palette.groupedResults.value.map((g) => g.category);
    expect(categories).toEqual(['files', 'products', 'orders', 'customers']);

    const flattenedFromGroups = palette.groupedResults.value.flatMap((g) => g.items);
    expect(flattenedFromGroups.map((i) => i.id)).toEqual(
      palette.flatOrderedItems.value.map((i) => i.id)
    );
    expect(flattenedFromGroups.map((i) => i.flatIndex)).toEqual([0, 1, 2, 3]);

    // 向下移动两次（0 -> 1 -> 2）应精准选中 orders 组的 ord-42，回车携带 query.id
    palette.moveDown();
    palette.moveDown();
    expect(palette.selectedIndex.value).toBe(2);
    expect(palette.flatOrderedItems.value[2].id).toBe('order-ord-42');

    palette.executeSelected();
    expect(routerPushMock).toHaveBeenCalledWith({
      path: '/admin/orders',
      query: { id: 'ord-42' },
    });
    expect(palette.isOpen.value).toBe(false);

    scope.stop();
  });

  it('guards moveUp/moveDown safely when result list is empty (never becomes -1)', () => {
    const scope = effectScope();
    let palette!: ReturnType<typeof useCommandPalette>;
    scope.run(() => {
      palette = useCommandPalette();
      palette.open();
      palette.query.value = 'completely-unmatched-query-xyz';
    });

    expect(palette.totalResults.value).toBe(0);
    palette.moveUp();
    expect(palette.selectedIndex.value).toBe(0);
    palette.moveDown();
    expect(palette.selectedIndex.value).toBe(0);

    scope.stop();
  });

  it('skips remote /api/manage/search requests completely when user lacks all search domain permissions (e.g. auditor)', async () => {
    hasPermissionMock.mockImplementation((perm: string) => perm === 'audit:read');

    const scope = effectScope();
    let palette!: ReturnType<typeof useCommandPalette>;
    scope.run(() => {
      palette = useCommandPalette();
      palette.open();
      palette.query.value = 'audit';
    });

    await vi.advanceTimersByTimeAsync(400);
    expect(authFetchMock).not.toHaveBeenCalled();
    expect(palette.searchResults.value).toEqual([]);

    scope.stop();
  });
});
