import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { useFileManager } from '../useFileManager';

const mockAuthFetch = vi.fn();
const mockIsAuthenticated = ref(false);
const mockPermissionsLoaded = ref(false);
const mockHasPermission = vi.fn(() => true);
const mockLoadPermissions = vi.fn(async () => []);
const toastSuccess = vi.fn();
const toastError = vi.fn();

vi.mock('../useAuth', () => ({
  useAuth: () => ({
    authFetch: mockAuthFetch,
    isAuthenticated: mockIsAuthenticated,
  }),
}));

vi.mock('../useAccessControl', () => ({
  useAccessControl: () => ({
    hasPermission: mockHasPermission,
    permissionsLoaded: mockPermissionsLoaded,
    loadPermissions: mockLoadPermissions,
  }),
}));

vi.mock('../useToast', () => ({
  useToast: () => ({
    success: toastSuccess,
    error: toastError,
  }),
}));

vi.mock('../useI18n', () => ({
  useI18n: () => ({
    t: (key) => key,
  }),
}));

describe('useFileManager authz behavior', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIsAuthenticated.value = false;
    mockPermissionsLoaded.value = false;
    mockHasPermission.mockReturnValue(true);
  });

  it('keeps page-level error clean when mutation is forbidden', async () => {
    mockAuthFetch.mockResolvedValueOnce({
      json: () => Promise.resolve({ success: false, message: '权限不足: folders:write' }),
    });

    const store = useFileManager();
    const ok = await store.createFolder({ name: 'new-folder' });

    expect(ok).toBe(false);
    expect(store.errorCode.value).toBe(null);
    expect(store.error.value).toBe(null);
    expect(toastError).toHaveBeenCalled();
  });

  it('sets page-level forbidden error when loading list is forbidden', async () => {
    const forbidden = new Error('权限不足: files:read');
    forbidden.status = 403;
    forbidden.data = { error: '权限不足: files:read' };
    mockAuthFetch.mockRejectedValueOnce(forbidden);

    const store = useFileManager();
    await store.loadFolderData('folder-1');

    expect(store.errorCode.value).toBe('FORBIDDEN');
    expect(store.error.value).toContain('权限不足');
  });

  it('loads root files when folders request is forbidden but files request succeeds', async () => {
    const foldersForbidden = new Error('权限不足: folders:read');
    foldersForbidden.status = 403;
    foldersForbidden.data = { error: '权限不足: folders:read' };
    mockAuthFetch.mockRejectedValueOnce(foldersForbidden).mockResolvedValueOnce({
      json: () =>
        Promise.resolve({
          success: true,
          data: [{ id: 'file-1', name: 'root-file.jpg' }],
        }),
    });

    const store = useFileManager();
    await store.loadFolderData();

    expect(store.errorCode.value).toBe(null);
    expect(store.error.value).toBe(null);
    expect(store.subfolders.value).toEqual([]);
    expect(store.files.value).toEqual([{ id: 'file-1', name: 'root-file.jpg' }]);
  });

  it('skips /api/manage/folders request entirely when user lacks folders:read permission (zero 403)', async () => {
    mockIsAuthenticated.value = true;
    mockPermissionsLoaded.value = true;
    mockHasPermission.mockImplementation((perm) => perm === 'files:read');
    mockAuthFetch.mockResolvedValueOnce({
      json: () =>
        Promise.resolve({
          success: true,
          data: [{ id: 'file-2', name: 'viewer-file.jpg' }],
        }),
    });

    const store = useFileManager();
    await store.loadFolderData();

    expect(mockAuthFetch).toHaveBeenCalledTimes(1);
    expect(mockAuthFetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/manage/files?'),
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
    expect(store.subfolders.value).toEqual([]);
    expect(store.files.value).toEqual([{ id: 'file-2', name: 'viewer-file.jpg' }]);
  });
});
