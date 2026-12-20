import { z } from 'zod';
import { MSG } from '../../../_shared/utils.js';
import {
  POLICY_ROLES,
  isStoreScopedRole,
  isValidStoreScopeId,
} from '../../authz/role-scope.js';

const UserRoleEnum = z.enum(POLICY_ROLES);

function refineLegacyUserStoreScopedRole(data, ctx) {
  if (!data?.role) return;
  if (isStoreScopedRole(data.role) && !isValidStoreScopeId(data.storeId)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['role'],
      message: `门店作用域角色（${data.role}）必须绑定合法门店（storeId），请通过成员管理接口操作`,
    });
  }
}

/**
 * 用户登录 Schema（支持统一 identifier 或兼容旧 username 字段）
 */
export const LoginSchema = z
  .object({
    identifier: z.string().trim().min(1, MSG.USER.NAME_REQUIRED).max(80).optional(),
    username: z.string().trim().min(1, MSG.USER.NAME_REQUIRED).max(80).optional(),
    password: z.string().min(1, MSG.USER.PASSWORD_REQUIRED).max(100),
    turnstileToken: z.string().optional(),
    clientSurface: z.enum(['web', 'miniprogram', 'wechat']).optional(),
  })
  .refine((data) => Boolean((data.identifier || data.username || '').trim()), {
    message: MSG.USER.NAME_REQUIRED,
    path: ['username'],
  });

/**
 * 用户创建 Schema（同源强制 OPA store 作用域角色缺失合法 storeId 一律 400 拒绝）
 */
export const CreateUserSchema = z
  .object({
    username: z
      .string()
      .min(3)
      .max(50)
      .regex(/^[a-zA-Z0-9_]+$/, MSG.USER.INVALID_CHARS),
    password: z.string().min(6).max(100),
    name: z.string().min(1).max(100),
    email: z.string().email().optional(),
    role: UserRoleEnum.default('user'),
    storeId: z.string().trim().max(80).nullable().optional(),
    permissions: z.array(z.string()).optional(),
  })
  .superRefine(refineLegacyUserStoreScopedRole);

/**
 * 用户更新 Schema（同源强制 OPA store 作用域角色缺失合法 storeId 一律 400 拒绝）
 */
export const UpdateUserSchema = z
  .object({
    name: z.string().min(1).max(100).optional(),
    email: z.string().email().optional(),
    password: z.string().min(6).max(100).optional(),
    role: UserRoleEnum.optional(),
    storeId: z.string().trim().max(80).nullable().optional(),
    permissions: z.array(z.string()).optional(),
  })
  .superRefine(refineLegacyUserStoreScopedRole);

/**
 * Token 生成 Schema
 */
export const TokenSchema = z.object({
  username: z.string().min(1),
  password: z.string().min(1),
  expiresIn: z.number().int().min(60).max(604800).default(3600), // 1分钟到7天
  turnstileToken: z.string().optional(),
});
