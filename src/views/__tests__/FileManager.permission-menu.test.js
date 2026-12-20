import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { ref } from 'vue';
import FileManager from '../FileManager/index.vue';

const mocks = vi.hoisted(() => ({
  loadFolderData: vi.fn(),
  createFolder: vi.fn(),
  deleteFolder: vi.fn(),
  deleteFile: vi.fn(),
  renameFile: vi.fn(),
  renameFolder: vi.fn(),
  batchDeleteFiles: vi.fn(),
  addToast: vi.fn(),
  addFiles: vi.fn(),
  registerFolderRefresh: vi.fn(),
  unregisterFolderRefresh: vi.fn(),
  loadPermissions: vi.fn(),
  hasPermission: vi.fn(),
  route: null,
  routerReplace: vi.fn(),
}));

vi.mock('vue-router', async () => {
  const { reactive } = await import('vue');
  const route = reactive({ path: '/admin/files', query: {} });
  mocks.route = route;
  return {
    useRoute: () => route,
    useRouter: () => ({ replace: mocks.routerReplace }),
  };
});

const loading = ref(false);
const currentFolder = ref(null);
const subfolders = ref([]);
const files = ref([]);
const breadcrumbs = ref([]);
const error = ref(null);
const errorCode = ref(null);
const searchQuery = ref('');
const searchResults = ref([]);

vi.mock('@/composables/useFileManager', () => ({
  useFileManager: () => ({
    loading,
    currentFolder,
    subfolders,
    files,
    breadcrumbs,
    loadFolderData: mocks.loadFolderData,
    createFolder: mocks.createFolder,
    deleteFolder: mocks.deleteFolder,
    deleteFile: mocks.deleteFile,
    renameFile: mocks.renameFile,
    renameFolder: mocks.renameFolder,
    batchDeleteFiles: mocks.batchDeleteFiles,
    formatSize: () => '1 KB',
    getFileExtension: () => 'PDF',
    isImage: () => false,
    error,
    errorCode,
  }),
}));

vi.mock('@/composables/useAccessControl', () => ({
  useAccessControl: () => ({
    loadPermissions: mocks.loadPermissions,
    hasPermission: mocks.hasPermission,
  }),
}));

vi.mock('@/composables/useSearch', () => ({
  useSearch: () => ({
    searchQuery,
    searchResults,
  }),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({
    addToast: mocks.addToast,
  }),
}));

vi.mock('@/composables/useUploadQueue', () => ({
  useUploadQueue: () => ({
    addFiles: mocks.addFiles,
    registerFolderRefresh: mocks.registerFolderRefresh,
    unregisterFolderRefresh: mocks.unregisterFolderRefresh,
  }),
}));

vi.mock('@/composables/file-manager/useFileDrag', () => ({
  useFileDrag: () => ({
    isDragging: ref(false),
    onDragEnter: vi.fn(),
    onDragLeave: vi.fn(),
    onDragOver: vi.fn(),
    onDrop: vi.fn(),
  }),
}));

vi.mock('@/composables/file-manager/useFileSelection', () => ({
  useFileSelection: () => ({
    selectedIds: ref(new Set()),
    toggleSelect: vi.fn(),
    selectAll: vi.fn(),
    clearSelection: vi.fn(),
  }),
}));

vi.mock('@/composables/file-manager/useFileNavigation', () => ({
  useFileNavigation: () => ({
    navigateTo: vi.fn(),
  }),
}));

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    t: (key) => key,
  }),
}));

describe('FileManager permission menu alignment', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    loading.value = false;
    currentFolder.value = null;
    subfolders.value = [];
    files.value = [];
    breadcrumbs.value = [];
    error.value = null;
    errorCode.value = null;
    searchQuery.value = '';
    searchResults.value = [];
    mocks.route.path = '/admin/files';
    mocks.route.query = {};
    mocks.loadFolderData.mockResolvedValue(undefined);
    mocks.loadPermissions.mockResolvedValue([]);
    mocks.hasPermission.mockImplementation((permission) => permission === 'files:read');
  });

  function createWrapper() {
    return mount(FileManager, {
      global: {
        stubs: {
          ManagementListShell: { template: '<div><slot name="content" /></div>' },
          EmptyState: { template: '<div><slot name="action" /></div>' },
          ContextMenu: { template: '<div />' },
          FolderGrid: { template: '<div data-testid="folder-grid" />' },
          FileTable: { template: '<div />' },
          FileCards: { template: '<div />' },
          Skeleton: { template: '<div />' },
          ConfirmDialog: { template: '<div />' },
          FileManagerToolbar: { template: '<div />' },
          FileManagerModals: { template: '<div />' },
          TrashModal: { template: '<div />' },
          AppImage: { template: '<div />' },
          AppIcon: { template: '<div />' },
          AppCheckbox: { template: '<div />' },
          PermissionDeniedState: { template: '<div />' },
          AppButton: { template: '<button><slot name="icon-left" /><slot /></button>' },
        },
      },
    });
  }

  it('omits write actions from background and file menus for read-only users', async () => {
    const wrapper = createWrapper();
    await flushPromises();

    wrapper.vm.openBackgroundContextMenu({ clientX: 10, clientY: 20 });
    const backgroundLabels = wrapper.vm.contextMenuData.items
      .filter((item) => item.label)
      .map((item) => item.label);

    expect(backgroundLabels).not.toContain('fileManager.upload');
    expect(backgroundLabels).not.toContain('fileManager.newFolder');

    wrapper.vm.openContextMenu({ clientX: 10, clientY: 20 }, { id: 'file-1', url: '/f/1' }, 'file');
    const fileLabels = wrapper.vm.contextMenuData.items
      .filter((item) => item.label)
      .map((item) => item.label);

    expect(fileLabels).not.toContain('fileManager.contextMenu.rename');
    expect(fileLabels).not.toContain('fileManager.contextMenu.move');
    expect(fileLabels).not.toContain('fileManager.contextMenu.delete');
    expect(fileLabels).toContain('fileManager.contextMenu.share');
    expect(fileLabels).toContain('fileManager.contextMenu.download');
  });

  it('pre-gates folder tree visibility on folders:read and awaits permissions before loading folder data', async () => {
    subfolders.value = [{ id: 'folder-1', name: 'Secret Folder' }];
    mocks.hasPermission.mockImplementation((permission) => permission === 'files:read');

    const wrapper = createWrapper();
    await flushPromises();

    // 必须先加载权限再拉取目录数据，且无 folders:read 时隐藏文件夹网格
    expect(mocks.loadPermissions).toHaveBeenCalledTimes(1);
    expect(mocks.loadFolderData).toHaveBeenCalledTimes(1);
    expect(wrapper.find('[data-testid="folder-grid"]').exists()).toBe(false);

    // 具备 folders:read 时允许展示文件夹网格
    mocks.hasPermission.mockImplementation(
      (permission) => permission === 'files:read' || permission === 'folders:read'
    );
    const wrapperWithFolderPerm = createWrapper();
    await flushPromises();
    expect(wrapperWithFolderPerm.find('[data-testid="folder-grid"]').exists()).toBe(true);
  });

  it('isolates ?q= route query updates when Keep-Alive route leaves /admin/files', async () => {
    const wrapper = createWrapper();
    await flushPromises();

    mocks.route.query = { q: 'invoice' };
    await flushPromises();
    expect(searchQuery.value).toBe('invoice');

    // 切换到订单页后 ?q= 变化不应污染 FileManager 的 searchQuery
    mocks.route.path = '/admin/orders';
    mocks.route.query = { q: 'order-999' };
    await flushPromises();

    expect(searchQuery.value).toBe('invoice');
    wrapper.unmount();
  });
});
