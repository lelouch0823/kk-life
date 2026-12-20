import { z } from 'zod';
import {
  POLICY_ROLES,
  isStoreScopedRole,
  isValidStoreScopeId,
  validateAndNormalizeRoleAssignment,
} from '../../authz/role-scope.js';

const RoleEnum = z.enum(POLICY_ROLES);

export const RoleAssignmentSchema = z.object({
  role: RoleEnum,
  scopeType: z.enum(['global', 'store']).optional(),
  scope_type: z.enum(['global', 'store']).optional(),
  scopeId: z.string().trim().max(80).nullable().optional(),
  scope_id: z.string().trim().max(80).nullable().optional(),
});

function refineMemberRoleScopes(data, ctx, { allowMissingStoreFallback = false } = {}) {
  const fallbackStoreId = data?.primaryStoreId ?? null;

  if (Array.isArray(data?.assignments)) {
    for (let i = 0; i < data.assignments.length; i += 1) {
      const item = data.assignments[i];
      if (!item || typeof item !== 'object') continue;
      if (allowMissingStoreFallback && isStoreScopedRole(item.role)) {
        // 更新接口在未显式传 primaryStoreId 时，若客户端显式写了 scopeType='global' 或 scopeId='*' 仍立拒 400；
        // 若两者均未提供，也必须显式提供 scopeId 或 primaryStoreId（同源 Fail-Closed，防止落库 global/*）
        const check = validateAndNormalizeRoleAssignment(item, { fallbackStoreId });
        if (!check.ok) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['assignments', i],
            message: check.error,
          });
        }
        continue;
      }
      const check = validateAndNormalizeRoleAssignment(item, { fallbackStoreId });
      if (!check.ok) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['assignments', i],
          message: check.error,
        });
      }
    }
  } else if (Array.isArray(data?.roles)) {
    for (let i = 0; i < data.roles.length; i += 1) {
      const role = data.roles[i];
      if (isStoreScopedRole(role) && !isValidStoreScopeId(fallbackStoreId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['primaryStoreId'],
          message: `门店作用域角色（${role}）必须绑定具体门店（primaryStoreId）`,
        });
      }
    }
  }
}

export const CreateMemberSchema = z
  .object({
    username: z.string().trim().min(2, '登录账号至少 2 位').max(64).optional(),
    name: z.string().trim().min(1, '姓名不能为空').max(80),
    phone: z.string().trim().max(32).nullable().optional(),
    email: z.string().trim().email('邮箱格式不正确').or(z.literal('')).nullable().optional(),
    password: z.string().min(6, '密码长度至少为 6 位').max(100),
    primaryStoreId: z.string().trim().max(80).nullable().optional(),
    store: z.string().trim().max(80).nullable().optional(),
    roles: z.array(RoleEnum).min(1).optional(),
    assignments: z.array(RoleAssignmentSchema).min(1).optional(),
    permissions: z.array(z.string().trim().min(1)).optional(),
    isActive: z.boolean().optional(),
    mustChangePassword: z.boolean().optional(),
  })
  .superRefine((data, ctx) => refineMemberRoleScopes(data, ctx));

export const UpdateMemberSchema = z
  .object({
    username: z.string().trim().min(2, '登录账号至少 2 位').max(64).optional(),
    name: z.string().trim().min(1, '姓名不能为空').max(80).optional(),
    phone: z.string().trim().max(32).nullable().optional(),
    email: z.string().trim().email('邮箱格式不正确').or(z.literal('')).nullable().optional(),
    password: z.string().min(6, '密码长度至少为 6 位').max(100).or(z.literal('')).optional(),
    primaryStoreId: z.string().trim().max(80).nullable().optional(),
    store: z.string().trim().max(80).nullable().optional(),
    roles: z.array(RoleEnum).min(1).optional(),
    assignments: z.array(RoleAssignmentSchema).min(1).optional(),
    permissions: z.array(z.string().trim().min(1)).optional(),
    isActive: z.boolean().optional(),
    mustChangePassword: z.boolean().optional(),
  })
  .superRefine((data, ctx) => refineMemberRoleScopes(data, ctx, { allowMissingStoreFallback: true }));

export const ChangeOwnPasswordSchema = z.object({
  currentPassword: z.string().min(1, '请输入当前密码').max(100),
  newPassword: z.string().min(6, '新密码长度至少为 6 位').max(100),
  clientSurface: z.enum(['web', 'miniprogram', 'wechat']).optional(),
});

export const TransferOwnershipSchema = z.object({
  currentPassword: z.string().min(1, '请输入当前主理人密码以确认移交').max(100),
});
