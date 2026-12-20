import { generatePrefixedId } from '../_shared/utils.js';
import { parseJsonObject } from '../api/utils/json.js';
import { hasChanges } from '../api/utils/result.js';
import { isSensitiveKey } from '../api/utils/sanitize.js';
import { buildSetClause, inClause } from '../api/utils/sql.js';
import { assertProductionSecret, isRemoteProtectedEnv } from '../api/utils/secret-guard.js';
import { chunkArray } from '../lib/db/batch.js';

export const ERP_SEALED_PREFIX = 'enc:aes-gcm-v1:';
const ERP_KEY_DERIVATION_CONTEXT = 'kk-life:erp-sync:aes-gcm-v1:';
const DEV_FALLBACK_ERP_SECRET = 'kk-life-dev-only-erp-encryption-key';
const MAX_SYNC_LOGS_LIMIT = 200;
const DEFAULT_MAPPINGS_LIMIT = 500;
const MAX_MAPPINGS_LIMIT = 1000;
const MAPPING_QUERY_CHUNK_SIZE = 90;

/** 允许动态更新 erp_connections 的列名白名单 */
const ALLOWED_CONNECTION_UPDATE_COLUMNS = new Set([
  'name',
  'adapter_type',
  'base_url',
  'auth_type',
  'credentials',
  'config',
  'sync_direction',
  'enabled',
]);

/** 允许动态更新 erp_sync_logs 的列名白名单 */
const ALLOWED_SYNC_LOG_UPDATE_COLUMNS = new Set([
  'status',
  'entity_id',
  'response_payload',
  'error_message',
  'completed_at',
]);

function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function isSealedErpSecretValue(value) {
  return typeof value === 'string' && value.startsWith(ERP_SEALED_PREFIX);
}

async function deriveErpAesKey(secret) {
  const normalized = String(secret || '').trim();
  if (!normalized) {
    const err = new Error('Missing encryption secret for ERP credentials');
    err.code = 'ERP_ENCRYPTION_SECRET_MISSING';
    throw err;
  }
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`${ERP_KEY_DERIVATION_CONTEXT}${normalized}`)
  );
  return crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt',
  ]);
}

async function sealErpSecretString(plaintext, secret) {
  if (isSealedErpSecretValue(plaintext)) return plaintext;
  const key = await deriveErpAesKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(String(plaintext));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoded);
  return `${ERP_SEALED_PREFIX}${bytesToBase64(iv)}:${bytesToBase64(new Uint8Array(ciphertext))}`;
}

async function unsealErpSecretString(sealedValue, secret) {
  if (!isSealedErpSecretValue(sealedValue)) return sealedValue;
  const body = sealedValue.slice(ERP_SEALED_PREFIX.length);
  const separator = body.indexOf(':');
  if (separator <= 0) {
    const err = new Error('Malformed sealed ERP secret payload');
    err.code = 'ERP_SEALED_SECRET_INVALID';
    throw err;
  }
  const iv = base64ToBytes(body.slice(0, separator));
  const ciphertext = base64ToBytes(body.slice(separator + 1));
  const key = await deriveErpAesKey(secret);
  const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
  return new TextDecoder().decode(decrypted);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isWebhookSecretKey(key) {
  return key === 'webhook_secret' || key === 'webhookSecret';
}

function isConfigSensitiveKey(key) {
  return isWebhookSecretKey(key) || isSensitiveKey(key);
}

function isPlaceholderOrEmptySecret(val) {
  return (
    val === undefined ||
    (typeof val === 'string' && (val.trim() === '' || val.trim() === '***'))
  );
}

/**
 * ERP 同步数据访问层（INV-05）
 * @module repositories/ErpSyncRepository
 */
export class ErpSyncRepository {
  constructor(db, deps = {}) {
    this.db = db;
    this.env = deps.env || {};
    this.encryptionSecret = deps.encryptionSecret ?? deps.secret ?? null;
    this.requireEncryptionSecret = Boolean(deps.requireEncryptionSecret);
    this.now = deps.now || (() => Date.now());
    this.idFactory = deps.idFactory || (() => generatePrefixedId('erp_'));
    this.logIdFactory = deps.logIdFactory || (() => generatePrefixedId('erpl_'));
    this.mappingIdFactory = deps.mappingIdFactory || (() => generatePrefixedId('erpm_'));
  }

  _resolveEncryptionSecret() {
    const explicit = String(
      this.encryptionSecret ||
        this.env?.ERP_ENCRYPTION_SECRET ||
        this.env?.PASSWORD_PEPPER ||
        this.env?.JWT_SECRET ||
        ''
    ).trim();

    if (isRemoteProtectedEnv(this.env)) {
      assertProductionSecret(
        this.env,
        'ERP_ENCRYPTION_SECRET / PASSWORD_PEPPER / JWT_SECRET',
        explicit
      );
      return explicit;
    }

    if (this.requireEncryptionSecret && !explicit) {
      const err = new Error('Missing encryption secret for ERP credentials');
      err.code = 'ERP_ENCRYPTION_SECRET_MISSING';
      throw err;
    }

    return explicit || DEV_FALLBACK_ERP_SECRET;
  }

  async _encryptCredentialsPayload(credentials = {}) {
    const normalized = isPlainObject(credentials) ? credentials : {};
    const secret = this._resolveEncryptionSecret();
    return sealErpSecretString(JSON.stringify(normalized), secret);
  }

  async _decryptCredentialsPayload(rawCredentials) {
    if (typeof rawCredentials === 'string' && isSealedErpSecretValue(rawCredentials)) {
      const secret = this._resolveEncryptionSecret();
      const plainJson = await unsealErpSecretString(rawCredentials, secret);
      return parseJsonObject(plainJson, {});
    }
    // 兼容历史明文 JSON 凭据读取
    return parseJsonObject(rawCredentials, {});
  }

  async _encryptConfigTree(node, secret) {
    if (!isPlainObject(node)) return node;
    const out = {};
    for (const [key, value] of Object.entries(node)) {
      if (isPlainObject(value)) {
        out[key] = await this._encryptConfigTree(value, secret);
      } else if (
        isConfigSensitiveKey(key) &&
        typeof value === 'string' &&
        value.trim() !== ''
      ) {
        out[key] = await sealErpSecretString(value, secret);
      } else {
        out[key] = value;
      }
    }
    return out;
  }

  async _encryptConfigPayload(config = {}) {
    const normalized = isPlainObject(config) ? config : {};
    const hasAnySensitive = this._hasAnySensitiveStringInTree(normalized);
    if (!hasAnySensitive) {
      return JSON.stringify(normalized);
    }
    const secret = this._resolveEncryptionSecret();
    const sealed = await this._encryptConfigTree(normalized, secret);
    return JSON.stringify(sealed);
  }

  _hasAnySensitiveStringInTree(node) {
    if (!isPlainObject(node)) return false;
    for (const [key, value] of Object.entries(node)) {
      if (isPlainObject(value)) {
        if (this._hasAnySensitiveStringInTree(value)) return true;
      } else if (
        isConfigSensitiveKey(key) &&
        typeof value === 'string' &&
        value.trim() !== '' &&
        !isSealedErpSecretValue(value)
      ) {
        return true;
      }
    }
    return false;
  }

  _hasAnySealedValueInTree(node) {
    if (!isPlainObject(node)) return false;
    for (const value of Object.values(node)) {
      if (isSealedErpSecretValue(value)) return true;
      if (isPlainObject(value) && this._hasAnySealedValueInTree(value)) return true;
    }
    return false;
  }

  async _decryptConfigTree(node, secret) {
    if (!isPlainObject(node)) return node;
    const out = {};
    for (const [key, value] of Object.entries(node)) {
      if (isPlainObject(value)) {
        out[key] = await this._decryptConfigTree(value, secret);
      } else if (isSealedErpSecretValue(value)) {
        out[key] = await unsealErpSecretString(value, secret);
      } else {
        out[key] = value;
      }
    }
    return out;
  }

  async _decryptConfigSecrets(rawConfig = {}) {
    if (!isPlainObject(rawConfig)) return rawConfig;
    if (!this._hasAnySealedValueInTree(rawConfig)) {
      return { ...rawConfig };
    }
    const secret = this._resolveEncryptionSecret();
    return this._decryptConfigTree(rawConfig, secret);
  }

  // ============================================
  // ERP 连接管理
  // ============================================

  _erpConnectionSelectColumns(alias = '') {
    const prefix = alias ? `${alias}.` : '';
    return [
      'id',
      'name',
      'adapter_type',
      'base_url',
      'auth_type',
      'credentials',
      'config',
      'sync_direction',
      'enabled',
      'last_sync_at',
      'last_sync_status',
      'last_error',
      'created_by',
      'created_at',
      'updated_by',
      'updated_at',
    ]
      .map((col) => `${prefix}${col}`)
      .join(', ');
  }

  /**
   * 列表查询（INV-05：严格零解密脱敏，单条历史坏密文行不会拖垮整个列表接口；
   * 单 SQL CTE 批量聚合附带每个连接的同步统计摘要 stats，消除前端 N+1 统计请求）
   */
  async listConnections() {
    const { results } = await this.db
      .prepare(
        `WITH target_connections AS (
           SELECT ${this._erpConnectionSelectColumns()}
           FROM erp_connections
           ORDER BY created_at DESC
           LIMIT 200
         ),
         log_stats AS (
           SELECT
             connection_id,
             COUNT(*) AS total,
             COALESCE(SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END), 0) AS success,
             COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failed,
             COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending,
             COALESCE(SUM(CASE WHEN status = 'conflict' THEN 1 ELSE 0 END), 0) AS conflict
           FROM erp_sync_logs
           WHERE connection_id IN (SELECT id FROM target_connections)
           GROUP BY connection_id
         )
         SELECT
           ${this._erpConnectionSelectColumns('tc')},
           COALESCE(ls.total, 0) AS stats_total,
           COALESCE(ls.success, 0) AS stats_success,
           COALESCE(ls.failed, 0) AS stats_failed,
           COALESCE(ls.pending, 0) AS stats_pending,
           COALESCE(ls.conflict, 0) AS stats_conflict
         FROM target_connections tc
         LEFT JOIN log_stats ls ON ls.connection_id = tc.id
         ORDER BY tc.created_at DESC`
      )
      .all();
    return Promise.all(
      (results || []).map((row) =>
        this._rowToConnection(row, {
          includeSecrets: false,
          decryptForMasking: false,
          includeStats: true,
        })
      )
    );
  }

  async getConnectionById(id) {
    const row = await this.db
      .prepare(`SELECT ${this._erpConnectionSelectColumns()} FROM erp_connections WHERE id = ?`)
      .bind(id)
      .first();
    return row
      ? this._rowToConnection(row, { includeSecrets: false, decryptForMasking: true })
      : null;
  }

  /**
   * 内部专用：读取含完整敏感凭据与敏感配置的连接（严禁直接返回至 HTTP 响应）
   */
  async getConnectionByIdWithSecrets(id) {
    const row = await this.db
      .prepare(`SELECT ${this._erpConnectionSelectColumns()} FROM erp_connections WHERE id = ?`)
      .bind(id)
      .first();
    return row
      ? this._rowToConnection(row, { includeSecrets: true, decryptForMasking: false })
      : null;
  }

  async createConnection({
    name,
    adapterType,
    baseUrl,
    authType = 'api_key',
    credentials = {},
    config = {},
    syncDirection = 'push',
    actorId = null,
  }) {
    const id = this.idFactory();
    const timestamp = this.now();
    const encryptedCredentials = await this._encryptCredentialsPayload(credentials);
    const encryptedConfig = await this._encryptConfigPayload(config);
    await this.db
      .prepare(
        `INSERT INTO erp_connections (id, name, adapter_type, base_url, auth_type, credentials, config, sync_direction, created_by, created_at, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        id,
        name,
        adapterType,
        baseUrl,
        authType,
        encryptedCredentials,
        encryptedConfig,
        syncDirection,
        actorId,
        timestamp,
        actorId,
        timestamp
      )
      .run();
    return this.getConnectionById(id);
  }

  async updateConnection(
    id,
    { name, adapterType, baseUrl, authType, credentials, config, syncDirection, enabled, actorId }
  ) {
    const current = await this.getConnectionByIdWithSecrets(id);
    if (!current) return null;

    const dbUpdates = {};
    if (name !== undefined) dbUpdates.name = name;
    if (adapterType !== undefined) dbUpdates.adapter_type = adapterType;
    if (baseUrl !== undefined) dbUpdates.base_url = baseUrl;
    if (authType !== undefined) dbUpdates.auth_type = authType;
    if (credentials !== undefined) {
      const mergedCredentials = this._mergeCredentials(current.credentials, credentials);
      dbUpdates.credentials = await this._encryptCredentialsPayload(mergedCredentials);
    }
    if (config !== undefined) {
      const mergedConfig = this._mergeConfig(current.config, config);
      dbUpdates.config = await this._encryptConfigPayload(mergedConfig);
    }
    if (syncDirection !== undefined) dbUpdates.sync_direction = syncDirection;
    if (enabled !== undefined) dbUpdates.enabled = enabled ? 1 : 0;
    const safeKeys = Object.keys(dbUpdates).filter((k) => ALLOWED_CONNECTION_UPDATE_COLUMNS.has(k));
    if (safeKeys.length === 0) return this.getConnectionById(id);
    const filteredUpdates = Object.fromEntries(safeKeys.map((k) => [k, dbUpdates[k]]));
    filteredUpdates.updated_by = actorId;
    filteredUpdates.updated_at = this.now();
    const { clause, values } = buildSetClause(filteredUpdates);
    await this.db
      .prepare(`UPDATE erp_connections SET ${clause} WHERE id = ?`)
      .bind(...values, id)
      .run();
    return this.getConnectionById(id);
  }

  /**
   * 递归合并更新凭据：忽略缺省、空串与脱敏占位符 '***'，防止编辑基础信息覆写已持久化密钥；
   * 若调用方显式将某键设为 null，则允许删除该凭据键。
   */
  _mergeCredentials(currentCredentials = {}, incomingCredentials = {}) {
    const base = isPlainObject(currentCredentials) ? { ...currentCredentials } : {};
    if (!isPlainObject(incomingCredentials)) {
      return base;
    }
    for (const [key, value] of Object.entries(incomingCredentials)) {
      if (value === undefined) continue;
      if (value === null) {
        delete base[key];
        continue;
      }
      if (typeof value === 'string') {
        if (value.trim() === '' || value.trim() === '***') {
          continue;
        }
        base[key] = value;
      } else if (isPlainObject(value)) {
        base[key] = this._mergeCredentials(isPlainObject(base[key]) ? base[key] : {}, value);
      } else {
        base[key] = value;
      }
    }
    return base;
  }

  /**
   * 递归合并更新配置：只读响应剥离了敏感键（webhook_secret 与全部 SENSITIVE_KEY_PATTERN 键），
   * 若更新载荷未显式传入新密钥（缺省、空串或 '***'），自动保留已保存的敏感键；
   * 仅当显式传入 null 时才清除对应敏感键。
   */
  _mergeConfig(currentConfig = {}, incomingConfig = {}) {
    const prev = isPlainObject(currentConfig) ? currentConfig : {};
    if (!isPlainObject(incomingConfig)) {
      return { ...prev };
    }
    const next = { ...incomingConfig };

    // 1. 兼容 webhook_secret / webhookSecret 别名联动语义
    const explicitlyClearedWebhook =
      incomingConfig.webhook_secret === null || incomingConfig.webhookSecret === null;

    if (explicitlyClearedWebhook) {
      delete next.webhook_secret;
      delete next.webhookSecret;
    } else {
      const hasNewSnake = !isPlaceholderOrEmptySecret(incomingConfig.webhook_secret);
      const hasNewCamel = !isPlaceholderOrEmptySecret(incomingConfig.webhookSecret);

      if (!hasNewSnake && !hasNewCamel) {
        delete next.webhook_secret;
        delete next.webhookSecret;
        if (prev.webhook_secret) {
          next.webhook_secret = prev.webhook_secret;
        } else if (prev.webhookSecret) {
          next.webhookSecret = prev.webhookSecret;
        }
      } else {
        if (!hasNewSnake) delete next.webhook_secret;
        if (!hasNewCamel) delete next.webhookSecret;
      }
    }

    // 2. 处理其余敏感键的保留 / 更新 / null 清除及嵌套对象合并
    for (const [key, prevValue] of Object.entries(prev)) {
      if (isWebhookSecretKey(key)) continue;
      if (isPlainObject(prevValue) && isPlainObject(incomingConfig[key])) {
        next[key] = this._mergeConfig(prevValue, incomingConfig[key]);
        continue;
      }
      if (!isSensitiveKey(key)) continue;

      if (incomingConfig[key] === null) {
        delete next[key];
      } else if (isPlaceholderOrEmptySecret(incomingConfig[key])) {
        next[key] = prevValue;
      }
    }

    for (const [key, incomingValue] of Object.entries(next)) {
      if (isWebhookSecretKey(key)) continue;
      if (isSensitiveKey(key) && incomingValue === null) {
        delete next[key];
      }
    }

    return next;
  }

  /**
   * 删除连接，返回是否命中真实行（INV-05：供路由未命中时返回 404）
   */
  async deleteConnection(id) {
    const result = await this.db.prepare('DELETE FROM erp_connections WHERE id = ?').bind(id).run();
    return hasChanges(result);
  }

  async updateSyncStatus(id, { status, error = null }) {
    await this.db
      .prepare(
        'UPDATE erp_connections SET last_sync_at = ?, last_sync_status = ?, last_error = ?, updated_at = ? WHERE id = ?'
      )
      .bind(this.now(), status, error, this.now(), id)
      .run();
  }

  // ============================================
  // 同步日志
  // ============================================

  async listSyncLogs({ connectionId, entityType, status, page = 1, limit = 20 } = {}) {
    const safePage = Math.max(1, Math.floor(Number(page) || 1));
    const safeLimit = Math.max(1, Math.min(MAX_SYNC_LOGS_LIMIT, Math.floor(Number(limit) || 20)));
    const conditions = [];
    const params = [];
    if (connectionId) {
      conditions.push('connection_id = ?');
      params.push(connectionId);
    }
    if (entityType) {
      conditions.push('entity_type = ?');
      params.push(entityType);
    }
    if (status) {
      conditions.push('status = ?');
      params.push(status);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const offset = (safePage - 1) * safeLimit;

    const countRow = await this.db
      .prepare(`SELECT COUNT(*) as total FROM erp_sync_logs ${where}`)
      .bind(...params)
      .first();

    const { results } = await this.db
      .prepare(
        `SELECT * FROM erp_sync_logs ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`
      )
      .bind(...params, safeLimit, offset)
      .all();

    return {
      data: (results || []).map((row) => this._rowToSyncLog(row)),
      total: countRow?.total || 0,
      page: safePage,
      limit: safeLimit,
    };
  }

  async createSyncLog({
    connectionId,
    entityType,
    entityId,
    erpId,
    direction,
    action,
    requestPayload,
  }) {
    const id = this.logIdFactory();
    const timestamp = this.now();
    await this.db
      .prepare(
        `INSERT INTO erp_sync_logs (id, connection_id, entity_type, entity_id, erp_id, direction, action, status, request_payload, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
      )
      .bind(
        id,
        connectionId,
        entityType,
        entityId || null,
        erpId || null,
        direction,
        action,
        requestPayload ? JSON.stringify(requestPayload) : null,
        timestamp
      )
      .run();
    return id;
  }

  async updateSyncLog(id, { status, entityId, responsePayload, errorMessage, completedAt }) {
    const dbUpdates = { status };
    if (entityId !== undefined) {
      dbUpdates.entity_id = entityId || null;
    }
    if (responsePayload !== undefined) {
      dbUpdates.response_payload = JSON.stringify(responsePayload);
    }
    if (errorMessage !== undefined) {
      dbUpdates.error_message = errorMessage;
    }
    if (completedAt !== undefined) {
      dbUpdates.completed_at = completedAt;
    } else if (status === 'success' || status === 'failed') {
      dbUpdates.completed_at = this.now();
    }
    const safeKeys = Object.keys(dbUpdates).filter((k) => ALLOWED_SYNC_LOG_UPDATE_COLUMNS.has(k));
    if (safeKeys.length === 0) return;
    const filteredUpdates = Object.fromEntries(safeKeys.map((k) => [k, dbUpdates[k]]));
    const { clause, values } = buildSetClause(filteredUpdates);
    await this.db
      .prepare(`UPDATE erp_sync_logs SET ${clause} WHERE id = ?`)
      .bind(...values, id)
      .run();
  }

  async incrementRetryCount(id) {
    await this.db
      .prepare('UPDATE erp_sync_logs SET retry_count = retry_count + 1 WHERE id = ?')
      .bind(id)
      .run();
  }

  // ============================================
  // 实体映射
  // ============================================

  async getMapping(connectionId, entityType, localId) {
    const row = await this.db
      .prepare(
        'SELECT * FROM erp_entity_mappings WHERE connection_id = ? AND entity_type = ? AND local_id = ?'
      )
      .bind(connectionId, entityType, localId)
      .first();
    return row ? this._rowToMapping(row) : null;
  }

  async getMappingByErpId(connectionId, entityType, erpId) {
    const row = await this.db
      .prepare(
        'SELECT * FROM erp_entity_mappings WHERE connection_id = ? AND entity_type = ? AND erp_id = ?'
      )
      .bind(connectionId, entityType, erpId)
      .first();
    return row ? this._rowToMapping(row) : null;
  }

  async getMappingsByLocalIds(connectionId, entityType, localIds = []) {
    const uniqueIds = [...new Set((localIds || []).filter(Boolean).map(String))];
    const map = new Map();
    if (uniqueIds.length === 0) return map;

    for (const idChunk of chunkArray(uniqueIds, MAPPING_QUERY_CHUNK_SIZE)) {
      const { results } = await this.db
        .prepare(
          `SELECT * FROM erp_entity_mappings
           WHERE connection_id = ? AND entity_type = ? AND local_id IN ${inClause(idChunk)}`
        )
        .bind(connectionId, entityType, ...idChunk)
        .all();
      for (const row of results || []) {
        const mapped = this._rowToMapping(row);
        if (mapped?.localId) {
          map.set(mapped.localId, mapped);
        }
      }
    }
    return map;
  }

  async getMappingsByErpIds(connectionId, entityType, erpIds = []) {
    const uniqueIds = [...new Set((erpIds || []).filter(Boolean).map(String))];
    const map = new Map();
    if (uniqueIds.length === 0) return map;

    for (const idChunk of chunkArray(uniqueIds, MAPPING_QUERY_CHUNK_SIZE)) {
      const { results } = await this.db
        .prepare(
          `SELECT * FROM erp_entity_mappings
           WHERE connection_id = ? AND entity_type = ? AND erp_id IN ${inClause(idChunk)}`
        )
        .bind(connectionId, entityType, ...idChunk)
        .all();
      for (const row of results || []) {
        const mapped = this._rowToMapping(row);
        if (mapped?.erpId) {
          map.set(mapped.erpId, mapped);
        }
      }
    }
    return map;
  }

  async upsertMapping({ connectionId, entityType, localId, erpId, erpCode }) {
    const timestamp = this.now();
    const id = this.mappingIdFactory();
    const row = await this.db
      .prepare(
        `INSERT INTO erp_entity_mappings (id, connection_id, entity_type, local_id, erp_id, erp_code, last_synced_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(connection_id, entity_type, local_id) DO UPDATE SET
           erp_id = excluded.erp_id,
           erp_code = excluded.erp_code,
           last_synced_at = excluded.last_synced_at,
           updated_at = excluded.updated_at
         RETURNING *`
      )
      .bind(
        id,
        connectionId,
        entityType,
        localId,
        erpId,
        erpCode || null,
        timestamp,
        timestamp,
        timestamp
      )
      .first();
    if (row) return this._rowToMapping(row);
    return this.getMapping(connectionId, entityType, localId);
  }

  async listMappings(connectionId, entityType, { page = 1, limit = DEFAULT_MAPPINGS_LIMIT } = {}) {
    const safePage = Math.max(1, Math.floor(Number(page) || 1));
    const safeLimit = Math.max(
      1,
      Math.min(MAX_MAPPINGS_LIMIT, Math.floor(Number(limit) || DEFAULT_MAPPINGS_LIMIT))
    );
    const offset = (safePage - 1) * safeLimit;
    const { results } = await this.db
      .prepare(
        `SELECT * FROM erp_entity_mappings
         WHERE connection_id = ? AND entity_type = ?
         ORDER BY updated_at DESC, id DESC
         LIMIT ? OFFSET ?`
      )
      .bind(connectionId, entityType, safeLimit, offset)
      .all();
    return (results || []).map((row) => this._rowToMapping(row));
  }

  // ============================================
  // 同步统计
  // ============================================

  async getSyncStats(connectionId, { since } = {}) {
    const conditions = ['connection_id = ?'];
    const params = [connectionId];
    if (since) {
      conditions.push('created_at >= ?');
      params.push(since);
    }
    const where = conditions.join(' AND ');
    const { results } = await this.db
      .prepare(`SELECT status, COUNT(*) as count FROM erp_sync_logs WHERE ${where} GROUP BY status`)
      .bind(...params)
      .all();
    const stats = { total: 0, success: 0, failed: 0, pending: 0, conflict: 0 };
    for (const row of results || []) {
      stats[row.status] = row.count;
      stats.total += row.count;
    }
    return stats;
  }

  // ============================================
  // 内部映射
  // ============================================

  async _rowToConnection(
    row,
    { includeSecrets = false, decryptForMasking = false, includeStats = false } = {}
  ) {
    if (!row) return null;

    const rawConfig = parseJsonObject(row.config, {});
    const rawWebhookSecret = rawConfig?.webhook_secret ?? rawConfig?.webhookSecret;
    const hasWebhookSecret = Boolean(
      typeof rawWebhookSecret === 'string' ? rawWebhookSecret.trim() : rawWebhookSecret
    );

    const isSealedCredentials = isSealedErpSecretValue(row.credentials);
    let credentials;
    let hasCredentials;

    if (includeSecrets) {
      const plainCredentials = await this._decryptCredentialsPayload(row.credentials);
      credentials = plainCredentials;
      hasCredentials = Object.keys(plainCredentials || {}).length > 0;
    } else if (isSealedCredentials) {
      hasCredentials = true;
      if (decryptForMasking) {
        try {
          const plainCredentials = await this._decryptCredentialsPayload(row.credentials);
          credentials = this._maskCredentials(plainCredentials);
          hasCredentials = Object.keys(plainCredentials || {}).length > 0;
        } catch {
          // 历史密钥轮换或损坏密文时降级为脱敏占位，绝不阻断只读详情查询
          credentials = { configured: true };
        }
      } else {
        // 列表查询零解密脱敏（INV-05）
        credentials = { configured: true };
      }
    } else {
      const plainCredentials = parseJsonObject(row.credentials, {});
      credentials = this._maskCredentials(plainCredentials);
      hasCredentials = Object.keys(plainCredentials || {}).length > 0;
    }

    const config = includeSecrets
      ? await this._decryptConfigSecrets(rawConfig)
      : this._sanitizeConfig(rawConfig);

    return {
      id: row.id,
      name: row.name,
      adapterType: row.adapter_type,
      baseUrl: row.base_url,
      authType: row.auth_type,
      credentials,
      hasCredentials,
      config,
      hasWebhookSecret,
      syncDirection: row.sync_direction,
      enabled: Boolean(row.enabled),
      lastSyncAt: row.last_sync_at || null,
      lastSyncStatus: row.last_sync_status || null,
      lastError: row.last_error || null,
      createdBy: row.created_by || null,
      createdAt: row.created_at,
      updatedBy: row.updated_by || null,
      updatedAt: row.updated_at,
      ...(includeStats
        ? {
            stats: {
              total: Number(row.stats_total || 0),
              success: Number(row.stats_success || 0),
              failed: Number(row.stats_failed || 0),
              pending: Number(row.stats_pending || 0),
              conflict: Number(row.stats_conflict || 0),
            },
          }
        : {}),
    };
  }

  /**
   * 递归剥离配置对象中的 webhook_secret 及全部 SENSITIVE_KEY_PATTERN 匹配键
   */
  _sanitizeConfig(config) {
    if (!isPlainObject(config)) return config;
    const sanitized = {};
    for (const [key, value] of Object.entries(config)) {
      if (isConfigSensitiveKey(key) || isSealedErpSecretValue(value)) {
        continue;
      }
      sanitized[key] = isPlainObject(value) ? this._sanitizeConfig(value) : value;
    }
    return sanitized;
  }

  /**
   * 递归掩盖敏感凭据值（覆盖嵌套对象与数组），防止 API 响应泄露
   */
  _maskCredentials(credentials) {
    if (credentials === null || credentials === undefined) return credentials;
    if (typeof credentials === 'string') {
      return credentials.length > 0 ? '***' : '';
    }
    if (typeof credentials === 'number') {
      return '***';
    }
    if (Array.isArray(credentials)) {
      return credentials.map((item) => this._maskCredentials(item));
    }
    if (typeof credentials === 'object') {
      const masked = {};
      for (const [key, value] of Object.entries(credentials)) {
        masked[key] = this._maskCredentials(value);
      }
      return masked;
    }
    return credentials;
  }

  _rowToSyncLog(row) {
    if (!row) return null;
    return {
      id: row.id,
      connectionId: row.connection_id,
      entityType: row.entity_type,
      entityId: row.entity_id,
      erpId: row.erp_id,
      direction: row.direction,
      action: row.action,
      status: row.status,
      requestPayload: parseJsonObject(row.request_payload, null),
      responsePayload: parseJsonObject(row.response_payload, null),
      errorMessage: row.error_message,
      retryCount: row.retry_count,
      createdAt: row.created_at,
      completedAt: row.completed_at || null,
    };
  }

  _rowToMapping(row) {
    if (!row) return null;
    return {
      id: row.id,
      connectionId: row.connection_id,
      entityType: row.entity_type,
      localId: row.local_id,
      erpId: row.erp_id,
      erpCode: row.erp_code,
      lastSyncedAt: row.last_synced_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
