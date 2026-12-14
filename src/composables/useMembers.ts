/**
 * 统一成员管理 API Composable（/api/manage/members）
 * @module composables/useMembers
 */
import { getCurrentScope, onScopeDispose, ref, type Ref } from 'vue';
import { API } from '@/utils/constants';
import { useAuth, type RoleAssignment, type UserSessionItem } from './useAuth';
import { useToast } from './useToast';
import { useI18n } from './useI18n';
import { useClipboard } from './useClipboard';
import { useAppRefreshBus } from './useAppRefreshBus';
import { isAbortError } from '@/utils/app-error';
import { classifyError, extractErrorMessage } from '@/utils/api-helpers';

export interface MemberItem {
  id: string;
  username: string;
  name: string;
  email?: string | null;
  phone?: string | null;
  primaryStoreId?: string | null;
  store?: string | null;
  role: string;
  roles: string[];
  assignments: RoleAssignment[];
  permissions?: string[];
  isOwner?: boolean;
  capabilities: {
    canAccessAdmin: boolean;
    canAccessSales: boolean;
    hasSalesRole: boolean;
    isOwner?: boolean;
    canViewCost: boolean;
  };
  isActive: boolean;
  mustChangePassword: boolean;
  orderCount: number;
  activeSessionCount: number;
  lastLoginAt?: number | null;
  lastLoginIp?: string | null;
  lastLoginDevice?: string | null;
  createdAt?: number;
  updatedAt?: number;
}

export interface MemberPayload {
  username?: string;
  name?: string;
  phone?: string | null;
  email?: string | null;
  password?: string;
  primaryStoreId?: string | null;
  assignments?: Array<{ role: string; scopeType: 'global' | 'store'; scopeId?: string | null }>;
  permissions?: string[];
  isActive?: boolean;
  mustChangePassword?: boolean;
}

export interface PermissionCatalog {
  permissions: Record<string, string>;
  roles: Record<string, { name: string; permissions: string[] }>;
}

export function useMembers() {
  const { authFetchJson } = useAuth();
  const { addToast } = useToast();
  const { t } = useI18n();
  const { copy } = useClipboard();
  const { publishDomainRefresh } = useAppRefreshBus();

  const members: Ref<MemberItem[]> = ref([]);
  const loading = ref(false);
  const error = ref('');
  const errorCode: Ref<string | null> = ref(null);
  const pagination = ref({
    page: 1,
    limit: 50,
    total: 0,
    totalPages: 1,
  });

  let loadSeq = 0;
  let loadController: AbortController | null = null;
  let catalogController: AbortController | null = null;
  let activeCatalogPromise: Promise<PermissionCatalog | null> | null = null;

  const abortLoad = (): void => {
    loadSeq += 1;
    if (loadController) {
      loadController.abort();
      loadController = null;
    }
    if (catalogController) {
      catalogController.abort();
      catalogController = null;
    }
    activeCatalogPromise = null;
  };

  if (getCurrentScope()) {
    onScopeDispose(() => {
      abortLoad();
    });
  }

  const loadMembers = async (params: {
    page?: number;
    limit?: number;
    search?: string;
    role?: string;
    storeId?: string;
    isActive?: string;
  } = {}): Promise<MemberItem[]> => {
    const seq = ++loadSeq;
    if (loadController) {
      loadController.abort();
    }
    const controller = new AbortController();
    loadController = controller;

    loading.value = true;
    error.value = '';
    errorCode.value = null;
    try {
      const query = new URLSearchParams();
      if (params.page) query.set('page', String(params.page));
      if (params.limit) query.set('limit', String(params.limit));
      if (params.search) query.set('search', params.search.trim());
      if (params.role && params.role !== 'all') query.set('role', params.role);
      if (params.storeId && params.storeId !== 'all') query.set('storeId', params.storeId);
      if (params.isActive !== undefined && params.isActive !== '') {
        query.set('isActive', params.isActive);
      }
      const qs = query.toString();
      const res = await authFetchJson<{
        success: boolean;
        data?: MemberItem[];
        pagination?: { page: number; limit: number; total: number; totalPages: number };
      }>(`${API.MEMBERS}${qs ? `?${qs}` : ''}`, { signal: controller.signal });
      if (seq !== loadSeq) return members.value;
      members.value = Array.isArray(res?.data) ? res.data : [];
      if (res?.pagination) {
        pagination.value = res.pagination;
      }
      return members.value;
    } catch (err: unknown) {
      if (seq !== loadSeq || isAbortError(err)) return members.value;
      errorCode.value = classifyError(err);
      error.value = extractErrorMessage(err, t('common.loadFailed', '加载失败'));
      return [];
    } finally {
      if (loadController === controller) {
        loadController = null;
      }
      if (seq === loadSeq) {
        loading.value = false;
      }
    }
  };

  const createMember = async (payload: MemberPayload): Promise<MemberItem | null> => {
    try {
      const res = await authFetchJson<{ success: boolean; data?: MemberItem }>(API.MEMBERS, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (res?.success && res.data) {
        addToast({ message: t('member.createSuccess', '成员创建成功'), type: 'success' });
        publishDomainRefresh('members');
        return res.data;
      }
      return null;
    } catch (err: unknown) {
      const msg = extractErrorMessage(err, t('common.operationFailed', '操作失败'));
      addToast({ message: msg, type: 'error' });
      return null;
    }
  };

  const updateMember = async (id: string, payload: MemberPayload): Promise<MemberItem | null> => {
    try {
      const res = await authFetchJson<{ success: boolean; data?: MemberItem }>(API.MEMBER_BY_ID(id), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (res?.success && res.data) {
        addToast({ message: t('member.updateSuccess', '成员信息已更新'), type: 'success' });
        publishDomainRefresh('members');
        return res.data;
      }
      return null;
    } catch (err: unknown) {
      const msg = extractErrorMessage(err, t('common.operationFailed', '操作失败'));
      addToast({ message: msg, type: 'error' });
      return null;
    }
  };

  const deleteMember = async (id: string): Promise<boolean> => {
    try {
      const res = await authFetchJson<{ success: boolean }>(API.MEMBER_BY_ID(id), {
        method: 'DELETE',
      });
      if (res?.success) {
        addToast({ message: t('member.deleteSuccess', '成员已删除'), type: 'success' });
        publishDomainRefresh('members');
        return true;
      }
      return false;
    } catch (err: unknown) {
      const msg = extractErrorMessage(err, t('common.operationFailed', '操作失败'));
      addToast({ message: msg, type: 'error' });
      return false;
    }
  };

  const listMemberSessions = async (
    id: string,
    options?: { signal?: AbortSignal }
  ): Promise<UserSessionItem[]> => {
    const res = await authFetchJson<{ success: boolean; data?: UserSessionItem[] }>(
      API.MEMBER_SESSIONS(id),
      options?.signal ? { signal: options.signal } : undefined
    );
    return Array.isArray(res?.data) ? res.data : [];
  };

  const revokeMemberSession = async (id: string, sid: string): Promise<boolean> => {
    try {
      const res = await authFetchJson<{ success: boolean }>(API.MEMBER_SESSION_REVOKE(id, sid), {
        method: 'DELETE',
      });
      if (res?.success) {
        addToast({ message: t('auth.deviceRevoked', '设备已强制下线'), type: 'success' });
        publishDomainRefresh('members');
        return true;
      }
      return false;
    } catch (err: unknown) {
      const msg = extractErrorMessage(err, t('common.operationFailed', '操作失败'));
      addToast({ message: msg, type: 'error' });
      return false;
    }
  };

  const forceLogoutMember = async (id: string): Promise<boolean> => {
    try {
      const res = await authFetchJson<{ success: boolean }>(API.MEMBER_FORCE_LOGOUT(id), {
        method: 'POST',
      });
      if (res?.success) {
        addToast({ message: t('member.forceLogoutSuccess', '已强制下线该成员的全部设备'), type: 'success' });
        publishDomainRefresh('members');
        return true;
      }
      return false;
    } catch (err: unknown) {
      const msg = extractErrorMessage(err, t('common.operationFailed', '操作失败'));
      addToast({ message: msg, type: 'error' });
      return false;
    }
  };

  const transferOwnership = async (id: string, currentPassword: string): Promise<boolean> => {
    try {
      const res = await authFetchJson<{ success: boolean }>(API.MEMBER_TRANSFER_OWNERSHIP(id), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword }),
      });
      if (res?.success) {
        addToast({
          message: t('member.transferOwnershipSuccess', '系统主理人身份已成功移交'),
          type: 'success',
        });
        publishDomainRefresh('members');
        return true;
      }
      return false;
    } catch (err: unknown) {
      const msg = extractErrorMessage(err, t('common.operationFailed', '操作失败'));
      addToast({ message: msg, type: 'error' });
      return false;
    }
  };

  const loadPermissionCatalog = async (
    options?: { signal?: AbortSignal }
  ): Promise<PermissionCatalog | null> => {
    if (activeCatalogPromise && !options?.signal) {
      return activeCatalogPromise;
    }
    if (catalogController) {
      catalogController.abort();
    }
    const controller = new AbortController();
    catalogController = controller;
    const onExternalAbort = () => controller.abort();
    if (options?.signal) {
      if (options.signal.aborted) {
        controller.abort();
      } else {
        options.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    const request = (async (): Promise<PermissionCatalog | null> => {
      try {
        const res = await authFetchJson<{
          success: boolean;
          data?: PermissionCatalog;
          error?: string;
        }>(API.PERMISSIONS, { signal: controller.signal });
        if (res?.success && res.data) {
          return res.data;
        }
        console.warn(
          '[useMembers] Permission catalog response unsuccessful:',
          res?.error || 'unknown error'
        );
        return null;
      } catch (err: unknown) {
        if (!isAbortError(err)) {
          console.warn(
            '[useMembers] Failed to load permission catalog:',
            extractErrorMessage(err, 'Failed to load permission catalog')
          );
        }
        return null;
      } finally {
        options?.signal?.removeEventListener('abort', onExternalAbort);
        if (catalogController === controller) {
          catalogController = null;
        }
        if (activeCatalogPromise === request) {
          activeCatalogPromise = null;
        }
      }
    })();

    if (!options?.signal) {
      activeCatalogPromise = request;
    }
    return request;
  };

  const copyUnifiedLoginUrl = async (): Promise<boolean> => {
    const url = `${window.location.origin}/login`;
    return copy(url, {
      successMessage: t('member.loginUrlCopied', '已复制统一登录入口地址'),
      errorMessage: t('common.copyFailed', '复制失败'),
    });
  };

  return {
    members,
    loading,
    error,
    errorCode,
    pagination,
    loadMembers,
    createMember,
    updateMember,
    deleteMember,
    listMemberSessions,
    revokeMemberSession,
    forceLogoutMember,
    transferOwnership,
    loadPermissionCatalog,
    copyUnifiedLoginUrl,
  };
}
