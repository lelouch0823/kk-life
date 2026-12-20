import { ref, computed, getCurrentScope, onScopeDispose } from 'vue';
import { chunkArray, runBatched } from '@/utils/batch';
import { useToast } from './useToast';
import { useAuth } from './useAuth';
import { useAccessControl } from './useAccessControl';
import { useI18n } from './useI18n';
import { useAppRefreshBus } from './useAppRefreshBus';
import { formatSize, formatDate, getFileExtension, isImage } from '@/utils/formatters';
import { API } from '@/utils/constants';
import { classifyError, extractErrorMessage } from '@/utils/api-helpers';
import { ErrorCode, isAuthError } from '@/utils/error-codes';

/** 与后端 trash.js TRASH_BATCH_MAX_ITEMS(100)、file.js ids.max(100) 对齐 */
const BATCH_MAX_ITEMS = 100;
/** 清空回收站前端单次触发安全上限（每轮后端清理 50 项，最多 40 轮即 2000 项） */
export const MAX_EMPTY_TRASH_ROUNDS = 40;

/** 文件夹信息接口 */
export interface FolderInfo {
  id: string;
  name: string;
  parentId?: string;
  isTrash?: boolean;
  [key: string]: unknown;
}

/** 面包屑项接口 */
export interface Breadcrumb {
  id?: string;
  name: string;
  path?: string;
  [key: string]: unknown;
}

/** 文件/文件夹列表项接口 */
export interface FileItem {
  id: string;
  name: string;
  type: 'file' | 'folder';
  url?: string;
  size?: number;
  [key: string]: unknown;
}

interface ApiResponse {
  success: boolean;
  message?: string;
  data?: FolderInfo | FileItem[] | Record<string, unknown> | Record<string, unknown>[];
  pagination?: { total?: number; page?: number; limit?: number };
  [key: string]: unknown;
}

interface FolderDetailResponse {
  success: boolean;
  message?: string;
  data?: {
    id: string;
    name: string;
    parentId?: string;
    subfolders: FileItem[];
    files: FileItem[];
    breadcrumbs: Breadcrumb[];
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

interface TrashResponse {
  success: boolean;
  message?: string;
  data?: FileItem[];
  [key: string]: unknown;
}

interface EmptyTrashResponseData {
  deletedFiles?: number;
  deletedFolders?: number;
  hasMore?: boolean;
}

interface EmptyTrashResponse {
  success: boolean;
  message?: string;
  data?: EmptyTrashResponseData;
  [key: string]: unknown;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

function getErrorStatus(err: unknown): number {
  if (typeof err === 'object' && err !== null && 'status' in err) {
    return Number((err as Record<string, unknown>).status) || 0;
  }
  return 0;
}

function extractApiErrorOrFallback(err: unknown, fallback: string): string {
  if (typeof err === 'object' && err !== null) {
    const obj = err as Record<string, unknown>;
    if ('status' in obj || 'code' in obj || 'data' in obj) {
      return extractErrorMessage(err, fallback);
    }
  }
  return fallback;
}

export function useFileManager() {
  const toast = useToast();
  const { authFetch, isAuthenticated } = useAuth();
  const { hasPermission, permissionsLoaded, loadPermissions } = useAccessControl();
  const { publishDomainRefresh } = useAppRefreshBus();
  const { t } = useI18n();

  const resolveCanReadFolders = async (): Promise<boolean> => {
    if (permissionsLoaded.value) {
      return hasPermission('folders:read');
    }
    if (isAuthenticated?.value) {
      await loadPermissions();
      if (permissionsLoaded.value) {
        return hasPermission('folders:read');
      }
    }
    // 权限未水合或瞬态加载失败时交由后端兜底校验，避免误拦截
    return true;
  };

  const loading = ref<boolean>(false);
  const actionLoading = ref<boolean>(false);
  const error = ref<string | null>(null);
  const errorCode = ref<string | null>(null);
  const currentFolder = ref<FolderInfo | null>(null); // null = root
  const subfolders = ref<FileItem[]>([]);
  const files = ref<FileItem[]>([]);
  const breadcrumbs = ref<Breadcrumb[]>([]);
  const selectedFiles = ref<FileItem[]>([]);

  // F4：根目录文件分页（子文件夹接口返回全量，根目录走分页列表接口）
  const ROOT_FILES_PAGE_SIZE = 100;
  const rootFilesPage = ref<number>(1);
  const rootFilesTotal = ref<number>(0);
  const loadingMoreRootFiles = ref<boolean>(false);
  const hasMoreRootFiles = computed<boolean>(
    () => currentFolder.value === null && files.value.length < rootFilesTotal.value
  );

  let folderAbortController: AbortController | null = null;
  let trashAbortController: AbortController | null = null;
  let folderRequestSeq = 0;
  let trashRequestSeq = 0;

  if (getCurrentScope()) {
    onScopeDispose(() => {
      if (folderAbortController) {
        folderAbortController.abort();
        folderAbortController = null;
      }
      if (trashAbortController) {
        trashAbortController.abort();
        trashAbortController = null;
      }
    });
  }

  const resolveErrorCode = (status: number): string | null => {
    const code = classifyError({ status });
    if (code === ErrorCode.FORBIDDEN || code === ErrorCode.UNAUTHORIZED) return code;
    return null;
  };

  const getErrorMessage = (err: unknown): string => extractErrorMessage(err, t('fileOps.loadFailed'));
  const isForbiddenError = (status: number): boolean => resolveErrorCode(status) === ErrorCode.FORBIDDEN;

  const normalizeFileList = (payload: unknown): FileItem[] => {
    if (Array.isArray(payload)) return payload as FileItem[];
    if (
      payload &&
      typeof payload === 'object' &&
      'data' in payload &&
      Array.isArray((payload as Record<string, unknown>).data)
    ) {
      return (payload as Record<string, FileItem[]>).data;
    }
    return [];
  };

  const setErrorState = (
    message: string,
    status: number = 0,
    options: Record<string, unknown> = {}
  ): void => {
    const { silent = false, toastMessage = null, setGlobal = true } = options;
    const code = resolveErrorCode(status);
    if (setGlobal) {
      errorCode.value = code;
      error.value = message || t('fileOps.loadFailed');
    }
    if (!silent && (!setGlobal || !isAuthError(code))) {
      toast.error((toastMessage as string) || message || error.value || t('fileOps.loadFailed'));
    }
  };

  const loadFolderData = async (
    folderId: string | null = null,
    options: Record<string, unknown> = {}
  ): Promise<void> => {
    const { silent = false } = options;
    const isRootLoadMore = Boolean(options.append);
    const rootPage = isRootLoadMore ? Number(options.page) || 1 : 1;

    if (folderId && isRootLoadMore) return; // 追加模式只对根目录有意义

    const seq = ++folderRequestSeq;
    if (folderAbortController) {
      folderAbortController.abort();
    }
    const controller = new AbortController();
    folderAbortController = controller;

    if (!silent) {
      loading.value = true;
      error.value = null;
      errorCode.value = null;
      selectedFiles.value = [];
    }

    try {
      if (folderId) {
        const canReadFolders = await resolveCanReadFolders();
        if (seq !== folderRequestSeq || controller.signal.aborted) return;
        if (!canReadFolders) {
          subfolders.value = [];
          files.value = [];
          setErrorState(t('common.error.forbidden'), 403, { silent });
          return;
        }
        const res: FolderDetailResponse = await authFetch(API.FOLDER_BY_ID(folderId), {
          signal: controller.signal,
        }).then((r) => r.json());

        if (seq !== folderRequestSeq || controller.signal.aborted) return;

        if (res.success && res.data) {
          currentFolder.value = {
            id: res.data.id,
            name: res.data.name,
            parentId: res.data.parentId,
          };
          subfolders.value = res.data.subfolders || [];
          files.value = res.data.files || [];
          breadcrumbs.value = res.data.breadcrumbs || [];
        } else {
          setErrorState(res.message || '');
        }
        return;
      }

      // 根目录追加分页：不再重复拉取 folders，且失败时保留已加载文件
      if (isRootLoadMore) {
        const filesRes: ApiResponse = await authFetch(
          `${API.FILES}?limit=${ROOT_FILES_PAGE_SIZE}&page=${rootPage}`,
          { signal: controller.signal }
        ).then((r) => r.json());

        if (seq !== folderRequestSeq || controller.signal.aborted) return;

        if (filesRes?.success) {
          const pageFiles = normalizeFileList(filesRes.data);
          rootFilesTotal.value = Number(filesRes.pagination?.total ?? files.value.length + pageFiles.length);
          rootFilesPage.value = rootPage;
          const seen = new Set(files.value.map((f) => f.id));
          files.value = [...files.value, ...pageFiles.filter((f) => !seen.has(f.id))];
        } else {
          setErrorState(filesRes?.message || t('fileOps.loadFailed'), 0, {
            silent: false,
            toastMessage: filesRes?.message || t('fileOps.loadFailed'),
            setGlobal: false,
          });
        }
        return;
      }

      // 根目录首屏加载：先按 folders:read 前置门控，无文件夹读权限时直接跳过 /folders 杜绝 403
      const canReadFolders = await resolveCanReadFolders();
      if (seq !== folderRequestSeq || controller.signal.aborted) return;

      const foldersPromise: Promise<ApiResponse | null> = canReadFolders
        ? authFetch(API.FOLDERS, { signal: controller.signal }).then((r) => r.json())
        : Promise.resolve(null);

      const [foldersRes, filesRes] = await Promise.allSettled([
        foldersPromise,
        authFetch(`${API.FILES}?limit=${ROOT_FILES_PAGE_SIZE}&page=${rootPage}`, {
          signal: controller.signal,
        }).then((r) => r.json()),
      ]);

      if (seq !== folderRequestSeq || controller.signal.aborted) return;
      if (foldersRes.status === 'rejected' && isAbortError(foldersRes.reason)) return;
      if (filesRes.status === 'rejected' && isAbortError(filesRes.reason)) return;

      currentFolder.value = null;
      breadcrumbs.value = [];

      let folderError: { status: number; message: string } | null = null;
      if (!canReadFolders) {
        subfolders.value = [];
      } else if (
        foldersRes.status === 'fulfilled' &&
        foldersRes.value &&
        typeof foldersRes.value === 'object' &&
        (foldersRes.value as ApiResponse).success
      ) {
        subfolders.value = ((foldersRes.value as ApiResponse).data as FileItem[]) || [];
      } else {
        subfolders.value = [];
        if (foldersRes.status === 'fulfilled') {
          folderError = {
            status: 0,
            message: (foldersRes.value as ApiResponse)?.message || t('fileOps.loadFailed'),
          };
        } else {
          folderError = {
            status: getErrorStatus(foldersRes.reason),
            message: getErrorMessage(foldersRes.reason),
          };
        }
      }

      if (
        filesRes.status === 'fulfilled' &&
        filesRes.value &&
        typeof filesRes.value === 'object' &&
        (filesRes.value as ApiResponse).success
      ) {
        const pageFiles = normalizeFileList((filesRes.value as ApiResponse).data);
        const pagination = (filesRes.value as ApiResponse).pagination;
        rootFilesTotal.value = Number(pagination?.total ?? pageFiles.length) || pageFiles.length;
        rootFilesPage.value = rootPage;
        files.value = pageFiles;
      } else {
        const status = filesRes.status === 'fulfilled' ? 0 : getErrorStatus(filesRes.reason);
        const msg =
          filesRes.status === 'fulfilled'
            ? (filesRes.value as ApiResponse)?.message || t('fileOps.loadFailed')
            : getErrorMessage(filesRes.reason);
        files.value = [];
        setErrorState(msg, status, { silent, toastMessage: t('fileOps.loadFailed') });
        return;
      }

      if (folderError && !isForbiddenError(folderError.status)) {
        setErrorState(folderError.message, folderError.status, {
          silent,
          toastMessage: t('fileOps.loadFailed'),
          setGlobal: false,
        });
      }
    } catch (err: unknown) {
      if (isAbortError(err) || seq !== folderRequestSeq) return;
      const status = getErrorStatus(err);
      const msg = getErrorMessage(err);
      setErrorState(msg, status, {
        silent: isRootLoadMore ? false : silent,
        toastMessage: t('fileOps.loadFailed'),
        setGlobal: !isRootLoadMore,
      });
    } finally {
      if (folderAbortController === controller) {
        folderAbortController = null;
      }
      if (!silent && seq === folderRequestSeq) {
        loading.value = false;
      }
    }
  };

  const loadMoreRootFiles = async (): Promise<void> => {
    if (loadingMoreRootFiles.value || !hasMoreRootFiles.value) return;
    loadingMoreRootFiles.value = true;
    try {
      await loadFolderData(null, { silent: true, page: rootFilesPage.value + 1, append: true });
    } finally {
      loadingMoreRootFiles.value = false;
    }
  };

  const createFolder = async (data: Record<string, unknown>): Promise<boolean> => {
    try {
      const payload = { ...data };
      if (!data.parentId && currentFolder.value) {
        payload.parentId = currentFolder.value.id;
      }

      const res: ApiResponse = await authFetch(API.FOLDERS, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }).then((r) => r.json());

      if (res.success) {
        toast.success(t('fileOps.folderCreateSuccess'));
        publishDomainRefresh('files');
        loadFolderData(currentFolder.value?.id);
        return true;
      }
      setErrorState(res.message || '', 0, { setGlobal: false });
      return false;
    } catch (err: unknown) {
      setErrorState(extractApiErrorOrFallback(err, t('fileOps.createFailed')), getErrorStatus(err), {
        setGlobal: false,
      });
      return false;
    }
  };

  const updateFolder = async (id: string, data: Record<string, unknown>): Promise<boolean> => {
    try {
      const res: ApiResponse = await authFetch(API.FOLDER_BY_ID(id), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      }).then((r) => r.json());

      if (res.success) {
        toast.success(t('fileOps.updateSuccess'));
        publishDomainRefresh('files');
        loadFolderData(currentFolder.value?.id);
        return true;
      }
      setErrorState(res.message || '', 0, { setGlobal: false });
      return false;
    } catch (err: unknown) {
      setErrorState(extractApiErrorOrFallback(err, t('fileOps.updateFailed')), getErrorStatus(err), {
        setGlobal: false,
      });
      return false;
    }
  };

  const deleteFolder = async (id: string): Promise<boolean> => {
    try {
      const res: ApiResponse = await authFetch(API.FOLDER_BY_ID(id), {
        method: 'DELETE',
      }).then((r) => r.json());

      if (res.success) {
        toast.success(t('fileOps.deleteSuccess'));
        publishDomainRefresh('files');
        if (currentFolder.value && currentFolder.value.id === id) {
          loadFolderData(currentFolder.value.parentId);
        } else {
          loadFolderData(currentFolder.value?.id);
        }
        return true;
      }
      setErrorState(res.message || '', 0, { setGlobal: false });
      return false;
    } catch (err: unknown) {
      setErrorState(extractApiErrorOrFallback(err, t('fileOps.deleteFailed')), getErrorStatus(err), {
        setGlobal: false,
      });
      return false;
    }
  };

  const deleteFile = async (fileId: string): Promise<boolean> => {
    try {
      const res: ApiResponse = await authFetch(`${API.FILES}/${fileId}`, {
        method: 'DELETE',
      }).then((r) => r.json());

      if (res.success) {
        toast.success(t('fileOps.fileDeleted'));
        publishDomainRefresh('files');
        loadFolderData(currentFolder.value?.id);
        return true;
      }
      setErrorState(res.message || '', 0, { setGlobal: false });
      return false;
    } catch (err: unknown) {
      setErrorState(extractApiErrorOrFallback(err, t('fileOps.deleteFailed')), getErrorStatus(err), {
        setGlobal: false,
      });
      return false;
    }
  };

  const renameFile = async (id: string, name: string): Promise<boolean> => {
    try {
      const res: ApiResponse = await authFetch(`${API.FILES}/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      }).then((r) => r.json());

      if (res.success) {
        toast.success(t('fileOps.renameSuccess'));
        publishDomainRefresh('files');
        loadFolderData(currentFolder.value?.id);
        return true;
      }
      setErrorState(res.message || '', 0, { setGlobal: false });
      return false;
    } catch (err: unknown) {
      setErrorState(extractApiErrorOrFallback(err, t('fileOps.renameFailed')), getErrorStatus(err), {
        setGlobal: false,
      });
      return false;
    }
  };

  const batchDeleteFiles = async (ids: string[]): Promise<boolean> => {
    let successMessage = '';
    let completedBatches = 0;
    try {
      const ok = await runBatched(ids, BATCH_MAX_ITEMS, async (batch) => {
        const res: ApiResponse = await authFetch(`${API.FILES}/batch/delete`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids: batch }),
        }).then((r) => r.json());
        if (!res.success) {
          setErrorState(res.message || '', 0, { setGlobal: false });
          return false;
        }
        completedBatches += 1;
        successMessage = res.message || successMessage;
        return true;
      });
      if (!ok) {
        if (completedBatches > 0) {
          publishDomainRefresh('files');
          loadFolderData(currentFolder.value?.id, { silent: true });
        }
        return false;
      }
      toast.success(successMessage);
      publishDomainRefresh('files');
      loadFolderData(currentFolder.value?.id);
      return true;
    } catch (err: unknown) {
      if (completedBatches > 0) {
        publishDomainRefresh('files');
        loadFolderData(currentFolder.value?.id, { silent: true });
      }
      setErrorState(extractApiErrorOrFallback(err, t('fileOps.deleteFailed')), getErrorStatus(err), {
        setGlobal: false,
      });
      return false;
    }
  };

  const batchMoveFiles = async (ids: string[], targetFolderId: string): Promise<boolean> => {
    let successMessage = '';
    let completedBatches = 0;
    try {
      const ok = await runBatched(ids, BATCH_MAX_ITEMS, async (batch) => {
        const res: ApiResponse = await authFetch(`${API.FILES}/batch/move`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids: batch, targetFolderId }),
        }).then((r) => r.json());
        if (!res.success) {
          setErrorState(res.message || '', 0, { setGlobal: false });
          return false;
        }
        completedBatches += 1;
        successMessage = res.message || successMessage;
        return true;
      });
      if (!ok) {
        if (completedBatches > 0) {
          publishDomainRefresh('files');
          loadFolderData(currentFolder.value?.id, { silent: true });
        }
        return false;
      }
      toast.success(successMessage);
      publishDomainRefresh('files');
      loadFolderData(currentFolder.value?.id);
      return true;
    } catch (err: unknown) {
      if (completedBatches > 0) {
        publishDomainRefresh('files');
        loadFolderData(currentFolder.value?.id, { silent: true });
      }
      setErrorState(extractApiErrorOrFallback(err, t('fileOps.moveFailed')), getErrorStatus(err), {
        setGlobal: false,
      });
      return false;
    }
  };

  // 回收站操作
  const loadTrashData = async (options: Record<string, unknown> = {}): Promise<void> => {
    const { silent = false } = options;
    const seq = ++trashRequestSeq;
    if (trashAbortController) {
      trashAbortController.abort();
    }
    const controller = new AbortController();
    trashAbortController = controller;

    if (!silent) {
      loading.value = true;
      error.value = null;
      errorCode.value = null;
      selectedFiles.value = [];
    }

    try {
      const res: TrashResponse = await authFetch(API.TRASH, {
        signal: controller.signal,
      }).then((r) => r.json());

      if (seq !== trashRequestSeq || controller.signal.aborted) return;

      if (res.success && Array.isArray(res.data)) {
        files.value = res.data;
        currentFolder.value = { id: 'trash', isTrash: true, name: t('trash.title') };
        breadcrumbs.value = [{ name: t('trash.title'), path: '/admin/trash' }];
      } else {
        setErrorState(res.message || '', 0, { silent });
      }
    } catch (err: unknown) {
      if (isAbortError(err) || seq !== trashRequestSeq) return;
      const status = getErrorStatus(err);
      const msg = getErrorMessage(err);
      setErrorState(msg, status, { silent, toastMessage: t('fileOps.loadFailed') });
    } finally {
      if (trashAbortController === controller) {
        trashAbortController = null;
      }
      if (!silent && seq === trashRequestSeq) {
        loading.value = false;
      }
    }
  };

  const restoreTrashItems = async (ids: string[]): Promise<boolean> => {
    if (actionLoading.value) return false;
    actionLoading.value = true;
    try {
      const fileIds = ids.filter((id) => files.value.find((f) => f.id === id && f.type === 'file'));
      const folderIds = ids.filter((id) =>
        files.value.find((f) => f.id === id && f.type === 'folder')
      );

      const fileChunks = chunkArray(fileIds, BATCH_MAX_ITEMS);
      const folderChunks = chunkArray(folderIds, BATCH_MAX_ITEMS);
      const totalBatches = Math.max(fileChunks.length, folderChunks.length);

      for (let index = 0; index < totalBatches; index += 1) {
        const fileBatch = fileChunks[index] ?? [];
        const folderBatch = folderChunks[index] ?? [];
        if (fileBatch.length === 0 && folderBatch.length === 0) continue;

        const res: ApiResponse = await authFetch(API.TRASH_RESTORE, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fileIds: fileBatch, folderIds: folderBatch }),
        }).then((r) => r.json());
        if (!res.success) {
          toast.error(res.message || '');
          return false;
        }
      }

      toast.success(t('trash.restoreSuccess', { count: ids.length }));
      publishDomainRefresh('files');
      return true;
    } catch (err: unknown) {
      toast.error(extractApiErrorOrFallback(err, t('common.networkError')));
      return false;
    } finally {
      actionLoading.value = false;
    }
  };

  const deleteTrashItems = async (ids: string[]): Promise<boolean> => {
    if (actionLoading.value) return false;
    actionLoading.value = true;
    try {
      const fileIds = ids.filter((id) => files.value.find((f) => f.id === id && f.type === 'file'));
      const folderIds = ids.filter((id) =>
        files.value.find((f) => f.id === id && f.type === 'folder')
      );

      const fileChunks = chunkArray(fileIds, BATCH_MAX_ITEMS);
      const folderChunks = chunkArray(folderIds, BATCH_MAX_ITEMS);
      const totalBatches = Math.max(fileChunks.length, folderChunks.length);

      for (let index = 0; index < totalBatches; index += 1) {
        const fileBatch = fileChunks[index] ?? [];
        const folderBatch = folderChunks[index] ?? [];
        if (fileBatch.length === 0 && folderBatch.length === 0) continue;

        const res: ApiResponse = await authFetch(API.TRASH_DELETE, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fileIds: fileBatch, folderIds: folderBatch }),
        }).then((r) => r.json());
        if (!res.success) {
          toast.error(res.message || '');
          return false;
        }
      }

      toast.success(t('trash.deleteSuccess', { count: ids.length }));
      publishDomainRefresh('files');
      return true;
    } catch (err: unknown) {
      toast.error(extractApiErrorOrFallback(err, t('common.networkError')));
      return false;
    } finally {
      actionLoading.value = false;
    }
  };

  const emptyTrash = async (): Promise<boolean> => {
    if (actionLoading.value) return false;
    actionLoading.value = true;
    let totalDeletedFiles = 0;
    let totalDeletedFolders = 0;
    let rounds = 0;
    let hasMore = false;
    try {
      do {
        const res: EmptyTrashResponse = await authFetch(API.TRASH_EMPTY, {
          method: 'DELETE',
        }).then((r) => r.json());

        if (!res.success) {
          toast.error(res.message || '');
          if (rounds > 0) {
            publishDomainRefresh('files');
          }
          return false;
        }

        rounds += 1;
        const deletedFiles = Math.max(0, Number(res.data?.deletedFiles ?? 0) || 0);
        const deletedFolders = Math.max(0, Number(res.data?.deletedFolders ?? 0) || 0);
        totalDeletedFiles += deletedFiles;
        totalDeletedFolders += deletedFolders;
        hasMore = res.data?.hasMore === true;
      } while (hasMore && rounds < MAX_EMPTY_TRASH_ROUNDS);

      publishDomainRefresh('files');
      if (hasMore) {
        const totalCount = totalDeletedFiles + totalDeletedFolders;
        const partialMessage = t('trash.emptyPartialRemaining', {
          count: totalCount,
          files: totalDeletedFiles,
          folders: totalDeletedFolders,
        });
        if (typeof toast.warning === 'function') {
          toast.warning(partialMessage);
        } else {
          toast.success(partialMessage);
        }
      } else {
        toast.success(t('trash.emptySuccess'));
      }
      return true;
    } catch (err: unknown) {
      if (rounds > 0) {
        publishDomainRefresh('files');
      }
      toast.error(extractApiErrorOrFallback(err, t('common.networkError')));
      return false;
    } finally {
      actionLoading.value = false;
    }
  };

  return {
    loading,
    actionLoading,
    error,
    errorCode,
    currentFolder,
    subfolders,
    files,
    breadcrumbs,
    selectedFiles,
    hasMoreRootFiles,
    loadingMoreRootFiles,
    rootFilesTotal,
    loadMoreRootFiles,

    loadFolderData,
    createFolder,
    updateFolder,
    deleteFolder,
    deleteFile,
    renameFile,
    renameFolder: async (id: string, name: string): Promise<boolean> => updateFolder(id, { name }),
    moveFolder: async (id: string, parentId: string): Promise<boolean> =>
      updateFolder(id, { parentId }),
    batchDeleteFiles,
    batchMoveFiles,
    loadTrashData,
    restoreTrashItems,
    deleteTrashItems,
    emptyTrash,

    isImage,
    getFileExtension,
    formatSize,
    formatDate,
  };
}
