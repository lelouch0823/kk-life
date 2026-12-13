/**
 * AI配置Schema定义
 * 定义所有AI模块可配置的参数及其校验规则
 */

export const AIConfigSchema = {
  // API配置
  api: {
    url: { type: 'string', default: '' },
    key: { type: 'string', default: '' },
    requestTimeoutMs: { type: 'number', min: 1000, max: 120000, default: 30000 },
    streamTimeoutMs: { type: 'number', min: 1000, max: 300000, default: 60000 },
  },

  // 模型配置
  models: {
    primary: { type: 'string', default: '' },
    fallback: { type: 'array', itemType: 'string', default: [] },
    dynamicFallbackEnabled: { type: 'boolean', default: false },
    healthWindow: { type: 'number', min: 5, max: 200, default: 20 },
    switchThreshold: { type: 'number', min: 1, max: 100, default: 5 },
  },

  // 限流配置
  rateLimit: {
    enabled: { type: 'boolean', default: true },
    requestsPerMinute: { type: 'number', min: 1, max: 1000, default: 60 },
    tokensPerDay: { type: 'number', min: 1000, default: 100000 },
    imageRequestsPerMinute: { type: 'number', min: 1, max: 1000, default: 20 },
  },

  // 流式配置
  streaming: {
    gateEnabled: { type: 'boolean', default: true },
    strictMode: { type: 'boolean', default: false },
    maxToolRounds: { type: 'number', min: 1, max: 10, default: 3 },
    maxToolsPerRound: { type: 'number', min: 1, max: 20, default: 8 },
    toolConcurrency: { type: 'number', min: 1, max: 20, default: 4 },
    toolTimeoutMs: { type: 'number', min: 500, max: 60000, default: 10000 },
    lookahead: { type: 'number', min: 20, max: 200, default: 80 },
    suspectWindow: { type: 'number', min: 100, max: 500, default: 220 },
  },

  // 安全配置
  security: {
    maxInputLength: { type: 'number', min: 100, default: 10000 },
    maxImageSize: { type: 'number', min: 100000, default: 5000000 }, // 5MB
    maxBodyBytes: { type: 'number', min: 1024, max: 16777216, default: 8 * 1024 * 1024 },
    enablePromptInjectionCheck: { type: 'boolean', default: true },
    enableDataMasking: { type: 'boolean', default: true },
  },

  // 重试配置
  retry: {
    maxRetries: { type: 'number', min: 0, max: 5, default: 3 },
    backoffMultiplier: { type: 'number', min: 1, max: 3, default: 2 },
    baseDelayMs: { type: 'number', min: 100, default: 1000 },
    maxDelayMs: { type: 'number', min: 1000, default: 30000 },
    enableJitter: { type: 'boolean', default: true },
  },

  // 遥测配置
  telemetry: {
    enabled: { type: 'boolean', default: true },
    sampleRate: { type: 'number', min: 0, max: 1, default: 1.0 },
    includeTokenUsage: { type: 'boolean', default: true },
  },

  // 灰度开关
  rollout: {
    quotasEnabled: { type: 'boolean', default: true },
    observabilityV2Enabled: { type: 'boolean', default: true },
    safetyEnforcementEnabled: { type: 'boolean', default: true },
  },
};

/**
 * 配置键名映射（DB key -> 配置路径）
 */
export const AIConfigKeyMap = {
  // API凭证与超时
  AI_API_URL: 'api.url',
  AI_API_KEY: 'api.key',
  AI_REQUEST_TIMEOUT_MS: 'api.requestTimeoutMs',
  AI_STREAM_TIMEOUT_MS: 'api.streamTimeoutMs',

  // 模型相关
  AI_MODEL: 'models.primary',
  AI_MODELS: 'models.fallback',
  AI_DYNAMIC_FALLBACK_ENABLED: 'models.dynamicFallbackEnabled',
  AI_MODEL_HEALTH_WINDOW: 'models.healthWindow',
  AI_MODEL_SWITCH_THRESHOLD: 'models.switchThreshold',

  // 限流相关
  AI_RATE_LIMIT_ENABLED: 'rateLimit.enabled',
  AI_RATE_LIMIT_RPM: 'rateLimit.requestsPerMinute',
  AI_RATE_LIMIT_TPD: 'rateLimit.tokensPerDay',
  AI_RATE_LIMIT_IMAGE_RPM: 'rateLimit.imageRequestsPerMinute',

  // 流式与工具执行相关
  AI_STREAM_GATE_ENABLED: 'streaming.gateEnabled',
  AI_STREAM_GATE_STRICT_MODE: 'streaming.strictMode',
  AI_MAX_TOOL_ROUNDS: 'streaming.maxToolRounds',
  AI_MAX_TOOLS_PER_ROUND: 'streaming.maxToolsPerRound',
  AI_TOOL_CONCURRENCY: 'streaming.toolConcurrency',
  AI_TOOL_TIMEOUT_MS: 'streaming.toolTimeoutMs',
  AI_STREAM_LOOKAHEAD: 'streaming.lookahead',
  AI_STREAM_SUSPECT_WINDOW: 'streaming.suspectWindow',

  // 安全相关
  AI_MAX_INPUT_LENGTH: 'security.maxInputLength',
  AI_MAX_IMAGE_SIZE: 'security.maxImageSize',
  AI_MAX_BODY_BYTES: 'security.maxBodyBytes',
  AI_ENABLE_PROMPT_INJECTION_CHECK: 'security.enablePromptInjectionCheck',
  AI_ENABLE_DATA_MASKING: 'security.enableDataMasking',

  // 重试相关
  AI_RETRY_MAX_RETRIES: 'retry.maxRetries',
  AI_RETRY_BACKOFF_MULTIPLIER: 'retry.backoffMultiplier',
  AI_RETRY_BASE_DELAY_MS: 'retry.baseDelayMs',
  AI_RETRY_MAX_DELAY_MS: 'retry.maxDelayMs',
  AI_RETRY_ENABLE_JITTER: 'retry.enableJitter',

  // 遥测相关
  AI_TELEMETRY_ENABLED: 'telemetry.enabled',
  AI_TELEMETRY_SAMPLE_RATE: 'telemetry.sampleRate',
  AI_TELEMETRY_INCLUDE_TOKEN_USAGE: 'telemetry.includeTokenUsage',

  // 灰度开关
  AI_ROLLOUT_QUOTAS_ENABLED: 'rollout.quotasEnabled',
  AI_ROLLOUT_OBSERVABILITY_V2_ENABLED: 'rollout.observabilityV2Enabled',
  AI_ROLLOUT_SAFETY_ENFORCEMENT_ENABLED: 'rollout.safetyEnforcementEnabled',
};

const TRUTHY_BOOLEAN_LITERALS = new Set(['1', 'true', 'yes', 'on', 'enabled']);
const FALSY_BOOLEAN_LITERALS = new Set(['0', 'false', 'no', 'off', 'disabled']);

/**
 * 判断键名是否属于已注册的 AI 配置键
 * @param {string} key
 * @returns {boolean}
 */
export function isAIConfigKey(key) {
  return Object.prototype.hasOwnProperty.call(AIConfigKeyMap, String(key || '').trim());
}

/**
 * 根据配置路径获取 Schema 条目
 * @param {string} path - 点分隔的配置路径，如 'models.healthWindow'
 * @returns {Object|undefined} Schema 定义对象
 */
export function getConfigSchemaEntry(path) {
  const parts = String(path || '').split('.');
  let current = AIConfigSchema;

  for (const part of parts) {
    if (!current || !Object.prototype.hasOwnProperty.call(current, part)) return undefined;
    current = current[part];
  }

  return current;
}

/**
 * 根据配置路径获取默认值
 * @param {string} path - 点分隔的配置路径，如 'models.healthWindow'
 * @returns {any} 默认值
 */
export function getDefaultValue(path) {
  const entry = getConfigSchemaEntry(path);
  return entry?.default;
}

/**
 * 验证配置值
 * @param {string} path - 配置路径
 * @param {any} value - 待验证的值
 * @returns {{valid: boolean, error?: string}} 验证结果
 */
export function validateConfigValue(path, value) {
  const parts = String(path || '').split('.');
  let schema = AIConfigSchema;

  for (const part of parts) {
    if (!schema || !Object.prototype.hasOwnProperty.call(schema, part)) {
      return { valid: false, error: `Unknown config path: ${path}` };
    }
    schema = schema[part];
  }

  const expectedType = schema.type;
  const actualType = Array.isArray(value) ? 'array' : typeof value;

  if (expectedType === 'array') {
    if (!Array.isArray(value)) {
      return { valid: false, error: `Expected array, got ${actualType}` };
    }
    if (schema.itemType === 'string' && value.some((item) => typeof item !== 'string')) {
      return { valid: false, error: 'Expected array of strings' };
    }
  } else if (actualType !== expectedType) {
    return { valid: false, error: `Expected ${expectedType}, got ${actualType}` };
  }

  if (expectedType === 'number') {
    if (!Number.isFinite(value)) {
      return { valid: false, error: 'Expected finite number' };
    }
    if (schema.min !== undefined && value < schema.min) {
      return { valid: false, error: `Value ${value} is less than minimum ${schema.min}` };
    }
    if (schema.max !== undefined && value > schema.max) {
      return { valid: false, error: `Value ${value} is greater than maximum ${schema.max}` };
    }
  }

  return { valid: true };
}

/**
 * 面向 HTTP / DB 字符串写入路径的严格类型强制转换与校验
 * （用于 /api/manage/settings 写入口：字符串 'true'/'5' 合法，'abc'/'-1'/'999999' 拒绝）
 *
 * @param {string} dbKey
 * @param {any} rawValue
 * @returns {{ valid: boolean, value?: any, path?: string, error?: string }}
 */
export function coerceAndValidateConfigValue(dbKey, rawValue) {
  const key = String(dbKey || '').trim();
  const path = AIConfigKeyMap[key];
  if (!path) {
    return { valid: false, error: `Unknown config key: ${key}` };
  }
  const schema = getConfigSchemaEntry(path);
  if (!schema) {
    return { valid: false, path, error: `Unknown config path: ${path}` };
  }

  let coerced = rawValue;
  if (schema.type === 'boolean') {
    if (typeof rawValue === 'boolean') {
      coerced = rawValue;
    } else if (typeof rawValue === 'string') {
      const normalized = rawValue.trim().toLowerCase();
      if (TRUTHY_BOOLEAN_LITERALS.has(normalized)) {
        coerced = true;
      } else if (FALSY_BOOLEAN_LITERALS.has(normalized)) {
        coerced = false;
      } else {
        return { valid: false, path, error: `Invalid boolean value for ${key}` };
      }
    } else {
      return { valid: false, path, error: `Expected boolean for ${key}` };
    }
  } else if (schema.type === 'number') {
    if (typeof rawValue === 'number') {
      coerced = rawValue;
    } else if (typeof rawValue === 'string' && rawValue.trim() !== '') {
      coerced = Number(rawValue.trim());
    } else {
      return { valid: false, path, error: `Expected finite number for ${key}` };
    }
  } else if (schema.type === 'array') {
    if (Array.isArray(rawValue)) {
      coerced = rawValue.map((item) => String(item ?? '').trim()).filter(Boolean);
    } else if (typeof rawValue === 'string' || rawValue === null || rawValue === undefined) {
      coerced = parseModelList(rawValue || '');
    } else {
      return { valid: false, path, error: `Expected array or comma-separated string for ${key}` };
    }
  } else if (schema.type === 'string') {
    if (rawValue === null || rawValue === undefined) {
      coerced = '';
    } else if (typeof rawValue === 'string') {
      coerced = rawValue;
    } else {
      return { valid: false, path, error: `Expected string for ${key}` };
    }
  }

  const check = validateConfigValue(path, coerced);
  if (!check.valid) {
    return { valid: false, path, error: check.error };
  }
  return { valid: true, path, value: coerced };
}

/**
 * 解析布尔配置值
 * @param {any} value - 原始值
 * @param {boolean} fallback - 默认值
 * @returns {boolean}
 */
export function parseBooleanFlag(value, fallback = false) {
  if (typeof value === 'boolean') return value;
  if (value === undefined || value === null) return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (!normalized) return fallback;
  return TRUTHY_BOOLEAN_LITERALS.has(normalized);
}

/**
 * 解析数值配置值
 * @param {any} value - 原始值
 * @param {number} fallback - 默认值
 * @returns {number}
 */
export function parseNumberValue(value, fallback = 0) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : fallback;
  }
  if (value === null || value === undefined || String(value).trim() === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * 解析模型列表
 * @param {string|string[]} value - 逗号分隔的模型列表
 * @returns {string[]}
 */
export function parseModelList(value) {
  if (!value) return [];
  if (Array.isArray(value)) {
    return value.map((m) => String(m ?? '').trim()).filter(Boolean);
  }
  return String(value)
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean);
}
