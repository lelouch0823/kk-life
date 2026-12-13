import { z } from 'zod';

/** 创建相册 Schema */
export const CreateAlbumSchema = z
  .object({
    name: z.string().trim().min(1, '相册名称不能为空').max(100),
    description: z.string().max(500).optional().default(''),
    isPublic: z.boolean().optional().default(false),
    coverFileId: z.string().max(128).optional().nullable(),
  })
  .strict();

/** 更新相册 Schema */
export const UpdateAlbumSchema = z
  .object({
    name: z.string().trim().min(1, '相册名称不能为空').max(100).optional(),
    description: z.string().max(500).optional(),
    isPublic: z.boolean().optional(),
    coverFileId: z.string().max(128).optional().nullable(),
  })
  .strict();

/** 相册添加/移除文件 Schema */
export const AlbumFilesSchema = z
  .object({
    fileIds: z.array(z.string().min(1).max(128)).min(1, '请至少选择一个文件').max(100),
  })
  .strict();
