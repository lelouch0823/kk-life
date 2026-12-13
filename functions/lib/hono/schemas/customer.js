import { z } from 'zod';
import { MSG } from '../../../_shared/utils.js';

/** 单次导入的行数上限（防止无界请求放大为海量数据库往返） */
export const CUSTOMER_IMPORT_MAX_ROWS = 1000;
/** 单客户标签上限（保证单客户主表 + 标签写入永不跨 D1 100 语句边界拆裂） */
export const CUSTOMER_TAGS_MAX = 90;

/** 创建客户 */
export const CreateCustomerSchema = z.object({
  name: z.string().min(1, MSG.COMMON.REQUIRED).max(100),
  phone: z.string().max(30).optional().default(''),
  company: z.string().max(200).optional().default(''),
  email: z.string().email().max(200).optional().or(z.literal('')).default(''),
  address: z.string().max(500).optional().default(''),
  tags: z.array(z.string().max(100)).max(CUSTOMER_TAGS_MAX).optional().default([]),
  remark: z.string().max(2000).optional().default(''),
});

/** 更新客户（不继承 CreateCustomerSchema 的 .default()，防止部分更新覆盖未传字段） */
export const UpdateCustomerSchema = z.object({
  name: z.string().min(1, MSG.COMMON.REQUIRED).max(100).optional(),
  phone: z.string().max(30).optional(),
  company: z.string().max(200).optional(),
  email: z.string().email().max(200).optional().or(z.literal('')),
  address: z.string().max(500).optional(),
  tags: z.array(z.string().max(100)).max(CUSTOMER_TAGS_MAX).optional(),
  remark: z.string().max(2000).optional(),
});

/** 批量添加标签 */
export const BatchTagsSchema = z
  .object({
    ids: z.array(z.string()).min(1).max(500),
    tag: z.string().min(1).max(100),
  })
  .strict();

/** 批量导出客户 */
export const BatchExportSchema = z
  .object({
    ids: z.array(z.string()).min(1).max(10000),
  })
  .strict();

/** 添加单个标签 */
export const AddTagSchema = z
  .object({
    tag: z.string().min(1, '请输入标签名称').max(100),
  })
  .strict();

/** 导入客户确认 */
export const ImportConfirmSchema = z
  .object({
    rows: z
      .array(
        z.object({
          name: z.string().min(1).max(100),
          phone: z.string().max(30).optional().default(''),
          company: z.string().max(200).optional().default(''),
          email: z.string().max(200).optional().default(''),
          address: z.string().max(500).optional().default(''),
          tags: z.array(z.string().max(100)).max(CUSTOMER_TAGS_MAX).optional().default([]),
          remark: z.string().max(2000).optional().default(''),
        })
      )
      .min(1, '请提供至少一条客户数据')
      .max(CUSTOMER_IMPORT_MAX_ROWS, '单次导入最多 1000 条客户数据'),
  })
  .strict();

/** 沟通类型枚举（与 D1 customer_communications.type CHECK 约束 100% 对齐） */
export const COMMUNICATION_TYPES = ['note', 'call', 'email', 'meeting', 'wechat', 'other'];

/** 添加沟通记录 */
export const CreateCommunicationSchema = z.object({
  type: z.enum(COMMUNICATION_TYPES).default('note'),
  content: z.string().min(1, '沟通内容不能为空'),
});
