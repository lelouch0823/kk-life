import { SettingsRepository } from '../repositories/SettingsRepository.js';
import { aiLogger } from './logger.js';
import {
  AIConfigKeyMap,
  getConfigSchemaEntry,
  getDefaultValue,
  validateConfigValue,
  parseBooleanFlag,
  parseNumberValue,
  parseModelList,
} from './config-schema.js';

const DEFAULT_CACHE_TTL_MS = 30000;

/**
 * 进程/Isolate 级受控单飞快照缓存（按 DB 实例引用隔离，避免无界内存与跨测试污染）
 * @type {WeakMap<object, { data: Record<string, string>|null, expiresAt: number, inflight: Promise<Record<string, string>>|null }>}
 */
const aiCategorySnapshotCache = new WeakMap();

/**
 * 主动失效指定 DB 实例上的 AI 分类配置快照缓存
 * @param {Object} db
 */
export function invalidateAIConfigCache(db) {
  if (db && typeof db === 'object') {
    aiCategorySnapshotCache.delete(db);
  }
}

/**
 * AI配置管理器
 * 支持单次分类拉取（getByCategory('ai')）+ 30s Single-Flight 缓存与分层回退（DB > 环境变量 > 默认值）
 */
export class AIConfigManager {
  constructor(db, env = {}, options = {}) {
    this.db = db;
    this.env = env || {};
    this._hasCustomRepo = Boolean(options.settingsRepo);
    this.settingsRepo = options.settingsRepo || new SettingsRepository(db, { env: this.env });
    this.cache = new Map();
    this.cacheExpiry =
      Number.isFinite(Number(options.cacheExpiry)) && Number(options.cacheExpiry) > 0
        ? Number(options.cacheExpiry)
        : DEFAULT_CACHE_TTL_MS;
  }

  /**
   * 仅当使用标准 SettingsRepository 且提供 DB 对象时共享按 DB 隔离的 Single-Flight 快照缓存
   * @private
   */
  _canUseSharedSnapshotCache() {
    return (
      !this._hasCustomRepo &&
      Boolean(this.db && typeof this.db === 'object') &&
      typeof this.settingsRepo?.getByCategory === 'function'
    );
  }

  /**
   * 单次加载并缓存 category='ai' 的全部配置快照（绝不缓存 D1 瞬态异常）
   * @returns {Promise<{ values: Record<string, string>|null, failed: boolean }>}
   */
  async loadCategorySnapshot() {
    if (typeof this.settingsRepo?.getByCategory !== 'function') {
      return { values: null, failed: false };
    }

    const useShared = this._canUseSharedSnapshotCache();
    const now = Date.now();
    if (useShared) {
      const entry = aiCategorySnapshotCache.get(this.db);
      if (entry && entry.data && entry.expiresAt > now) {
        return { values: entry.data, failed: false };
      }
      if (entry?.inflight) {
        try {
          const data = await entry.inflight;
          return { values: data, failed: false };
        } catch (err) {
          aiLogger.warn('[AIConfigManager]', {
            event: 'category_snapshot_inflight_failed',
            message: err?.message || String(err),
          });
          return { values: null, failed: true };
        }
      }
    }

    const fetchPromise = Promise.resolve().then(() => this.settingsRepo.getByCategory('ai'));
    if (useShared) {
      const existing = aiCategorySnapshotCache.get(this.db) || {
        data: null,
        expiresAt: 0,
        inflight: null,
      };
      existing.inflight = fetchPromise;
      aiCategorySnapshotCache.set(this.db, existing);
    }

    try {
      const rawMap = (await fetchPromise) || {};
      if (useShared) {
        // 仅当在途请求未被 invalidateAIConfigCache 失效替换时才回填缓存，杜绝旧快照覆盖最新配置写入
        const currentEntry = aiCategorySnapshotCache.get(this.db);
        if (currentEntry && currentEntry.inflight === fetchPromise) {
          aiCategorySnapshotCache.set(this.db, {
            data: rawMap,
            expiresAt: Date.now() + this.cacheExpiry,
            inflight: null,
          });
        }
      }
      return { values: rawMap, failed: false };
    } catch (err) {
      if (useShared) {
        const existing = aiCategorySnapshotCache.get(this.db);
        if (existing && existing.inflight === fetchPromise) {
          aiCategorySnapshotCache.delete(this.db);
        }
      }
      aiLogger.warn('[AIConfigManager]', {
        event: 'category_snapshot_failed',
        message: err?.message || String(err),
      });
      return { values: null, failed: true };
    }
  }

  /**
   * 获取单个配置项
   * @param {string} dbKey - 数据库中的配置键名，如 'AI_MAX_TOOL_ROUNDS'
   * @returns {Promise<any>} 配置值
   */
  async get(dbKey) {
    const cached = this.cache.get(dbKey);
    if (cached && Date.now() - cached.ts < this.cacheExpiry) {
      return cached.value;
    }

    const path = AIConfigKeyMap[dbKey];
    if (!path) {
      aiLogger.warn('[AIConfigManager]', {
        event: 'unknown_config_key',
        key: dbKey,
      });
      return undefined;
    }

    const { value: dbValue, failed: dbFailed } = await this._getFromDBWithMeta(dbKey);
    return this._resolveAndCacheKey(dbKey, path, dbValue, dbFailed);
  }

  /**
   * 批量获取配置项（支持 getByCategory 时仅触发 0~1 次 D1 读取）
   * @param {string[]} dbKeys - 配置键名数组
   * @returns {Promise<Object>} 配置对象
   */
  async getMany(dbKeys) {
    const keys = Array.isArray(dbKeys) ? dbKeys : [];
    const result = {};
    const now = Date.now();
    const uncachedKeys = [];

    for (const key of keys) {
      const cached = this.cache.get(key);
      if (cached && now - cached.ts < this.cacheExpiry) {
        result[key] = cached.value;
        continue;
      }
      if (!AIConfigKeyMap[key]) {
        aiLogger.warn('[AIConfigManager]', {
          event: 'unknown_config_key',
          key,
        });
        result[key] = undefined;
        continue;
      }
      uncachedKeys.push(key);
    }

    if (uncachedKeys.length === 0) {
      return result;
    }

    if (typeof this.settingsRepo?.getByCategory === 'function') {
      const { values, failed } = await this.loadCategorySnapshot();
      for (const key of uncachedKeys) {
        const path = AIConfigKeyMap[key];
        const dbValue = values ? values[key] : undefined;
        result[key] = this._resolveAndCacheKey(key, path, dbValue, failed);
      }
      return result;
    }

    await Promise.all(
      uncachedKeys.map(async (key) => {
        const path = AIConfigKeyMap[key];
        const { value: dbValue, failed } = await this._getFromDBWithMeta(key);
        result[key] = this._resolveAndCacheKey(key, path, dbValue, failed);
      })
    );
    return result;
  }

  /**
   * 获取完整配置对象
   * @returns {Promise<Object>} 完整的配置对象
   */
  async getFullConfig() {
    const allKeys = Object.keys(AIConfigKeyMap);
    const keyValues = await this.getMany(allKeys);

    return {
      api: {
        url: keyValues.AI_API_URL || '',
        key: keyValues.AI_API_KEY || '',
        requestTimeoutMs: keyValues.AI_REQUEST_TIMEOUT_MS,
        streamTimeoutMs: keyValues.AI_STREAM_TIMEOUT_MS,
      },
      models: {
        primary: keyValues.AI_MODEL || '',
        fallback: parseModelList(keyValues.AI_MODELS),
        dynamicFallbackEnabled: keyValues.AI_DYNAMIC_FALLBACK_ENABLED,
        healthWindow: keyValues.AI_MODEL_HEALTH_WINDOW,
        switchThreshold: keyValues.AI_MODEL_SWITCH_THRESHOLD,
      },
      rateLimit: {
        enabled: keyValues.AI_RATE_LIMIT_ENABLED,
        requestsPerMinute: keyValues.AI_RATE_LIMIT_RPM,
        tokensPerDay: keyValues.AI_RATE_LIMIT_TPD,
        imageRequestsPerMinute: keyValues.AI_RATE_LIMIT_IMAGE_RPM,
      },
      streaming: {
        gateEnabled: keyValues.AI_STREAM_GATE_ENABLED,
        strictMode: keyValues.AI_STREAM_GATE_STRICT_MODE,
        maxToolRounds: keyValues.AI_MAX_TOOL_ROUNDS,
        maxToolsPerRound: keyValues.AI_MAX_TOOLS_PER_ROUND,
        toolConcurrency: keyValues.AI_TOOL_CONCURRENCY,
        toolTimeoutMs: keyValues.AI_TOOL_TIMEOUT_MS,
        lookahead: keyValues.AI_STREAM_LOOKAHEAD,
        suspectWindow: keyValues.AI_STREAM_SUSPECT_WINDOW,
      },
      security: {
        maxInputLength: keyValues.AI_MAX_INPUT_LENGTH,
        maxImageSize: keyValues.AI_MAX_IMAGE_SIZE,
        maxBodyBytes: keyValues.AI_MAX_BODY_BYTES,
        enablePromptInjectionCheck: keyValues.AI_ENABLE_PROMPT_INJECTION_CHECK,
        enableDataMasking: keyValues.AI_ENABLE_DATA_MASKING,
      },
      retry: {
        maxRetries: keyValues.AI_RETRY_MAX_RETRIES,
        backoffMultiplier: keyValues.AI_RETRY_BACKOFF_MULTIPLIER,
        baseDelayMs: keyValues.AI_RETRY_BASE_DELAY_MS,
        maxDelayMs: keyValues.AI_RETRY_MAX_DELAY_MS,
        enableJitter: keyValues.AI_RETRY_ENABLE_JITTER,
      },
      telemetry: {
        enabled: keyValues.AI_TELEMETRY_ENABLED,
        sampleRate: keyValues.AI_TELEMETRY_SAMPLE_RATE,
        includeTokenUsage: keyValues.AI_TELEMETRY_INCLUDE_TOKEN_USAGE,
      },
      rollout: {
        quotasEnabled: keyValues.AI_ROLLOUT_QUOTAS_ENABLED,
        observabilityV2Enabled: keyValues.AI_ROLLOUT_OBSERVABILITY_V2_ENABLED,
        safetyEnforcementEnabled: keyValues.AI_ROLLOUT_SAFETY_ENFORCEMENT_ENABLED,
      },
    };
  }

  /**
   * 设置配置值
   * @param {string} dbKey - 配置键名
   * @param {any} value - 配置值
   * @param {Object} options - 选项
   * @param {string} options.description - 配置描述
   * @returns {Promise<boolean>} 是否成功
   */
  async set(dbKey, value, options = {}) {
    const path = AIConfigKeyMap[dbKey];
    if (!path) {
      throw new Error(`Unknown config key: ${dbKey}`);
    }

    const validation = validateConfigValue(path, value);
    if (!validation.valid) {
      throw new Error(`Invalid value for ${dbKey}: ${validation.error}`);
    }

    await this.settingsRepo.upsert(dbKey, {
      value: Array.isArray(value) ? value.join(',') : String(value),
      category: 'ai',
      description: options.description || '',
    });

    this.cache.delete(dbKey);
    invalidateAIConfigCache(this.db);

    return true;
  }

  /**
   * 批量设置配置
   * @param {Array<{key: string, value: any, description?: string}>} settings
   * @returns {Promise<boolean>}
   */
  async setMany(settings) {
    const dbSettings = settings.map((s) => {
      const path = AIConfigKeyMap[s.key];
      if (!path) {
        throw new Error(`Unknown config key: ${s.key}`);
      }

      const validation = validateConfigValue(path, s.value);
      if (!validation.valid) {
        throw new Error(`Invalid value for ${s.key}: ${validation.error}`);
      }

      return {
        key: s.key,
        value: Array.isArray(s.value) ? s.value.join(',') : String(s.value),
        category: 'ai',
        description: s.description || '',
      };
    });

    await this.settingsRepo.batchUpsert(dbSettings);

    settings.forEach((s) => this.cache.delete(s.key));
    invalidateAIConfigCache(this.db);

    return true;
  }

  /**
   * 使配置缓存失效
   * @param {string|string[]} [dbKeys] - 要失效的键，不传则全部失效
   */
  invalidateCache(dbKeys) {
    invalidateAIConfigCache(this.db);
    if (!dbKeys) {
      this.cache.clear();
      return;
    }

    const keys = Array.isArray(dbKeys) ? dbKeys : [dbKeys];
    keys.forEach((key) => this.cache.delete(key));
  }

  /**
   * @private
   */
  _resolveAndCacheKey(dbKey, path, dbValue, dbFailed) {
    const envValue = this.env[dbKey];
    const defaultValue = getDefaultValue(path);
    const resolvedRaw = dbValue ?? envValue ?? defaultValue;
    const value = this._coerceValue(path, resolvedRaw);

    if (!dbFailed) {
      this.cache.set(dbKey, { value, ts: Date.now() });
    }
    return value;
  }

  /**
   * 从数据库获取配置值（含瞬态异常标记）
   * @private
   */
  async _getFromDBWithMeta(dbKey) {
    if (typeof this.settingsRepo?.getByCategory === 'function') {
      const { values, failed } = await this.loadCategorySnapshot();
      return {
        value: values ? values[dbKey] : undefined,
        failed,
      };
    }

    try {
      const setting = await this.settingsRepo.get(dbKey, 'ai');
      return { value: setting?.value, failed: false };
    } catch (err) {
      aiLogger.warn('[AIConfigManager]', {
        event: 'single_key_read_failed',
        key: dbKey,
        message: err?.message || String(err),
      });
      return { value: undefined, failed: true };
    }
  }

  /**
   * 根据 Schema 定义强制转换配置值类型
   * @private
   */
  _coerceValue(path, value) {
    const schemaEntry = getConfigSchemaEntry(path);
    const parts = String(path || '').split('.');
    const lastPart = parts[parts.length - 1];

    if (schemaEntry?.type === 'boolean') {
      return parseBooleanFlag(value, Boolean(schemaEntry.default));
    }

    if (schemaEntry?.type === 'number') {
      const fallback = typeof schemaEntry.default === 'number' ? schemaEntry.default : 0;
      const parsed = parseNumberValue(value, fallback);
      if (lastPart === 'sampleRate') {
        return Math.min(1, Math.max(0, parsed));
      }
      return parsed;
    }

    if (schemaEntry?.type === 'array' || lastPart === 'fallback' || lastPart === 'models') {
      return parseModelList(value);
    }

    if (schemaEntry?.type === 'string') {
      return value === undefined || value === null ? '' : String(value);
    }

    return value;
  }
}
