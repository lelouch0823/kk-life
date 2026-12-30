import { computed, ref, type Ref } from 'vue';
import { API } from '@/utils/constants';
import { extractErrorMessage } from '@/utils/api-helpers';
import { registerSessionCleanup } from '@/utils/session-cleanup';
import { useAuth } from './useAuth';

export type PermissionLoadStatus = 'idle' | 'loading' | 'ready' | 'error';

/**
 * 管理端 AI 助手基础准入权限集合：与后端 AI_BASE_PERMISSIONS 严格同源。
 * 持有其中任一权限（或 admin:full）即可看到并唤起 AI 助手，具体工具由后端按工具权限裁剪。
 */
export const AI_BASE_PERMISSIONS = Object.freeze([
  'stats:read',
  'products:read',
  'orders:read',
  'stores:read',
  'audit:read',
  'files:read',
]);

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

const canUseAI = computed(() =>
  AI_BASE_PERMISSIONS.some((permission) => hasPermissionSync(permission))
);

/**
 * 加载当前用户权限清单（四态机 + loadSeq 防乱序覆写）：
 * - 区分 idle / loading / ready / error，防止网络/5xx 瞬态故障与“明确无权限”混淆；
 * - 始终以 `/api/v1/permissions/user` 返回的 OPA 展开后有效权限为准（不可用 `currentUser.permissions` 短路，
 *   因为后者仅存放额外直授增量权限，不含角色模板展开权限）；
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
    canUseAI,
    clearPermissions,
  };
}
