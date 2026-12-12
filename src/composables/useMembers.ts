/**
 * 统一成员管理 API Composable（/api/manage/members）
 * @module composables/useMembers
 */
import { ref, type Ref } from 'vue';
import { API } from '@/utils/constants';
import { useAuth, type RoleAssignment, type UserSessionItem } from './useAuth';
import { useToast } from './useToast';
import { useI18n } from './useI18n';
import { isAppError } from '@/utils/app-error';
import { classifyError } from '@/utils/api-helpers';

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
  capabilities: {
    canAccessAdmin: boolean;
    canAccessSales: boolean;
    hasSalesRole: boolean;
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
  isActive?: boolean;
  mustChangePassword?: boolean;
}

export function useMembers() {
  const { authFetchJson } = useAuth();
  const { addToast } = useToast();
  const { t } = useI18n();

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

  const loadMembers = async (params: {
    page?: number;
    limit?: number;
    search?: string;
    role?: string;
    storeId?: string;
    isActive?: string;
  } = {}): Promise<MemberItem[]> => {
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
      }>(`${API.MEMBERS}${qs ? `?${qs}` : ''}`);
      members.value = Array.isArray(res?.data) ? res.data : [];
      if (res?.pagination) {
        pagination.value = res.pagination;
      }
      return members.value;
    } catch (err: unknown) {
      errorCode.value = classifyError(err);
      error.value =
        (isAppError(err) && (err.data?.error || err.message)) || t('common.loadFailed', '加载失败');
      return [];
    } finally {
      loading.value = false;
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
        return res.data;
      }
      return null;
    } catch (err: unknown) {
      const msg =
        (isAppError(err) && (err.data?.error || err.message)) || t('common.operationFailed', '操作失败');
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
        return res.data;
      }
      return null;
    } catch (err: unknown) {
      const msg =
        (isAppError(err) && (err.data?.error || err.message)) || t('common.operationFailed', '操作失败');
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
        return true;
      }
      return false;
    } catch (err: unknown) {
      const msg =
        (isAppError(err) && (err.data?.error || err.message)) || t('common.operationFailed', '操作失败');
      addToast({ message: msg, type: 'error' });
      return false;
    }
  };

  const listMemberSessions = async (id: string): Promise<UserSessionItem[]> => {
    const res = await authFetchJson<{ success: boolean; data?: UserSessionItem[] }>(
      API.MEMBER_SESSIONS(id)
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
        return true;
      }
      return false;
    } catch (err: unknown) {
      const msg =
        (isAppError(err) && (err.data?.error || err.message)) || t('common.operationFailed', '操作失败');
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
        return true;
      }
      return false;
    } catch (err: unknown) {
      const msg =
        (isAppError(err) && (err.data?.error || err.message)) || t('common.operationFailed', '操作失败');
      addToast({ message: msg, type: 'error' });
      return false;
    }
  };

  const copyUnifiedLoginUrl = async (): Promise<boolean> => {
    const url = `${window.location.origin}/login`;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(url);
        addToast({ message: t('member.loginUrlCopied', '已复制统一登录入口地址'), type: 'success' });
        return true;
      }
    } catch {
      // 回退到传统复制
    }
    try {
      const textArea = document.createElement('textarea');
      textArea.value = url;
      textArea.style.position = 'fixed';
      textArea.style.opacity = '0';
      document.body.appendChild(textArea);
      textArea.focus();
      textArea.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(textArea);
      if (ok) {
        addToast({ message: t('member.loginUrlCopied', '已复制统一登录入口地址'), type: 'success' });
        return true;
      }
    } catch {
      // ignore
    }
    addToast({ message: t('common.copyFailed', '复制失败'), type: 'error' });
    return false;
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
    copyUnifiedLoginUrl,
  };
}
