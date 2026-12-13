import { ref, type Ref } from 'vue';
import { API } from '@/utils/constants';
import { extractErrorMessage } from '@/utils/api-helpers';
import { registerSessionCleanup } from '@/utils/session-cleanup';
import { useAuth } from './useAuth';

export type PermissionLoadStatus = 'idle' | 'loading' | 'ready' | 'error';

const permissions: Ref<string[]> = ref([]);
const permissionsLoaded: Ref<boolean> = ref(false);
const permissionsLoading: Ref<boolean> = ref(false);
const permissionStatus: Ref<PermissionLoadStatus> = ref('idle');
const permissionError: Ref<string | null> = ref(null);

let inflightLoad: Promise<string[]> | null = null;
let activeLoadSeq = 0;

function normalizePermissions(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item: unknown) => typeof item === 'string' && item.length > 0 && item !== '*');
}

function hasPermissionSync(permission: string): boolean {
  if (!permission) return true;
  return permissions.value.includes('admin:full') || permissions.value.includes(permission);
}

/**
 * 加载当前用户权限清单（四态机 + loadSeq 防乱序覆写）：
 * - 区分 idle / loading / ready / error，防止网络/5xx 瞬态故障与“明确无权限”混淆；
 * - 若登录或 /me 已在 currentUser.permissions 预水合且非强制刷新，直接复用免发冗余请求；
 * - force: true 发起新请求时推进 activeLoadSeq，旧慢请求返回自动丢弃。
 */
async function loadPermissions({ force = false } = {}): Promise<string[]> {
  const auth = useAuth();
  const { isAuthenticated, authFetch } = auth;

  if (!isAuthenticated.value) {
    activeLoadSeq += 1;
    permissions.value = [];
    permissionsLoaded.value = false;
    permissionsLoading.value = false;
    permissionStatus.value = 'idle';
    permissionError.value = null;
    inflightLoad = null;
    return [];
  }

  if (permissionsLoaded.value && !force) {
    return permissions.value;
  }

  // 若 currentUser 已携带有效权限列表且非强制刷新，直接同步水合消除重复请求
  const prehydrated = auth.currentUser?.value?.permissions;
  if (!force && Array.isArray(prehydrated) && prehydrated.length > 0) {
    const normalized = normalizePermissions(prehydrated);
    permissions.value = normalized;
    permissionsLoaded.value = true;
    permissionsLoading.value = false;
    permissionStatus.value = 'ready';
    permissionError.value = null;
    return normalized;
  }

  if (inflightLoad && !force) {
    return inflightLoad;
  }

  const seq = ++activeLoadSeq;
  const run = async (): Promise<string[]> => {
    permissionsLoading.value = true;
    permissionStatus.value = 'loading';
    permissionError.value = null;
    try {
      const response = await authFetch(API.PERMISSIONS_USER);
      const result = await response.json();
      if (seq !== activeLoadSeq) {
        return permissions.value;
      }
      if (!result?.success) {
        permissions.value = [];
        permissionsLoaded.value = false;
        permissionStatus.value = 'error';
        permissionError.value =
          (typeof result?.error === 'string' && result.error) ||
          (typeof result?.message === 'string' && result.message) ||
          'Failed to load permissions';
        return [];
      }
      const nextPermissions = normalizePermissions(result?.data?.permissions);
      permissions.value = nextPermissions;
      permissionsLoaded.value = true;
      permissionStatus.value = 'ready';
      permissionError.value = null;
      return nextPermissions;
    } catch (err: unknown) {
      if (seq !== activeLoadSeq) {
        return permissions.value;
      }
      permissions.value = [];
      permissionsLoaded.value = false;
      permissionStatus.value = 'error';
      permissionError.value = extractErrorMessage(err, 'Failed to load permissions');
      return [];
    } finally {
      if (seq === activeLoadSeq) {
        permissionsLoading.value = false;
      }
    }
  };

  const promise = run();
  inflightLoad = promise;
  try {
    return await promise;
  } finally {
    if (inflightLoad === promise) {
      inflightLoad = null;
    }
  }
}

async function can(permission: string): Promise<boolean> {
  if (!permission) return true;
  await loadPermissions();
  return hasPermissionSync(permission);
}

function clearPermissions(): void {
  activeLoadSeq += 1;
  permissions.value = [];
  permissionsLoaded.value = false;
  permissionsLoading.value = false;
  permissionStatus.value = 'idle';
  permissionError.value = null;
  inflightLoad = null;
}

registerSessionCleanup(clearPermissions);

export function useAccessControl() {
  return {
    permissions,
    permissionsLoaded,
    permissionsLoading,
    permissionStatus,
    permissionError,
    loadPermissions,
    can,
    hasPermission: hasPermissionSync,
    clearPermissions,
  };
}
