/**
 * AI 配置解析服务
 * 封装运行时配置解析逻辑，支持分层配置：DB > 环境变量 > 默认值
 * @module services/AIConfigService
 */

import { AIConfigManager } from '../ai/config-manager.js';
import {
  parseBooleanFlag,
  parseModelList,
  parseNumberValue,
} from '../ai/config-schema.js';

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

export class AIConfigService {
  /**
   * @param {Object} db - D1 数据库实例
   * @param {Object} [env={}] - 环境变量
   * @param {Object} [deps={}] - 依赖注入
   * @param {AIConfigManager} [deps.configManager]
   */
  constructor(db, env = {}, deps = {}) {
    this.db = db;
    this.env = env;
    this.configManager = deps.configManager || new AIConfigManager(db, env);
  }

  /**
   * 解析 AI 运行时配置
   * 合并 DB 配置与环境变量，返回完整的运行时配置对象
   * @returns {Promise<Object>} 运行时配置
   */
  async resolveRuntimeEnv() {
    try {
      const [
        apiUrl,
        apiKey,
        primaryModel,
        models,
        dynamicFallback,
        healthWindow,
        switchThreshold,
        streamGateEnabled,
        streamGateStrictMode,
        maxToolRounds,
        maxToolsPerRound,
        maxInputLength,
        maxImageSize,
        enablePromptInjectionCheck,
        enableDataMasking,
        retryMaxRetries,
        retryBackoffMultiplier,
        retryBaseDelayMs,
        retryMaxDelayMs,
        retryEnableJitter,
      ] = await Promise.all([
        this.configManager.get('AI_API_URL'),
        this.configManager.get('AI_API_KEY'),
        this.configManager.get('AI_MODEL'),
        this.configManager.get('AI_MODELS'),
        this.configManager.get('AI_DYNAMIC_FALLBACK_ENABLED'),
        this.configManager.get('AI_MODEL_HEALTH_WINDOW'),
        this.configManager.get('AI_MODEL_SWITCH_THRESHOLD'),
        this.configManager.get('AI_STREAM_GATE_ENABLED'),
        this.configManager.get('AI_STREAM_GATE_STRICT_MODE'),
        this.configManager.get('AI_MAX_TOOL_ROUNDS'),
        this.configManager.get('AI_MAX_TOOLS_PER_ROUND'),
        this.configManager.get('AI_MAX_INPUT_LENGTH'),
        this.configManager.get('AI_MAX_IMAGE_SIZE'),
        this.configManager.get('AI_ENABLE_PROMPT_INJECTION_CHECK'),
        this.configManager.get('AI_ENABLE_DATA_MASKING'),
        this.configManager.get('AI_RETRY_MAX_RETRIES'),
        this.configManager.get('AI_RETRY_BACKOFF_MULTIPLIER'),
        this.configManager.get('AI_RETRY_BASE_DELAY_MS'),
        this.configManager.get('AI_RETRY_MAX_DELAY_MS'),
        this.configManager.get('AI_RETRY_ENABLE_JITTER'),
      ]);

      const normalizedModels = normalizeModels(models, primaryModel, this.env);

      // 从 env 中提取可序列化的配置值，排除 DB 等对象
      const { DB: _db, ...serializableEnv } = this.env;
      return {
        ...serializableEnv,
        AI_API_URL: apiUrl || this.env.AI_API_URL || '',
        AI_API_KEY: apiKey || this.env.AI_API_KEY || '',
        AI_MODELS: normalizedModels.modelsString,
        AI_MODEL: normalizedModels.primaryModel,
        AI_DYNAMIC_FALLBACK_ENABLED: String(
          dynamicFallback !== undefined
            ? dynamicFallback
            : this.env.AI_DYNAMIC_FALLBACK_ENABLED || 'false'
        ),
        AI_MODEL_HEALTH_WINDOW: String(
          healthWindow !== undefined ? healthWindow : this.env.AI_MODEL_HEALTH_WINDOW || '20'
        ),
        AI_MODEL_SWITCH_THRESHOLD: String(
          switchThreshold !== undefined
            ? switchThreshold
            : this.env.AI_MODEL_SWITCH_THRESHOLD || '5'
        ),
        AI_STREAM_GATE_ENABLED: String(
          streamGateEnabled !== undefined
            ? streamGateEnabled
            : this.env.AI_STREAM_GATE_ENABLED || 'true'
        ),
        AI_STREAM_GATE_STRICT_MODE: String(
          streamGateStrictMode !== undefined
            ? streamGateStrictMode
            : this.env.AI_STREAM_GATE_STRICT_MODE || 'false'
        ),
        AI_MAX_TOOL_ROUNDS:
          maxToolRounds !== undefined
            ? parseNumberValue(maxToolRounds, 3)
            : parseNumberValue(this.env.AI_MAX_TOOL_ROUNDS, 3),
        AI_MAX_TOOLS_PER_ROUND:
          maxToolsPerRound !== undefined
            ? parseNumberValue(maxToolsPerRound, 8)
            : parseNumberValue(this.env.AI_MAX_TOOLS_PER_ROUND, 8),
        AI_MAX_INPUT_LENGTH:
          maxInputLength !== undefined
            ? parseNumberValue(maxInputLength, 10000)
            : parseNumberValue(this.env.AI_MAX_INPUT_LENGTH, 10000),
        AI_MAX_IMAGE_SIZE:
          maxImageSize !== undefined
            ? parseNumberValue(maxImageSize, 5000000)
            : parseNumberValue(this.env.AI_MAX_IMAGE_SIZE, 5000000),
        AI_ENABLE_PROMPT_INJECTION_CHECK: String(
          enablePromptInjectionCheck !== undefined
            ? enablePromptInjectionCheck
            : this.env.AI_ENABLE_PROMPT_INJECTION_CHECK || 'true'
        ),
        AI_ENABLE_DATA_MASKING: String(
          enableDataMasking !== undefined
            ? enableDataMasking
            : this.env.AI_ENABLE_DATA_MASKING || 'true'
        ),
        AI_RETRY_MAX_RETRIES:
          retryMaxRetries !== undefined
            ? parseNumberValue(retryMaxRetries, 3)
            : parseNumberValue(this.env.AI_RETRY_MAX_RETRIES ?? this.env.AI_RETRY_ATTEMPTS, 3),
        AI_RETRY_BACKOFF_MULTIPLIER:
          retryBackoffMultiplier !== undefined
            ? parseNumberValue(retryBackoffMultiplier, 2)
            : parseNumberValue(this.env.AI_RETRY_BACKOFF_MULTIPLIER, 2),
        AI_RETRY_BASE_DELAY_MS:
          retryBaseDelayMs !== undefined
            ? parseNumberValue(retryBaseDelayMs, 1000)
            : parseNumberValue(this.env.AI_RETRY_BASE_DELAY_MS, 1000),
        AI_RETRY_MAX_DELAY_MS:
          retryMaxDelayMs !== undefined
            ? parseNumberValue(retryMaxDelayMs, 30000)
            : parseNumberValue(this.env.AI_RETRY_MAX_DELAY_MS, 30000),
        AI_RETRY_ENABLE_JITTER: String(
          retryEnableJitter !== undefined
            ? retryEnableJitter
            : this.env.AI_RETRY_ENABLE_JITTER || 'true'
        ),
      };
    } catch (error) {
      console.warn(
        '[AI] Failed to load runtime AI settings from DB, fallback to env:',
        error?.message
      );
      // 返回原始 env（排除 DB 对象），但确保包含默认配置值
      const { DB: _db, ...serializableEnv } = this.env;
      const normalizedModels = normalizeModels(this.env.AI_MODELS, this.env.AI_MODEL, this.env);
      return {
        ...serializableEnv,
        AI_MODELS: normalizedModels.modelsString,
        AI_MODEL: normalizedModels.primaryModel,
        AI_MAX_TOOL_ROUNDS: parseNumberValue(this.env.AI_MAX_TOOL_ROUNDS, 3),
        AI_MAX_TOOLS_PER_ROUND: parseNumberValue(this.env.AI_MAX_TOOLS_PER_ROUND, 8),
      };
    }
  }

  /**
   * 解析 AI 限流配置（优先 DB > 环境变量 > 默认值）
   * @returns {Promise<{enabled: boolean, requestsPerMinute: number, tokensPerDay: number, imageRequestsPerMinute: number}>}
   */
  async resolveRateLimitConfig() {
    try {
      const [enabled, requestsPerMinute, tokensPerDay, imageRequestsPerMinute] = await Promise.all([
        this.configManager.get('AI_RATE_LIMIT_ENABLED'),
        this.configManager.get('AI_RATE_LIMIT_RPM'),
        this.configManager.get('AI_RATE_LIMIT_TPD'),
        this.configManager.get('AI_RATE_LIMIT_IMAGE_RPM'),
      ]);

      return {
        enabled:
          enabled !== undefined
            ? parseBooleanFlag(enabled, true)
            : parseBooleanFlag(this.env.AI_RATE_LIMIT_ENABLED, true),
        requestsPerMinute:
          requestsPerMinute !== undefined
            ? parseNumberValue(requestsPerMinute, 60)
            : parseNumberValue(this.env.AI_RATE_LIMIT_RPM, 60),
        tokensPerDay:
          tokensPerDay !== undefined
            ? parseNumberValue(tokensPerDay, 100000)
            : parseNumberValue(this.env.AI_RATE_LIMIT_TPD, 100000),
        imageRequestsPerMinute:
          imageRequestsPerMinute !== undefined
            ? parseNumberValue(imageRequestsPerMinute, 20)
            : parseNumberValue(this.env.AI_RATE_LIMIT_IMAGE_RPM, 20),
      };
    } catch (error) {
      console.warn(
        '[AI] Failed to load rate-limit AI settings from DB, fallback to env:',
        error?.message
      );
      return {
        enabled: parseBooleanFlag(this.env.AI_RATE_LIMIT_ENABLED, true),
        requestsPerMinute: parseNumberValue(this.env.AI_RATE_LIMIT_RPM, 60),
        tokensPerDay: parseNumberValue(this.env.AI_RATE_LIMIT_TPD, 100000),
        imageRequestsPerMinute: parseNumberValue(this.env.AI_RATE_LIMIT_IMAGE_RPM, 20),
      };
    }
  }
}

/**
 * 创建 AIConfigService 实例（工厂函数）
 * @param {Object} db - D1 数据库实例
 * @param {Object} [env={}] - 环境变量
 * @returns {AIConfigService}
 */
export function createAIConfigService(db, env = {}, deps = {}) {
  return new AIConfigService(db, env, deps);
}
