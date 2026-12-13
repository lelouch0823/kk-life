import { z } from 'zod';

/** 共享空间分享模式枚举（与 D1 spaces.share_mode CHECK 约束严格对齐） */
export const SPACE_SHARE_MODES = Object.freeze(['none', 'all', 'selected']);
export const SpaceShareModeEnum = z.enum(SPACE_SHARE_MODES);

/** 创建共享空间 Schema */
export const CreateSpaceSchema = z
  .object({
    name: z.string().min(1).max(100),
    description: z.string().max(500).optional().default(''),
    isPublic: z.boolean().optional().default(false),
    password: z.string().min(4).max(50).optional().nullable(),
    expiresAt: z.number().optional().nullable(),
    template: z.string().max(50).optional().default('gallery'),
    templateData: z.record(z.string(), z.unknown()).optional().default({}),
    coverFileId: z.string().max(128).optional().nullable(),
    productId: z.string().max(128).optional().nullable(),
    variantId: z.string().max(128).optional().nullable(),
    shareMode: SpaceShareModeEnum.optional().default('none'),
    sharedSalespersonIds: z.array(z.string().min(1).max(128)).max(100).optional().default([]),
  })
  .strict();

/** 更新共享空间 Schema */
export const UpdateSpaceSchema = z
  .object({
    name: z.string().min(1).max(100).optional(),
    description: z.string().max(500).optional(),
    isPublic: z.boolean().optional(),
    password: z.string().min(4).max(50).optional().nullable(),
    expiresAt: z.number().optional().nullable(),
    template: z.string().max(50).optional(),
    templateData: z.record(z.string(), z.unknown()).optional(),
    coverFileId: z.string().max(128).optional().nullable(),
    productId: z.string().max(128).optional().nullable(),
    variantId: z.string().max(128).optional().nullable(),
    shareMode: SpaceShareModeEnum.optional(),
    sharedSalespersonIds: z.array(z.string().min(1).max(128)).max(100).optional(),
  })
  .strict();

/** 空间访问统计查询参数 Schema（防止 ?days=abc 产生 NaN 穿透 SQL） */
export const SpaceStatsQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(365).default(30),
});

/** 空间文件操作 Schema（移除/排序文件） */
export const SpaceFileIdsSchema = z
  .object({
    fileIds: z.array(z.string().min(1)).min(1, '请提供至少一个文件 ID').max(100),
  })
  .strict();

/**
 * 添加文件到空间 Schema（F1）。
 *
 * 支持两种载荷：直接给 fileIds，或给 folderIds（服务端递归展开文件夹
 * 及其子文件夹内的全部文件）。前端不再发送多余的 section 字段——
 * 旧 schema 是 .strict() 且只认 fileIds，无条件附带 section/folderIds
 * 的请求会一律 400（空间"添加文件"功能整体不可用）。
 */
export const SpaceAddFilesSchema = z
  .object({
    fileIds: z.array(z.string().min(1)).max(100).optional(),
    folderIds: z.array(z.string().min(1)).max(20).optional(),
  })
  .strict()
  .refine((data) => (data.fileIds?.length || 0) + (data.folderIds?.length || 0) > 0, {
    message: '请提供至少一个文件或文件夹 ID',
  });
