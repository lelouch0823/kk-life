/**
 * 系统设置仓库 (Settings Repository)
 * ===================================
 *
 * 注意：SystemSettings 表的 key 是保留字，查询时需用双引号包裹。
 * 特性：
 * - 单批原子写入（executeAtomicBatch，严禁 >100 项静默拆块撕裂配置）；
 * - 完整保留与按需更新 category / description；
 * - 提供 getByCategory / listByCategory 高效按类查询（供 AI 配置管理与功能开关复用）；
 * - 敏感键在配置加密密钥或远端受保护环境下强制使用 AES-256-GCM 信封加密落库、读取自动解密。
 */
import { executeAtomicBatch } from '../lib/db/batch.js';
import { isSensitiveKey } from '../api/utils/sanitize.js';
import { isRemoteProtectedEnv } from '../api/utils/secret-guard.js';
import {
  sealSecretEnvelope,
  unsealSecretEnvelope,
  isSealedEnvelopeV2,
  isSealedEnvelopeV2Candidate,
} from '../lib/crypto/secret-envelope.js';
import {
  AI_API_URL_KEY,
  AI_API_KEY_KEY,
  MASKED_AI_SECRET_PLACEHOLDER,
  hasAiApiOriginChanged,
} from '../services/_shared/ai-origin-credential.js';

export const SETTINGS_ENCRYPTION_KEY_ENV_NAMES = [
  'SETTINGS_ENCRYPTION_KEY',
  'ACTION_SLOT_ENCRYPTION_KEY',
];
export const SETTINGS_ENVELOPE_PURPOSE = 'system_setting';

function hasSettingsEncryptionKey(env) {
  if (!env || typeof env !== 'object') return false;
  return SETTINGS_ENCRYPTION_KEY_ENV_NAMES.some(
    (name) => typeof env[name] === 'string' && env[name].trim().length > 0
  );
}

export class SettingsRepository {
  db;
  env;

  constructor(db, options = {}) {
    this.db = db;
    this.env = options?.env || null;
  }

  /**
   * 写前加密：敏感键在具备密钥或远端环境下经 AES-256-GCM 信封封装（绑定 settingKey AAD）。
   * 远端受保护环境缺失密钥时 fail-closed 抛出 ENCRYPTION_SECRET_MISSING。
   * @private
   */
  async _encodeValueForStorage(key, rawValue) {
    const normalized = rawValue === undefined || rawValue === null ? '' : String(rawValue);
    if (!normalized || !isSensitiveKey(key) || isSealedEnvelopeV2(normalized)) {
      return normalized;
    }
    if (hasSettingsEncryptionKey(this.env) || isRemoteProtectedEnv(this.env)) {
      const sealed = await sealSecretEnvelope({
        plaintext: normalized,
        env: this.env,
        purpose: SETTINGS_ENVELOPE_PURPOSE,
        aad: { settingKey: String(key) },
        keyEnvNames: SETTINGS_ENCRYPTION_KEY_ENV_NAMES,
      });
      return JSON.stringify(sealed);
    }
    return normalized;
  }

  /**
   * 读后解密：合法 V2 信封自动解密；被篡改/损坏的 V2 候选信封 fail-closed 拒绝（绝不透传原始 JSON）；
   * 仅历史非信封明文行平滑兼容。
   * @private
   */
  async _decodeValueFromStorage(key, rawValue) {
    if (
      typeof rawValue !== 'string' ||
      (!isSealedEnvelopeV2(rawValue) && !isSealedEnvelopeV2Candidate(rawValue))
    ) {
      return rawValue;
    }
    return unsealSecretEnvelope({
      envelope: rawValue,
      env: this.env,
      purpose: SETTINGS_ENVELOPE_PURPOSE,
      aad: { settingKey: String(key) },
      keyEnvNames: SETTINGS_ENCRYPTION_KEY_ENV_NAMES,
    });
  }

  /**
   * @private
   */
  async _hydrateRow(row) {
    if (!row) return null;
    const value = await this._decodeValueFromStorage(row.key, row.value);
    return {
      key: row.key,
      value,
      category: row.category || 'general',
      description: row.description ?? null,
      updatedAt: row.updatedAt ?? row.updated_at ?? null,
    };
  }

  /**
   * 获取单个设置项
   * @param {string} key 设置键
   * @param {string} [category] 可选分类过滤
   * @returns {Promise<Object|null>} 匹配的系统设置行，无数据时返回 null
   */
  async get(key, category) {
    if (!key) return null;
    let row;
    if (category !== undefined && category !== null && category !== '') {
      row = await this.db
        .prepare(
          'SELECT "key", "value", category, description, updatedAt FROM SystemSettings WHERE "key" = ? AND category = ? LIMIT 1'
        )
        .bind(key, category)
        .first();
    } else {
      row = await this.db
        .prepare(
          'SELECT "key", "value", category, description, updatedAt FROM SystemSettings WHERE "key" = ? LIMIT 1'
        )
        .bind(key)
        .first();
    }
    if (!row) return null;
    const value = await this._decodeValueFromStorage(row.key, row.value);
    return { ...row, value };
  }

  /**
   * 按分类返回完整实体列表（含 description / updatedAt）
   * @param {string} category 分类名
   * @returns {Promise<Array<{ key: string, value: string, category: string, description: string|null, updatedAt: number|null }>>}
   */
  async listByCategory(category) {
    if (!category) return [];
    const { results } = await this.db
      .prepare(
        'SELECT "key", "value", category, description, updatedAt FROM SystemSettings WHERE category = ? ORDER BY "key" ASC'
      )
      .bind(category)
      .all();
    if (!Array.isArray(results) || results.length === 0) {
      return [];
    }
    return Promise.all(results.map((row) => this._hydrateRow(row)));
  }

  /**
   * 按分类返回键值映射（高效单次 D1 读取，供 AI 配置管理等直接消费）
   * @param {string} category 分类名
   * @returns {Promise<Record<string, string>>}
   */
  async getByCategory(category) {
    const rows = await this.listByCategory(category);
    const map = {};
    for (const row of rows) {
      map[row.key] = row.value;
    }
    return map;
  }

  /**
   * 获取所有设置，按 category 分组返回
   * @returns {Promise<Record<string, Record<string, string>>|null>} 分组后的设置，无数据时返回 null
   */
  async getAllGrouped() {
    const { results } = await this.db
      .prepare(
        'SELECT "key", "value", category, description, updatedAt FROM SystemSettings ORDER BY category, "key"'
      )
      .all();
    if (!results || results.length === 0) return null;
    const hydrated = await Promise.all(results.map((row) => this._hydrateRow(row)));
    const grouped = {};
    for (const row of hydrated) {
      if (!grouped[row.category]) grouped[row.category] = {};
      grouped[row.category][row.key] = row.value;
    }
    return grouped;
  }

  /**
   * 构造保留既有 category/description 的单条 UPSERT 语句
   * @private
   */
  async _buildUpsertStatement(key, data = {}) {
    const encodedValue = await this._encodeValueForStorage(key, data.value);
    const hasCategory =
      data.category !== undefined && data.category !== null && String(data.category).trim() !== '';
    const insertCategory = hasCategory ? String(data.category).trim() : 'general';
    const hasDescription = data.description !== undefined;
    const descriptionValue = hasDescription ? (data.description ?? null) : null;

    return this.db
      .prepare(
        `INSERT INTO SystemSettings ("key", "value", "category", "description", "updatedAt")
         VALUES (?, ?, ?, ?, strftime('%s', 'now'))
         ON CONFLICT("key") DO UPDATE SET
           "value" = excluded."value",
           "category" = CASE WHEN ? = 1 THEN excluded."category" ELSE "category" END,
           "description" = CASE WHEN ? = 1 THEN excluded."description" ELSE "description" END,
           "updatedAt" = strftime('%s', 'now')`
      )
      .bind(
        key,
        encodedValue,
        insertCategory,
        descriptionValue,
        hasCategory ? 1 : 0,
        hasDescription ? 1 : 0
      );
  }

  /**
   * 查询当前持久化在 DB 中的 AI_API_URL（供同事务源站变更判定使用）
   * @private
   */
  async _getExistingAiApiUrlRaw() {
    try {
      const row = await this.db
        .prepare('SELECT "value" FROM SystemSettings WHERE "key" = ? LIMIT 1')
        .bind(AI_API_URL_KEY)
        .first();
      return row?.value ? String(row.value) : '';
    } catch {
      return '';
    }
  }

  /**
   * 批量原子 upsert 设置（严格单批 executeAtomicBatch <= 100，严禁跨块撕裂成对配置）
   * 不变量：若本批修改了 AI_API_URL 且发生 origin 变更，除非同批同时提供新的明文 AI_API_KEY，
   * 否则在同一事务内自动将旧 DB AI_API_KEY 清空为空串。
   * @param {Array<{ key: string, value: string, category?: string, description?: string|null }>} settings 设置列表
   * @returns {Promise<number>} 写入条数
   */
  async batchUpsert(settings) {
    if (!Array.isArray(settings) || settings.length === 0) {
      return 0;
    }

    let nextAiApiUrlItem = null;
    let hasExplicitClearAiApiKeyInBatch = false;
    let hasPlaintextAiApiKeyInBatch = false;
    for (const item of settings) {
      if (item?.key === AI_API_URL_KEY) {
        nextAiApiUrlItem = item;
      } else if (item?.key === AI_API_KEY_KEY) {
        const trimmed = String(item?.value ?? '').trim();
        hasExplicitClearAiApiKeyInBatch = trimmed === '';
        hasPlaintextAiApiKeyInBatch = Boolean(
          trimmed && trimmed !== MASKED_AI_SECRET_PLACEHOLDER
        );
      }
    }

    const statements = await Promise.all(
      settings.map((item) => this._buildUpsertStatement(item.key, item))
    );

    if (nextAiApiUrlItem && !hasPlaintextAiApiKeyInBatch) {
      const previousDbApiUrl = await this._getExistingAiApiUrlRaw();
      const originChanged = hasAiApiOriginChanged({
        previousDbApiUrl,
        envApiUrl: this.env?.AI_API_URL,
        nextApiUrl: nextAiApiUrlItem.value,
      });
      if (originChanged && !hasExplicitClearAiApiKeyInBatch) {
        statements.push(
          await this._buildUpsertStatement(AI_API_KEY_KEY, {
            value: '',
            category: 'ai',
          })
        );
      }
    }

    await executeAtomicBatch(this.db, statements);
    return settings.length;
  }

  /**
   * 单个 upsert 设置（完整支持并保留 category / description）
   * 不变量：修改 AI_API_URL 导致 origin 变更时，同事务自动清空旧 DB AI_API_KEY。
   * @param {string} key 设置键
   * @param {{ value?: string, category?: string, description?: string|null }} data 设置数据
   */
  async upsert(key, data = {}) {
    const stmt = await this._buildUpsertStatement(key, data);

    if (key === AI_API_URL_KEY) {
      const previousDbApiUrl = await this._getExistingAiApiUrlRaw();
      const originChanged = hasAiApiOriginChanged({
        previousDbApiUrl,
        envApiUrl: this.env?.AI_API_URL,
        nextApiUrl: data.value,
      });
      if (originChanged) {
        const clearKeyStmt = await this._buildUpsertStatement(AI_API_KEY_KEY, {
          value: '',
          category: 'ai',
        });
        if (typeof this.db.batch === 'function') {
          await executeAtomicBatch(this.db, [stmt, clearKeyStmt]);
        } else {
          await stmt.run();
          await clearKeyStmt.run();
        }
        return;
      }
    }

    await stmt.run();
  }
}
