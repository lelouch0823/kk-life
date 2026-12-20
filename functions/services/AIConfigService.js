/**
 * AI 配置解析服务
 * 封装运行时配置解析逻辑，支持分层配置：DB > 环境变量 > 默认值。
 * 严格使用显式 AI 键白名单投影，杜绝将 JWT_SECRET / PASSWORD_PEPPER / CRON_SECRET 等宿主机密注入 AI 运行时对象。
 * @module services/AIConfigService
 */

import { AIConfigManager } from '../ai/config-manager.js';
import { aiLogger } from '../ai/logger.js';
import {
  AIConfigKeyMap,
  parseBooleanFlag,
  parseModelList,
  parseNumberValue,
} from '../ai/config-schema.js';
import {
  extractAiApiOrigin,
  resolveOriginBoundAiCredentials,
} from './_shared/ai-origin-credential.js';

const RUNTIME_CONFIG_KEYS = Object.keys(AIConfigKeyMap);

function normalizeModels(models, primaryModel, env = {}) {
  const fromConfig = parseModelList(models);
  if (fromConfig.length > 0) {
    return {
      modelsString: fromConfig.join(','),
      primaryModel: fromConfig[0],
    };
  }

  const fromPrimary = String(primaryModel || '').trim();
  if (fromPrimary) {
    return {
      modelsString: fromPrimary,
      primaryModel: fromPrimary,
    };
  }

  const fromEnv = parseModelList(env.AI_MODELS || env.AI_MODEL || '');
  return {
    modelsString: fromEnv.join(','),
    primaryModel: fromEnv[0] || String(env.AI_MODEL || '').trim(),
  };
}

/**
 * 为 AI 运行时配置附加安全序列化钩子：
 * - 直接读取 runtimeEnv.AI_API_KEY 返回可用凭据
 * - JSON.stringify(runtimeEnv) 自动掩码为 "[REDACTED]"，防误打日志或序列化外泄
 *
 * @param {Record<string, any>} projected
 * @returns {Record<string, any>}
 */
function attachSafeRuntimeSerialization(projected) {
  Object.defineProperty(projected, 'toJSON', {
    enumerable: false,
    configurable: false,
    value() {
      const safeCopy = {};
      for (const key of Object.keys(projected)) {
        safeCopy[key] =
          key === 'AI_API_KEY' && projected[key] ? '[REDACTED]' : projected[key];
      }
      return safeCopy;
    },
  });
  return projected;
}

/**
 * 仅投影已登记的 AI 运行时配置白名单键（零宿主秘密透传 + Origin-Bound Credential 强制约束）
 * @param {Record<string, any>} values
 * @param {Record<string, any>} env
 * @param {{ hasRawSnapshot?: boolean, dbApiUrl?: string, dbApiKey?: string }} [dbAiRaw]
 * @returns {Record<string, any>}
 */
function buildProjectedRuntimeEnv(values = {}, env = {}, dbAiRaw = {}) {
  const normalizedModels = normalizeModels(values.AI_MODELS, values.AI_MODEL, env);
  const sampleRateRaw =
    values.AI_TELEMETRY_SAMPLE_RATE !== undefined
      ? parseNumberValue(values.AI_TELEMETRY_SAMPLE_RATE, 1)
      : parseNumberValue(env.AI_TELEMETRY_SAMPLE_RATE, 1);

  let effectiveApiUrl = String(values.AI_API_URL || env.AI_API_URL || '');
  let effectiveApiKey = String(values.AI_API_KEY || env.AI_API_KEY || '');

  if (dbAiRaw?.hasRawSnapshot) {
    const bound = resolveOriginBoundAiCredentials({
      dbApiUrl: dbAiRaw.dbApiUrl,
      dbApiKey: dbAiRaw.dbApiKey,
      envApiUrl: env.AI_API_URL,
      envApiKey: env.AI_API_KEY,
    });
    effectiveApiUrl = bound.apiUrl;
    effectiveApiKey = bound.apiKey;
  } else if (values.AI_API_URL && env.AI_API_KEY) {
    // 兼容轻量桩 configManager：若解析到的 URL 与宿主 env.AI_API_URL 异源且密钥疑似隐式回退自 env.AI_API_KEY，则阻断回退
    const resolvedOrigin = extractAiApiOrigin(values.AI_API_URL);
    const envOrigin = extractAiApiOrigin(env.AI_API_URL);
    const originDiffers = Boolean(resolvedOrigin && (!envOrigin || resolvedOrigin !== envOrigin));
    if (originDiffers && (!values.AI_API_KEY || String(values.AI_API_KEY) === String(env.AI_API_KEY))) {
      effectiveApiKey = '';
    }
  }

  const projected = {
    AI_API_URL: effectiveApiUrl,
    AI_API_KEY: effectiveApiKey,
    AI_REQUEST_TIMEOUT_MS:
      values.AI_REQUEST_TIMEOUT_MS !== undefined
        ? parseNumberValue(values.AI_REQUEST_TIMEOUT_MS, 30000)
        : parseNumberValue(env.AI_REQUEST_TIMEOUT_MS, 30000),
    AI_STREAM_TIMEOUT_MS:
      values.AI_STREAM_TIMEOUT_MS !== undefined
        ? parseNumberValue(values.AI_STREAM_TIMEOUT_MS, 60000)
        : parseNumberValue(env.AI_STREAM_TIMEOUT_MS, 60000),
    AI_MODELS: normalizedModels.modelsString,
    AI_MODEL: normalizedModels.primaryModel,
    AI_DYNAMIC_FALLBACK_ENABLED: String(
      values.AI_DYNAMIC_FALLBACK_ENABLED !== undefined
        ? values.AI_DYNAMIC_FALLBACK_ENABLED
        : env.AI_DYNAMIC_FALLBACK_ENABLED || 'false'
    ),
    AI_MODEL_HEALTH_WINDOW: String(
      values.AI_MODEL_HEALTH_WINDOW !== undefined
        ? values.AI_MODEL_HEALTH_WINDOW
        : env.AI_MODEL_HEALTH_WINDOW || '20'
    ),
    AI_MODEL_SWITCH_THRESHOLD: String(
      values.AI_MODEL_SWITCH_THRESHOLD !== undefined
        ? values.AI_MODEL_SWITCH_THRESHOLD
        : env.AI_MODEL_SWITCH_THRESHOLD || '5'
    ),
    AI_STREAM_GATE_ENABLED: String(
      values.AI_STREAM_GATE_ENABLED !== undefined
        ? values.AI_STREAM_GATE_ENABLED
        : env.AI_STREAM_GATE_ENABLED || 'true'
    ),
    AI_STREAM_GATE_STRICT_MODE: String(
      values.AI_STREAM_GATE_STRICT_MODE !== undefined
        ? values.AI_STREAM_GATE_STRICT_MODE
        : env.AI_STREAM_GATE_STRICT_MODE || 'false'
    ),
    AI_MAX_TOOL_ROUNDS:
      values.AI_MAX_TOOL_ROUNDS !== undefined
        ? parseNumberValue(values.AI_MAX_TOOL_ROUNDS, 3)
        : parseNumberValue(env.AI_MAX_TOOL_ROUNDS, 3),
    AI_MAX_TOOLS_PER_ROUND:
      values.AI_MAX_TOOLS_PER_ROUND !== undefined
        ? parseNumberValue(values.AI_MAX_TOOLS_PER_ROUND, 8)
        : parseNumberValue(env.AI_MAX_TOOLS_PER_ROUND, 8),
    AI_TOOL_CONCURRENCY:
      values.AI_TOOL_CONCURRENCY !== undefined
        ? parseNumberValue(values.AI_TOOL_CONCURRENCY, 4)
        : parseNumberValue(env.AI_TOOL_CONCURRENCY, 4),
    AI_TOOL_TIMEOUT_MS:
      values.AI_TOOL_TIMEOUT_MS !== undefined
        ? parseNumberValue(values.AI_TOOL_TIMEOUT_MS, 10000)
        : parseNumberValue(env.AI_TOOL_TIMEOUT_MS, 10000),
    AI_STREAM_LOOKAHEAD:
      values.AI_STREAM_LOOKAHEAD !== undefined
        ? parseNumberValue(values.AI_STREAM_LOOKAHEAD, 80)
        : parseNumberValue(env.AI_STREAM_LOOKAHEAD, 80),
    AI_STREAM_SUSPECT_WINDOW:
      values.AI_STREAM_SUSPECT_WINDOW !== undefined
        ? parseNumberValue(values.AI_STREAM_SUSPECT_WINDOW, 220)
        : parseNumberValue(env.AI_STREAM_SUSPECT_WINDOW, 220),
    AI_MAX_INPUT_LENGTH:
      values.AI_MAX_INPUT_LENGTH !== undefined
        ? parseNumberValue(values.AI_MAX_INPUT_LENGTH, 10000)
        : parseNumberValue(env.AI_MAX_INPUT_LENGTH, 10000),
    AI_MAX_IMAGE_SIZE:
      values.AI_MAX_IMAGE_SIZE !== undefined
        ? parseNumberValue(values.AI_MAX_IMAGE_SIZE, 5000000)
        : parseNumberValue(env.AI_MAX_IMAGE_SIZE, 5000000),
    AI_MAX_BODY_BYTES:
      values.AI_MAX_BODY_BYTES !== undefined
        ? parseNumberValue(values.AI_MAX_BODY_BYTES, 8 * 1024 * 1024)
        : parseNumberValue(env.AI_MAX_BODY_BYTES, 8 * 1024 * 1024),
    AI_ENABLE_PROMPT_INJECTION_CHECK: String(
      values.AI_ENABLE_PROMPT_INJECTION_CHECK !== undefined
        ? values.AI_ENABLE_PROMPT_INJECTION_CHECK
        : env.AI_ENABLE_PROMPT_INJECTION_CHECK || 'true'
    ),
    AI_ENABLE_DATA_MASKING: String(
      values.AI_ENABLE_DATA_MASKING !== undefined
        ? values.AI_ENABLE_DATA_MASKING
        : env.AI_ENABLE_DATA_MASKING || 'true'
    ),
    AI_RETRY_MAX_RETRIES:
      values.AI_RETRY_MAX_RETRIES !== undefined
        ? parseNumberValue(values.AI_RETRY_MAX_RETRIES, 3)
        : parseNumberValue(env.AI_RETRY_MAX_RETRIES ?? env.AI_RETRY_ATTEMPTS, 3),
    AI_RETRY_BACKOFF_MULTIPLIER:
      values.AI_RETRY_BACKOFF_MULTIPLIER !== undefined
        ? parseNumberValue(values.AI_RETRY_BACKOFF_MULTIPLIER, 2)
        : parseNumberValue(env.AI_RETRY_BACKOFF_MULTIPLIER, 2),
    AI_RETRY_BASE_DELAY_MS:
      values.AI_RETRY_BASE_DELAY_MS !== undefined
        ? parseNumberValue(values.AI_RETRY_BASE_DELAY_MS, 1000)
        : parseNumberValue(env.AI_RETRY_BASE_DELAY_MS, 1000),
    AI_RETRY_MAX_DELAY_MS:
      values.AI_RETRY_MAX_DELAY_MS !== undefined
        ? parseNumberValue(values.AI_RETRY_MAX_DELAY_MS, 30000)
        : parseNumberValue(env.AI_RETRY_MAX_DELAY_MS, 30000),
    AI_RETRY_ENABLE_JITTER: String(
      values.AI_RETRY_ENABLE_JITTER !== undefined
        ? values.AI_RETRY_ENABLE_JITTER
        : env.AI_RETRY_ENABLE_JITTER || 'true'
    ),
    AI_TELEMETRY_ENABLED: String(
      values.AI_TELEMETRY_ENABLED !== undefined
        ? values.AI_TELEMETRY_ENABLED
        : env.AI_TELEMETRY_ENABLED || 'true'
    ),
    AI_TELEMETRY_SAMPLE_RATE: Math.min(1, Math.max(0, sampleRateRaw)),
    AI_TELEMETRY_INCLUDE_TOKEN_USAGE: String(
      values.AI_TELEMETRY_INCLUDE_TOKEN_USAGE !== undefined
        ? values.AI_TELEMETRY_INCLUDE_TOKEN_USAGE
        : env.AI_TELEMETRY_INCLUDE_TOKEN_USAGE || 'true'
    ),
    AI_ROLLOUT_QUOTAS_ENABLED: String(
      values.AI_ROLLOUT_QUOTAS_ENABLED !== undefined
        ? values.AI_ROLLOUT_QUOTAS_ENABLED
        : env.AI_ROLLOUT_QUOTAS_ENABLED || 'true'
    ),
    AI_ROLLOUT_OBSERVABILITY_V2_ENABLED: String(
      values.AI_ROLLOUT_OBSERVABILITY_V2_ENABLED !== undefined
        ? values.AI_ROLLOUT_OBSERVABILITY_V2_ENABLED
        : env.AI_ROLLOUT_OBSERVABILITY_V2_ENABLED || 'true'
    ),
    AI_ROLLOUT_SAFETY_ENFORCEMENT_ENABLED: String(
      values.AI_ROLLOUT_SAFETY_ENFORCEMENT_ENABLED !== undefined
        ? values.AI_ROLLOUT_SAFETY_ENFORCEMENT_ENABLED
        : env.AI_ROLLOUT_SAFETY_ENFORCEMENT_ENABLED || 'true'
    ),
  };

  return attachSafeRuntimeSerialization(projected);
}

export class AIConfigService {
  /**
   * @param {Object} db - D1 数据库实例
   * @param {Object} [env={}] - 环境变量
   * @param {Object} [deps={}] - 依赖注入
   * @param {AIConfigManager} [deps.configManager]
   */
  constructor(db, env = {}, deps = {}) {
    this.db = db;
    this.env = env || {};
    this.configManager = deps.configManager || new AIConfigManager(db, this.env);
  }

  /**
   * 读取 DB category='ai' 的原始凭据快照（仅用于区分 DB 显式值与宿主 env 回退值，复用 configManager 缓存不新增 D1 读）
   * @private
   */
  async _readRawDbAiCredentialSettings() {
    if (typeof this.configManager?.loadCategorySnapshot === 'function') {
      const snapshot = await this.configManager.loadCategorySnapshot();
      if (!snapshot?.failed && snapshot?.values && typeof snapshot.values === 'object') {
        return {
          hasRawSnapshot: true,
          dbApiUrl: snapshot.values.AI_API_URL || '',
          dbApiKey: snapshot.values.AI_API_KEY || '',
        };
      }
      return { hasRawSnapshot: false };
    }
    if (typeof this.configManager?.settingsRepo?.getByCategory === 'function') {
      const map = (await this.configManager.settingsRepo.getByCategory('ai')) || {};
      return {
        hasRawSnapshot: true,
        dbApiUrl: map.AI_API_URL || '',
        dbApiKey: map.AI_API_KEY || '',
      };
    }
    return { hasRawSnapshot: false };
  }

  /**
   * 解析 AI 运行时配置（显式白名单投影，单次分类拉取 + 缓存复用 + Origin-Bound Credential 强制约束）
   * @returns {Promise<Object>} 运行时配置
   */
  async resolveRuntimeEnv() {
    try {
      const values =
        typeof this.configManager.getMany === 'function'
          ? await this.configManager.getMany(RUNTIME_CONFIG_KEYS)
          : await this._legacyReadKeys(RUNTIME_CONFIG_KEYS);

      const dbAiRaw = await this._readRawDbAiCredentialSettings();
      return buildProjectedRuntimeEnv(values, this.env, dbAiRaw);
    } catch (error) {
      aiLogger.warn('[AIConfigService]', {
        event: 'resolve_runtime_env_fallback',
        message: error?.message || String(error),
      });
      return buildProjectedRuntimeEnv({}, this.env);
    }
  }

  /**
   * 解析 AI 限流配置（优先 DB > 环境变量 > 默认值）
   * @returns {Promise<{enabled: boolean, requestsPerMinute: number, tokensPerDay: number, imageRequestsPerMinute: number}>}
   */
  async resolveRateLimitConfig() {
    const keys = [
      'AI_RATE_LIMIT_ENABLED',
      'AI_ROLLOUT_QUOTAS_ENABLED',
      'AI_RATE_LIMIT_RPM',
      'AI_RATE_LIMIT_TPD',
      'AI_RATE_LIMIT_IMAGE_RPM',
    ];
    try {
      const values =
        typeof this.configManager.getMany === 'function'
          ? await this.configManager.getMany(keys)
          : await this._legacyReadKeys(keys);

      const rateLimitEnabled =
        values.AI_RATE_LIMIT_ENABLED !== undefined
          ? parseBooleanFlag(values.AI_RATE_LIMIT_ENABLED, true)
          : parseBooleanFlag(this.env.AI_RATE_LIMIT_ENABLED, true);
      const quotasRolloutEnabled =
        values.AI_ROLLOUT_QUOTAS_ENABLED !== undefined
          ? parseBooleanFlag(values.AI_ROLLOUT_QUOTAS_ENABLED, true)
          : parseBooleanFlag(this.env.AI_ROLLOUT_QUOTAS_ENABLED, true);

      return {
        enabled: rateLimitEnabled && quotasRolloutEnabled,
        requestsPerMinute:
          values.AI_RATE_LIMIT_RPM !== undefined
            ? parseNumberValue(values.AI_RATE_LIMIT_RPM, 60)
            : parseNumberValue(this.env.AI_RATE_LIMIT_RPM, 60),
        tokensPerDay:
          values.AI_RATE_LIMIT_TPD !== undefined
            ? parseNumberValue(values.AI_RATE_LIMIT_TPD, 100000)
            : parseNumberValue(this.env.AI_RATE_LIMIT_TPD, 100000),
        imageRequestsPerMinute:
          values.AI_RATE_LIMIT_IMAGE_RPM !== undefined
            ? parseNumberValue(values.AI_RATE_LIMIT_IMAGE_RPM, 20)
            : parseNumberValue(this.env.AI_RATE_LIMIT_IMAGE_RPM, 20),
      };
    } catch (error) {
      aiLogger.warn('[AIConfigService]', {
        event: 'resolve_rate_limit_fallback',
        message: error?.message || String(error),
      });
      return {
        enabled:
          parseBooleanFlag(this.env.AI_RATE_LIMIT_ENABLED, true) &&
          parseBooleanFlag(this.env.AI_ROLLOUT_QUOTAS_ENABLED, true),
        requestsPerMinute: parseNumberValue(this.env.AI_RATE_LIMIT_RPM, 60),
        tokensPerDay: parseNumberValue(this.env.AI_RATE_LIMIT_TPD, 100000),
        imageRequestsPerMinute: parseNumberValue(this.env.AI_RATE_LIMIT_IMAGE_RPM, 20),
      };
    }
  }

  /**
   * 兼容仅实现 get() 的轻量测试桩 configManager
   * @private
   */
  async _legacyReadKeys(keys) {
    const result = {};
    await Promise.all(
      keys.map(async (key) => {
        result[key] = await this.configManager.get(key);
      })
    );
    return result;
  }
}

/**
 * 创建 AIConfigService 实例（工厂函数）
 * @param {Object} db - D1 数据库实例
 * @param {Object} [env={}] - 环境变量
 * @param {Object} [deps={}] - 依赖注入
 * @returns {AIConfigService}
 */
export function createAIConfigService(db, env = {}, deps = {}) {
  return new AIConfigService(db, env, deps);
}
