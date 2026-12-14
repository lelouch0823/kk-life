import { z } from 'zod';

const RoleEnum = z.enum([
  'admin',
  'manager',
  'buyer',
  'store_manager',
  'sales',
  'viewer',
  'auditor',
  'user',
]);

export const RoleAssignmentSchema = z.object({
  role: RoleEnum,
  scopeType: z.enum(['global', 'store']).optional(),
  scope_type: z.enum(['global', 'store']).optional(),
  scopeId: z.string().trim().max(80).nullable().optional(),
  scope_id: z.string().trim().max(80).nullable().optional(),
});

export const CreateMemberSchema = z.object({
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
});

export const UpdateMemberSchema = z.object({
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
});

export const ChangeOwnPasswordSchema = z.object({
  currentPassword: z.string().min(1, '请输入当前密码').max(100),
  newPassword: z.string().min(6, '新密码长度至少为 6 位').max(100),
  clientSurface: z.enum(['web', 'miniprogram', 'wechat']).optional(),
});

export const TransferOwnershipSchema = z.object({
  currentPassword: z.string().min(1, '请输入当前主理人密码以确认移交').max(100),
});
