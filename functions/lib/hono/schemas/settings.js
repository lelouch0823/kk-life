import { z } from 'zod';

const SETTING_KEY_REGEX = /^[A-Za-z0-9_.:-]+$/;

/** 设置键格式 Schema（禁止通过通用 settings 接口污染 feature_flag: 命名空间） */
export const SettingKeySchema = z
  .string()
  .trim()
  .min(1, '设置键不能为空')
  .max(200, '设置键过长')
  .regex(SETTING_KEY_REGEX, '设置键仅允许字母、数字、下划线、点、冒号或短横线')
  .refine((key) => !key.startsWith('feature_flag:'), {
    message: '请使用功能开关接口修改 feature_flag:* 配置',
  });

export const SettingKeyParamSchema = z
  .object({
    key: SettingKeySchema,
  })
  .strict();

/** 批量更新设置 */
export const BatchSettingsSchema = z
  .object({
    settings: z
      .array(
        z.object({
          key: SettingKeySchema,
          value: z.string().max(10000),
          category: z.string().max(100).optional(),
          description: z.string().max(500).nullable().optional(),
        })
      )
      .min(1)
      .max(100),
  })
  .strict();

/** 单个更新设置 */
export const UpdateSettingSchema = z
  .object({
    value: z.string().max(10000).optional(),
    category: z.string().max(100).optional(),
    description: z.string().max(500).nullable().optional(),
  })
  .strict();

/** AI 模型配置 */
export const AiModelSchema = z
  .object({
    apiUrl: z.string().url().max(500),
    apiKey: z.string().min(1).max(500),
  })
  .strict();

/** AI 连通性测试 */
export const AiTestSchema = z
  .object({
    apiUrl: z.string().url().max(500),
    apiKey: z.string().min(1).max(500),
    model: z.string().max(200).optional().default(''),
  })
  .strict();
