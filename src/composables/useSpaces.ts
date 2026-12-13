/**
 * 空间管理 Composable
 * @module composables/useSpaces
 */
import { getCurrentScope, onScopeDispose, ref } from 'vue';
import { useResource, type ApiResponse } from './useResource';
import { useAppRefreshBus } from './useAppRefreshBus';
import { API } from '@/utils/constants';
import { useAuth } from '@/composables/useAuth';
import { useToast } from '@/composables/useToast';
import { useI18n } from '@/composables/useI18n';
import { handleApiError } from '@/utils/api-helpers';
import { registerSessionCleanup } from '@/utils/session-cleanup';

/** 空间列表项 */
export interface Space {
  id: string;
  name: string;
  description?: string;
  template?: string;
  coverUrl?: string | null;
  coverStorageKey?: string | null;
  fileCount?: number;
  viewCount?: number;
  isPublic?: boolean;
  shareMode?: string;
  shareToken?: string;
  parentId?: string | null;
  productId?: string | null;
  variantId?: string | null;
  bindingState?: string;
  bindingUsesSnapshot?: boolean;
  createdAt?: number;
  updatedAt?: number;
  [key: string]: unknown;
}

/** 空间详情（含文件列表） */
export interface SpaceDetail extends Space {
  files?: SpaceFile[];
  subspaces?: Space[];
  [key: string]: unknown;
}

/** 空间文件 */
export interface SpaceFile {
  id: string;
  spaceId: string;
  fileId: string;
  section?: string;
  sortOrder?: number;
  createdAt?: number;
  [key: string]: unknown;
}

/** 添加文件到空间的载荷 */
export interface AddFilesPayload {
  fileIds?: string[];
  folderIds?: string[];
  section?: string;
}

// 全局状态：当前空间详情
const currentSpace = ref<SpaceDetail | null>(null);

registerSessionCleanup(() => {
  currentSpace.value = null;
});

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

export function useSpaces() {
  const { authFetch } = useAuth();
  const { addToast } = useToast();
  const { t } = useI18n();
  const { publishDomainRefresh } = useAppRefreshBus();

  const resource = useResource<Space>(API.SPACES);
  let loadSpaceController: AbortController | null = null;
  let loadSpaceSeq = 0;

  if (getCurrentScope()) {
    onScopeDispose(() => {
      if (loadSpaceController) {
        loadSpaceController.abort();
        loadSpaceController = null;
      }
    });
  }

  const loadSpaces = async (parentId: string | null = null): Promise<boolean> => {
    const params: Record<string, string | number | boolean> = parentId
      ? { parent_id: parentId }
      : {};
    return resource.loadItems(params);
  };

  const loadProductSpaces = async (productId: string): Promise<Space[]> => {
    const res = await authFetch(API.SPACE_BY_PRODUCT(productId)).then(
      (r) => r.json() as Promise<ApiResponse>
    );
    if (res.success) {
      return res.data as Space[];
    }
    throw new Error(res.error || res.message || t('spaces.loadFailed'));
  };

  const loadSpace = async (spaceId: string): Promise<SpaceDetail | null> => {
    const seq = ++loadSpaceSeq;
    if (loadSpaceController) {
      loadSpaceController.abort();
    }
    const controller = new AbortController();
    loadSpaceController = controller;

    try {
      const res = await authFetch(API.SPACE_BY_ID(spaceId), {
        signal: controller.signal,
      }).then((r) => r.json() as Promise<ApiResponse>);

      if (seq !== loadSpaceSeq || controller.signal.aborted) return null;

      if (res.success) {
        currentSpace.value = res.data as SpaceDetail;
        return res.data as SpaceDetail;
      }
      addToast({ message: res.message || t('spaces.loadFailed'), type: 'error' });
      return null;
    } catch (err: unknown) {
      if (isAbortError(err) || seq !== loadSpaceSeq) return null;
      handleApiError(err, { t, addToast, fallbackKey: 'spaces.networkError' });
      return null;
    } finally {
      if (loadSpaceController === controller) {
        loadSpaceController = null;
      }
    }
  };

  const createSpace = async (...args: Parameters<typeof resource.createItem>) => {
    const result = await resource.createItem(...args);
    if (result) publishDomainRefresh('spaces');
    return result;
  };

  const updateSpace = async (...args: Parameters<typeof resource.updateItem>) => {
    const result = await resource.updateItem(...args);
    if (result) publishDomainRefresh('spaces');
    return result;
  };

  const deleteSpace = async (...args: Parameters<typeof resource.deleteItem>) => {
    const result = await resource.deleteItem(...args);
    if (result) publishDomainRefresh('spaces');
    return result;
  };

  const addFilesToSpace = async (
    spaceId: string,
    fileIds: string[] | AddFilesPayload
  ): Promise<boolean> => {
    try {
      const body = Array.isArray(fileIds)
        ? { fileIds }
        : { fileIds: fileIds.fileIds, folderIds: fileIds.folderIds };

      const res = await authFetch(API.SPACE_FILES(spaceId), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }).then((r) => r.json() as Promise<ApiResponse>);

      if (res.success) {
        addToast({ message: res.message || t('spaces.addFileSuccess'), type: 'success' });
        publishDomainRefresh('spaces');
        return true;
      }
      addToast({ message: res.message || t('spaces.addFileFailed'), type: 'error' });
      return false;
    } catch (err: unknown) {
      handleApiError(err, { t, addToast, fallbackKey: 'spaces.networkError' });
      return false;
    }
  };

  const removeFilesFromSpace = async (spaceId: string, fileIds: string[]): Promise<boolean> => {
    try {
      const res = await authFetch(API.SPACE_FILES(spaceId), {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileIds }),
      }).then((r) => r.json() as Promise<ApiResponse>);

      if (res.success) {
        addToast({ message: t('spaces.removeFileSuccess'), type: 'success' });
        publishDomainRefresh('spaces');
        return true;
      }
      addToast({ message: res.message || t('spaces.removeFileFailed'), type: 'error' });
      return false;
    } catch (err: unknown) {
      handleApiError(err, { t, addToast, fallbackKey: 'spaces.networkError' });
      return false;
    }
  };

  const reorderSpaceFiles = async (spaceId: string, fileIds: string[]): Promise<boolean> => {
    try {
      const res = await authFetch(API.SPACE_FILES(spaceId) + '/order', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileIds }),
      }).then((r) => r.json() as Promise<ApiResponse>);

      if (res.success) {
        publishDomainRefresh('spaces');
        return true;
      }
      addToast({ message: res.message || t('spaces.reorderFailed'), type: 'error' });
      return false;
    } catch (err: unknown) {
      handleApiError(err, { t, addToast, fallbackKey: 'spaces.networkError' });
      return false;
    }
  };

  const loadSubspaces = async (parentId: string): Promise<Space[]> => {
    try {
      const res = await authFetch(API.SPACE_SUBSPACES(parentId)).then(
        (r) => r.json() as Promise<ApiResponse>
      );

      if (res.success) {
        return res.data as Space[];
      }
      addToast({ message: res.message || t('spaces.loadFailed'), type: 'error' });
      return [];
    } catch (err: unknown) {
      handleApiError(err, { t, addToast, fallbackKey: 'spaces.networkError' });
      return [];
    }
  };

  const createSubspace = async (
    parentId: string,
    data: Record<string, unknown>
  ): Promise<Space | null> => {
    try {
      const res = await authFetch(API.SPACE_SUBSPACES(parentId), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      }).then((r) => r.json() as Promise<ApiResponse>);

      if (res.success) {
        addToast({ message: t('spaces.createSuccess'), type: 'success' });
        publishDomainRefresh('spaces');
        return res.data as Space;
      }
      addToast({ message: res.message || t('spaces.createFailed'), type: 'error' });
      return null;
    } catch (err: unknown) {
      handleApiError(err, { t, addToast, fallbackKey: 'spaces.networkError' });
      return null;
    }
  };

  return {
    spaces: resource.items,
    currentSpace,
    loading: resource.loading,
    error: resource.error,
    errorCode: resource.errorCode,
    pagination: resource.pagination,
    loadSpaces,
    loadProductSpaces,
    loadSpace,
    createSpace,
    updateSpace,
    deleteSpace,
    addFilesToSpace,
    removeFilesFromSpace,
    reorderSpaceFiles,
    loadSubspaces,
    createSubspace,
  };
}
