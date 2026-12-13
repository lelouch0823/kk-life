import { describe, expect, it, vi } from 'vitest';
import { SettingsRepository } from '../../repositories/SettingsRepository.js';
import { AIConfigManager } from '../../ai/config-manager.js';
import { AIConfigService } from '../AIConfigService.js';

function createInMemorySettingsDb(initialRows = []) {
  const rows = new Map();
  for (const row of initialRows) {
    rows.set(row.key, {
      key: row.key,
      value: String(row.value),
      category: row.category || 'general',
      description: row.description || null,
      updatedAt: row.updatedAt || 1700000000,
    });
  }

  return {
    rows,
    prepare(sql) {
      let params = [];
      const stmt = {
        bind(...args) {
          params = args;
          return stmt;
        },
        async first() {
          if (sql.includes('WHERE "key" = ? AND category = ?')) {
            const [key, category] = params;
            const found = rows.get(key);
            return found && found.category === category ? { ...found } : null;
          }
          if (sql.includes('WHERE "key" = ?')) {
            const [key] = params;
            const found = rows.get(key);
            return found ? { ...found } : null;
          }
          return null;
        },
        async all() {
          return { results: Array.from(rows.values()) };
        },
        async run() {
          if (sql.includes('INSERT INTO SystemSettings')) {
            const [key, value, category, description] = params;
            rows.set(key, {
              key,
              value: String(value),
              category: category || 'general',
              description: description || null,
              updatedAt: Math.floor(Date.now() / 1000),
            });
          }
          return { success: true, meta: { changes: 1 } };
        },
      };
      return stmt;
    },
  };
}

describe('AIConfigService + real SettingsRepository integration', () => {
  it('loads AI runtime and rate-limit settings from DB without mocking SettingsRepository', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const db = createInMemorySettingsDb([
      { key: 'AI_API_URL', value: 'https://db-provider.example.com/v1', category: 'ai' },
      { key: 'AI_API_KEY', value: 'sk-from-db-123456', category: 'ai' },
      { key: 'AI_MODELS', value: 'db-model-primary, db-model-fallback', category: 'ai' },
      { key: 'AI_DYNAMIC_FALLBACK_ENABLED', value: 'true', category: 'ai' },
      { key: 'AI_STREAM_GATE_ENABLED', value: 'false', category: 'ai' },
      { key: 'AI_STREAM_GATE_STRICT_MODE', value: 'true', category: 'ai' },
      { key: 'AI_MAX_TOOL_ROUNDS', value: '5', category: 'ai' },
      { key: 'AI_RETRY_MAX_RETRIES', value: '2', category: 'ai' },
      { key: 'AI_RETRY_BACKOFF_MULTIPLIER', value: '2.5', category: 'ai' },
      { key: 'AI_RETRY_ENABLE_JITTER', value: 'false', category: 'ai' },
      { key: 'AI_ROLLOUT_QUOTAS_ENABLED', value: 'false', category: 'ai' },
      { key: 'AI_RATE_LIMIT_RPM', value: '25', category: 'ai' },
      { key: 'AI_RATE_LIMIT_TPD', value: '50000', category: 'ai' },
    ]);

    const repo = new SettingsRepository(db);
    const saved = await repo.get('AI_MODELS', 'ai');
    expect(saved?.value).toBe('db-model-primary, db-model-fallback');
    expect(await repo.get('AI_MODELS', 'general')).toBeNull();

    const env = {
      DB: db,
      AI_API_URL: 'https://env-provider.example.com/v1',
      AI_API_KEY: 'sk-from-env',
      AI_MODELS: 'env-model',
    };

    const manager = new AIConfigManager(db, env);
    expect(await manager.get('AI_STREAM_GATE_ENABLED')).toBe(false);
    expect(await manager.get('AI_STREAM_GATE_STRICT_MODE')).toBe(true);
    expect(await manager.get('AI_RETRY_BACKOFF_MULTIPLIER')).toBe(2.5);
    expect(await manager.get('AI_ROLLOUT_QUOTAS_ENABLED')).toBe(false);
    expect(await manager.get('AI_DYNAMIC_FALLBACK_ENABLED')).toBe(true);

    const service = new AIConfigService(db, env);
    const runtimeEnv = await service.resolveRuntimeEnv();

    expect(runtimeEnv.AI_API_URL).toBe('https://db-provider.example.com/v1');
    expect(runtimeEnv.AI_API_KEY).toBe('sk-from-db-123456');
    expect(runtimeEnv.AI_MODELS).toBe('db-model-primary,db-model-fallback');
    expect(runtimeEnv.AI_MODEL).toBe('db-model-primary');
    expect(runtimeEnv.AI_DYNAMIC_FALLBACK_ENABLED).toBe('true');
    expect(runtimeEnv.AI_STREAM_GATE_ENABLED).toBe('false');
    expect(runtimeEnv.AI_STREAM_GATE_STRICT_MODE).toBe('true');
    expect(runtimeEnv.AI_MAX_TOOL_ROUNDS).toBe(5);
    expect(runtimeEnv.AI_RETRY_MAX_RETRIES).toBe(2);
    expect(runtimeEnv.AI_RETRY_BACKOFF_MULTIPLIER).toBe(2.5);
    expect(runtimeEnv.AI_RETRY_ENABLE_JITTER).toBe('false');

    const rateLimitConfig = await service.resolveRateLimitConfig();
    expect(rateLimitConfig).toEqual({
      // AI_ROLLOUT_QUOTAS_ENABLED='false' 与 AI_RATE_LIMIT_ENABLED 联动关闭限流
      enabled: false,
      requestsPerMinute: 25,
      tokensPerDay: 50000,
      imageRequestsPerMinute: 20,
    });

    // 当 AI_ROLLOUT_QUOTAS_ENABLED='true' 时限流开启
    await repo.upsert('AI_ROLLOUT_QUOTAS_ENABLED', { value: 'true', category: 'ai' });
    service.configManager.invalidateCache();
    const enabledRateLimitConfig = await service.resolveRateLimitConfig();
    expect(enabledRateLimitConfig.enabled).toBe(true);

    // 确认无任何 Unknown config key 或 SettingsRepository.get 报错
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('does not cache transient DB failures in AIConfigManager', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let shouldFail = true;
    const flakyDb = {
      prepare() {
        return {
          bind() {
            return this;
          },
          async first() {
            if (shouldFail) throw new Error('D1 transient timeout');
            return { key: 'AI_MAX_TOOL_ROUNDS', value: '7', category: 'ai' };
          },
          async all() {
            if (shouldFail) throw new Error('D1 transient timeout');
            return {
              results: [{ key: 'AI_MAX_TOOL_ROUNDS', value: '7', category: 'ai' }],
            };
          },
        };
      },
    };

    const manager = new AIConfigManager(flakyDb, { AI_MAX_TOOL_ROUNDS: '4' });
    expect(await manager.get('AI_MAX_TOOL_ROUNDS')).toBe(4);

    shouldFail = false;
    expect(await manager.get('AI_MAX_TOOL_ROUNDS')).toBe(7);
    warnSpy.mockRestore();
  });
});
