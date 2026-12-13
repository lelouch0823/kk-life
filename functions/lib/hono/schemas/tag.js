import { z } from 'zod';

/** 创建标签 */
export const CreateTagSchema = z
  .object({
    name: z.string().min(1, '标签名不能为空').max(100),
    color: z.string().max(20).optional(),
  })
  .strict();

/** 分配/移除标签（文件级） */
export const AssignTagSchema = z
  .object({
    file_id: z.string().min(1),
    tag_id: z.string().min(1),
  })
  .strict();

/** 标签搜索建议查询参数（强约束正整数下限，杜绝 SQLite LIMIT 负数全表扫描） */
export const TagSuggestQuerySchema = z.object({
  q: z.string().max(100).optional().default(''),
  limit: z.coerce.number().int().min(1).max(50).default(10),
});
