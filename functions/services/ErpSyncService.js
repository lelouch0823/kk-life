/**
 * ERP 同步服务（INV-05 全栈加固）
 * - 游标分批推送（≤ 20 条/批，适配 Cloudflare Workers 子请求与 CPU 预算）
 * - 精确推导 sync 状态（success / partial / failed）
 * - 未实现方向（pull/bidirectional）与未实现实体（customer/order）及反向写入 fail-closed 返回 501
 * - Webhook 入口强制 256KB 体积上限与 ±5 分钟时间戳防重放窗口
 *
 * @module services/ErpSyncService
 */
import { ErpAdapterFactory } from './ErpAdapter.js';
import { OutboxRuntimeStateRepository } from '../repositories/OutboxRuntimeStateRepository.js';
import { hashSecret } from '../repositories/OAuthRepository.js';
import { timingSafeCompare } from '../api/utils/crypto.js';
import {
  AppError,
  BadRequestError,
  ConflictError,
  NotFoundError,
} from '../lib/hono/errors.js';

export const DEFAULT_SYNC_BATCH_SIZE = 20;
export const MAX_SYNC_BATCH_SIZE = 20;
export const MAX_WEBHOOK_BODY_BYTES = 256 * 1024;
export const WEBHOOK_TIMESTAMP_TOLERANCE_MS = 5 * 60 * 1000;

const SUPPORTED_PUSH_ENTITY_TYPES = new Set(['product']);

function bytesToHex(bytes) {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  if (typeof btoa === 'function') return btoa(binary);
  return globalThis.Buffer.from(binary, 'binary').toString('base64');
}

function parseSyncCursorPage(cursor) {
  if (cursor === null || cursor === undefined || cursor === '') return 1;
  const parsed = Number.parseInt(String(cursor).trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    throw new BadRequestError('同步游标 cursor 无效，必须为正整数页码');
  }
  return parsed;
}

function normalizeWebhookTimestampMs(rawTimestamp) {
  const trimmed = String(rawTimestamp ?? '').trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return null;
  const numeric = Number(trimmed);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  // 兼容秒级（10 位）与毫秒级（13 位）Unix 时间戳
  return numeric < 1e12 ? numeric * 1000 : numeric;
}

function isLegacyWebhookSignatureAllowed(connection, nowMs) {
  const cfg = connection?.config;
  if (!cfg || typeof cfg !== 'object') return false;
  const enabled =
    cfg.allow_legacy_webhook_signature === true ||
    cfg.allowLegacyWebhookSignature === true;
  if (!enabled) return false;

  const sunsetRaw =
    cfg.legacy_webhook_signature_until ?? cfg.legacyWebhookSignatureUntil ?? null;
  if (sunsetRaw !== null && sunsetRaw !== undefined && sunsetRaw !== '') {
    const sunsetMs =
      typeof sunsetRaw === 'number' ? sunsetRaw : Date.parse(String(sunsetRaw));
    if (!Number.isFinite(sunsetMs) || nowMs > sunsetMs) {
      return false;
    }
  }
  return true;
}

function isTerminalWebhookError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.terminal === true || err.retryable === false) return true;
  const status = Number(err.statusCode);
  if (!Number.isFinite(status)) return false;
  if (status === 501) return true;
  if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
    return true;
  }
  return false;
}

export class ErpSyncService {
  constructor({
    db = null,
    erpRepo,
    productRepo = null,
    customerRepo = null,
    orderRepo = null,
    now = () => Date.now(),
  }) {
    this.db = db;
    this.erpRepo = erpRepo;
    this.productRepo = productRepo;
    this.customerRepo = customerRepo;
    this.orderRepo = orderRepo;
    this.now = now;
  }

  async _getConnectionWithSecrets(connectionId) {
    if (typeof this.erpRepo.getConnectionByIdWithSecrets === 'function') {
      return this.erpRepo.getConnectionByIdWithSecrets(connectionId);
    }
    return this.erpRepo.getConnectionById(connectionId);
  }

  /**
   * 测试 ERP 连接
   */
  async testConnection(connectionId) {
    const connection = await this._getConnectionWithSecrets(connectionId);
    if (!connection) throw new NotFoundError('连接不存在');
    const adapter = ErpAdapterFactory.create(connection);
    return adapter.testConnection();
  }

  /**
   * 游标分批推送同步（≤ 20 条/批）
   * @param {string} connectionId
   * @param {Object} [opts] - { entityTypes, direction, cursor, batchSize }
   */
  async syncAll(
    connectionId,
    {
      entityTypes = ['product'],
      direction,
      cursor = null,
      batchSize = DEFAULT_SYNC_BATCH_SIZE,
    } = {}
  ) {
    const connection = await this._getConnectionWithSecrets(connectionId);
    if (!connection) throw new NotFoundError('连接不存在');
    if (!connection.enabled) throw new BadRequestError('连接已禁用');
    if (!this.db) {
      throw new AppError('ErpSyncService 缺少 db 句柄，无法执行同步（装配错误）', 500, 'ERP_MISCONFIGURED');
    }

    const syncDirection = direction || connection.syncDirection;
    if (syncDirection === 'pull' || syncDirection === 'bidirectional') {
      throw new AppError(
        'ERP 拉取方向尚未实现，请将连接的同步方向配置为推送（push）',
        501,
        'ERP_PULL_NOT_IMPLEMENTED'
      );
    }

    const normalizedEntityTypes = Array.isArray(entityTypes) && entityTypes.length > 0
      ? [...new Set(entityTypes)]
      : ['product'];
    for (const entityType of normalizedEntityTypes) {
      if (!SUPPORTED_PUSH_ENTITY_TYPES.has(entityType)) {
        throw new AppError(
          `ERP "${entityType}" 实体同步尚未实现，当前仅支持 product 推送`,
          501,
          'ERP_ENTITY_NOT_IMPLEMENTED'
        );
      }
    }

    // 在获取租约前先校验适配器与认证类型是否已实现，避免无效占锁
    const adapter = ErpAdapterFactory.create(connection);
    if (typeof adapter._buildAuthHeaders === 'function') {
      adapter._buildAuthHeaders();
    }

    const safeBatchSize = Math.max(
      1,
      Math.min(MAX_SYNC_BATCH_SIZE, Math.floor(Number(batchSize) || DEFAULT_SYNC_BATCH_SIZE))
    );
    const page = parseSyncCursorPage(cursor);

    const leaseRepo = new OutboxRuntimeStateRepository(this.db, {
      scope: `erp_sync:${connectionId}`,
      leaseMs: 5 * 60 * 1000,
      minRunIntervalMs: 0,
    });
    const lease = await leaseRepo.tryAcquire({ workerId: `erp-sync:${connectionId}` });
    if (!lease) {
      throw new ConflictError('该连接的同步已在进行中，请稍后重试');
    }

    try {
      const results = {};
      let totalSucceeded = 0;
      let totalFailed = 0;

      for (const entityType of normalizedEntityTypes) {
        try {
          const entityResult = await this._syncEntity(connection, entityType, syncDirection, {
            adapter,
            page,
            batchSize: safeBatchSize,
          });
          results[entityType] = entityResult;
          totalSucceeded += Number(entityResult.stats?.pushed || 0) + Number(entityResult.stats?.pulled || 0);
          totalFailed += Number(entityResult.stats?.failed || 0);
        } catch (err) {
          results[entityType] = {
            success: false,
            status: 'failed',
            error: err instanceof AppError ? err.message : '实体同步失败',
            stats: { pushed: 0, pulled: 0, failed: 1, conflicts: 0 },
            hasMore: false,
            nextCursor: null,
          };
          totalFailed += 1;
        }
      }

      // INV-05：按实际成功与失败数精确推导 success / partial / failed（消除全失败误报 success 与死代码 partial）
      let status;
      if (totalFailed === 0) {
        status = 'success';
      } else if (totalSucceeded > 0) {
        status = 'partial';
      } else {
        status = 'failed';
      }

      await this.erpRepo.updateSyncStatus(connectionId, {
        status,
        error: status === 'success' ? null : `本次批次同步失败 ${totalFailed} 条`,
      });

      const primaryEntityResult =
        normalizedEntityTypes.length === 1 ? results[normalizedEntityTypes[0]] : null;

      return {
        status,
        results,
        batchSize: safeBatchSize,
        cursor: String(page),
        hasMore: Boolean(primaryEntityResult?.hasMore),
        nextCursor: primaryEntityResult?.nextCursor ?? null,
      };
    } finally {
      try {
        await leaseRepo.finishLease({ scope: lease.scope, leaseToken: lease.leaseToken });
      } catch (releaseError) {
        console.error('[ErpSync] Failed to finish sync lease:', releaseError);
      }
    }
  }

  /**
   * 同步单个实体类型（单批游标推送）
   */
  async _syncEntity(
    connection,
    entityType,
    direction,
    { adapter = null, page = 1, batchSize = DEFAULT_SYNC_BATCH_SIZE } = {}
  ) {
    const resolvedAdapter = adapter || ErpAdapterFactory.create(connection);
    const stats = { pushed: 0, pulled: 0, failed: 0, conflicts: 0 };
    let hasMore = false;
    let nextCursor = null;

    if (direction === 'push' || direction === 'bidirectional') {
      const pushResult = await this._pushEntities(connection, resolvedAdapter, entityType, {
        page,
        batchSize,
      });
      stats.pushed = pushResult.pushed;
      stats.failed += pushResult.failed;
      hasMore = Boolean(pushResult.hasMore);
      nextCursor = pushResult.nextCursor ?? null;
    }

    if (direction === 'pull' || direction === 'bidirectional') {
      const pullResult = await this._pullEntities(connection, resolvedAdapter, entityType);
      stats.pulled = pullResult.pulled;
      stats.failed += pullResult.failed;
      stats.conflicts = pullResult.conflicts;
    }

    const succeeded = stats.pushed + stats.pulled;
    const entityStatus =
      stats.failed === 0 ? 'success' : succeeded > 0 ? 'partial' : 'failed';

    return {
      success: entityStatus === 'success',
      status: entityStatus,
      stats,
      hasMore,
      nextCursor,
    };
  }

  /**
   * 游标分页推送本地实体到 ERP（单批 <= 20 条，避免击穿 Cloudflare Workers 子请求上限）
   */
  async _pushEntities(
    connection,
    adapter,
    entityType,
    { page = 1, cursor = null, batchSize = DEFAULT_SYNC_BATCH_SIZE } = {}
  ) {
    const resolvedPage = cursor !== null && cursor !== undefined ? parseSyncCursorPage(cursor) : page;
    const safeBatchSize = Math.max(
      1,
      Math.min(MAX_SYNC_BATCH_SIZE, Math.floor(Number(batchSize) || DEFAULT_SYNC_BATCH_SIZE))
    );

    const { entities, hasMore } = await this._getLocalEntitiesPage(entityType, {
      page: resolvedPage,
      limit: safeBatchSize,
    });

    let pushed = 0;
    let failed = 0;

    let mappingByLocalId = null;
    if (entities.length > 0 && typeof this.erpRepo.getMappingsByLocalIds === 'function') {
      mappingByLocalId = await this.erpRepo.getMappingsByLocalIds(
        connection.id,
        entityType,
        entities.map((e) => e.id).filter(Boolean)
      );
    }

    for (const entity of entities) {
      const existingMapping = mappingByLocalId
        ? mappingByLocalId.get(String(entity.id)) || null
        : await this.erpRepo.getMapping(connection.id, entityType, entity.id);
      const mappedErpId = existingMapping?.erpId || existingMapping?.erp_id || null;

      const logId = await this.erpRepo.createSyncLog({
        connectionId: connection.id,
        entityType,
        entityId: entity.id,
        direction: 'push',
        action: mappedErpId ? 'update' : 'create',
        requestPayload: entity,
      });

      try {
        const pushMethod = this._getPushMethod(adapter, entityType);
        const result = await pushMethod(entity, { erpId: mappedErpId });
        const resolvedErpId = String(result?.erpId ?? '').trim();
        if (!resolvedErpId) {
          throw new AppError(
            'ERP 上游响应缺少有效的实体 ID，拒绝写入空映射',
            502,
            'ERP_UPSTREAM_MISSING_ID'
          );
        }

        const savedMapping = await this.erpRepo.upsertMapping({
          connectionId: connection.id,
          entityType,
          localId: entity.id,
          erpId: resolvedErpId,
          erpCode: result.erpCode,
        });
        if (mappingByLocalId && savedMapping) {
          mappingByLocalId.set(String(entity.id), savedMapping);
        }

        await this.erpRepo.updateSyncLog(logId, {
          status: 'success',
          responsePayload: result.data,
        });
        pushed += 1;
      } catch (err) {
        const safeErrMessage = err instanceof AppError ? err.message : String(err?.message || '推送失败');
        console.error(`[ErpSync] push ${entityType} ${entity.id} failed:`, err?.message || err);
        await this.erpRepo.updateSyncLog(logId, {
          status: 'failed',
          errorMessage: safeErrMessage,
        });
        failed += 1;
      }
    }

    return {
      pushed,
      failed,
      hasMore,
      nextCursor: hasMore ? String(resolvedPage + 1) : null,
    };
  }

  /**
   * 从 ERP 拉取数据（保留内部方法供未来实现与单测验证分页上限）
   */
  async _pullEntities(connection, adapter, entityType) {
    let pulled = 0;
    let failed = 0;
    let conflicts = 0;
    let page = 1;
    let hasMore = true;
    let truncated = false;
    const maxPages = Math.max(1, Number(connection.config?.maxPages || connection.config?.max_pages || 100));

    while (hasMore && page <= maxPages) {
      const { items, hasMore: more } = await adapter.listRemote(entityType, { limit: 50, page });
      hasMore = more;

      let mappingByErpId = null;
      if (Array.isArray(items) && items.length > 0 && typeof this.erpRepo.getMappingsByErpIds === 'function') {
        const erpIds = items.map((item) => String(item.id || item.erp_id)).filter(Boolean);
        mappingByErpId = await this.erpRepo.getMappingsByErpIds(connection.id, entityType, erpIds);
      }

      for (const remoteEntity of items) {
        const erpId = String(remoteEntity.id || remoteEntity.erp_id || '').trim();
        const logId = await this.erpRepo.createSyncLog({
          connectionId: connection.id,
          entityType,
          erpId,
          direction: 'pull',
          action: 'update',
          requestPayload: remoteEntity,
        });

        try {
          if (!erpId) {
            throw new BadRequestError('远端 ERP 实体缺少有效的 id / erp_id');
          }
          const existingMapping = mappingByErpId
            ? mappingByErpId.get(erpId) || null
            : await this.erpRepo.getMappingByErpId(connection.id, entityType, erpId);
          if (existingMapping) {
            await this._updateLocalEntity(entityType, existingMapping.localId, remoteEntity);
            await this.erpRepo.updateSyncLog(logId, {
              status: 'success',
              entityId: existingMapping.localId,
            });
            pulled += 1;
          } else {
            const localId = await this._createLocalEntity(entityType, remoteEntity);
            const savedMapping = await this.erpRepo.upsertMapping({
              connectionId: connection.id,
              entityType,
              localId,
              erpId,
              erpCode: remoteEntity.code,
            });
            if (mappingByErpId && savedMapping) {
              mappingByErpId.set(erpId, savedMapping);
            }
            await this.erpRepo.updateSyncLog(logId, { status: 'success', entityId: localId });
            pulled += 1;
          }
        } catch (err) {
          if (String(err?.message || '').includes('conflict')) {
            console.warn(`[ErpSync] pull ${entityType} ${erpId} conflict:`, err.message);
            await this.erpRepo.updateSyncLog(logId, {
              status: 'conflict',
              errorMessage: err.message,
            });
            conflicts += 1;
          } else {
            console.error(`[ErpSync] pull ${entityType} ${erpId} failed:`, err.message);
            await this.erpRepo.updateSyncLog(logId, {
              status: 'failed',
              errorMessage: err.message,
            });
            failed += 1;
          }
        }
      }
      page += 1;
    }

    if (hasMore) {
      truncated = true;
    }

    return { pulled, failed, conflicts, truncated };
  }

  /**
   * 处理 ERP webhook 回调（INV-05：强制 256KB 体积上限 + ±5 分钟时间戳防重放 + HMAC-SHA256 验签）
   */
  async handleWebhook(connectionId, rawBody, signature, { timestamp = '' } = {}) {
    const bodyText = typeof rawBody === 'string' ? rawBody : '';
    const bodyByteLength = new TextEncoder().encode(bodyText).byteLength;
    if (bodyByteLength > MAX_WEBHOOK_BODY_BYTES) {
      throw new AppError('Webhook 请求体超出 256KB 限制', 413, 'PAYLOAD_TOO_LARGE');
    }

    const connection = await this._getConnectionWithSecrets(connectionId);
    if (!connection || !connection.enabled) {
      throw new NotFoundError('连接不存在或已禁用');
    }

    const webhookSecret =
      connection.webhookSecret ||
      connection.config?.webhook_secret ||
      connection.config?.webhookSecret;
    if (!webhookSecret) {
      throw new AppError('连接未配置 webhook_secret，无法验证签名', 500, 'ERP_WEBHOOK_SECRET_MISSING');
    }

    // INV-05：严格校验 X-Webhook-Timestamp（±5 分钟防重放窗口，缺省或超窗即 401）
    const timestampMs = normalizeWebhookTimestampMs(timestamp);
    if (timestampMs === null) {
      throw new AppError('缺少或无效的 X-Webhook-Timestamp 请求头', 401, 'WEBHOOK_TIMESTAMP_INVALID');
    }
    if (Math.abs(this.now() - timestampMs) > WEBHOOK_TIMESTAMP_TOLERANCE_MS) {
      throw new AppError(
        'Webhook 时间戳已超出允许的 5 分钟防重放窗口',
        401,
        'WEBHOOK_TIMESTAMP_EXPIRED'
      );
    }

    if (!signature) {
      throw new AppError('缺少 X-Webhook-Signature 请求头', 401, 'WEBHOOK_SIGNATURE_MISSING');
    }

    // 默认收敛为唯一时间戳绑定 v2 HMAC 验签契约 `${timestamp}.${rawBody}`，彻底杜绝旧版未绑定时间戳的无限重放；
    // 仅当连接显式配置 `allow_legacy_webhook_signature: true`（且未超日落截止时间）时方允许兼容旧发送端。
    const timestampStr = String(timestamp).trim();
    const v2Valid = await this._verifyWebhookSignature(
      `${timestampStr}.${bodyText}`,
      webhookSecret,
      signature
    );
    const legacyValid =
      !v2Valid &&
      isLegacyWebhookSignatureAllowed(connection, this.now()) &&
      (await this._verifyWebhookSignature(bodyText, webhookSecret, signature));
    if (!v2Valid && !legacyValid) {
      throw new AppError('webhook 签名验证失败', 401, 'WEBHOOK_SIGNATURE_INVALID');
    }

    let payload;
    try {
      payload = JSON.parse(bodyText);
    } catch {
      throw new BadRequestError('webhook 请求体不是有效的 JSON');
    }

    const { entity_type, entity_id, action, data } = payload || {};
    if (!entity_type || !entity_id) {
      throw new BadRequestError('缺少必要字段: entity_type, entity_id');
    }

    // 在落 erp_webhook_events / erp_sync_logs 前前置校验反向写动作是否已开放（未开放一律 501 Fail-Closed，零 D1 写放大）
    const mapping =
      typeof this.erpRepo?.getMappingByErpId === 'function'
        ? await this.erpRepo.getMappingByErpId(connection.id, entity_type, entity_id)
        : null;
    const requiredHandler =
      action === 'delete'
        ? mapping
          ? '_deleteLocalEntity'
          : null
        : mapping
          ? '_updateLocalEntity'
          : '_createLocalEntity';
    if (
      requiredHandler &&
      this[requiredHandler] === ErpSyncService.prototype[requiredHandler]
    ) {
      const verb =
        requiredHandler === '_deleteLocalEntity'
          ? '删除'
          : requiredHandler === '_updateLocalEntity'
            ? '更新'
            : '创建';
      throw new AppError(
        `ERP 反向${verb}本地 ${entity_type} 尚未实现`,
        501,
        'ERP_WEBHOOK_WRITE_NOT_IMPLEMENTED'
      );
    }

    let dedupeEventId = null;
    if (!this.db || typeof this.db.prepare !== 'function') {
      console.warn('[ErpSync] webhook dedupe skipped: no db handle injected');
    } else {
      const eventKey =
        String(payload.event_id || '').trim() || (await hashSecret(`${connectionId}:${bodyText}`));
      const candidateId = crypto.randomUUID();
      const dedupeResult = await this.db
        .prepare(
          'INSERT OR IGNORE INTO erp_webhook_events (id, connection_id, event_key, created_at) VALUES (?, ?, ?, ?)'
        )
        .bind(candidateId, connectionId, eventKey, this.now())
        .run();
      if (Number(dedupeResult?.meta?.changes || 0) !== 1) {
        return { duplicate: true, event_key: eventKey };
      }
      dedupeEventId = candidateId;
    }

    let logId = null;
    try {
      logId = await this.erpRepo.createSyncLog({
        connectionId,
        entityType: entity_type,
        erpId: entity_id,
        direction: 'pull',
        action: action || 'update',
        requestPayload: payload,
      });

      if (action === 'delete') {
        if (mapping) {
          await this._deleteLocalEntity(entity_type, mapping.localId);
        }
        await this.erpRepo.updateSyncLog(logId, { status: 'success' });
      } else {
        if (mapping) {
          await this._updateLocalEntity(entity_type, mapping.localId, data);
          await this.erpRepo.updateSyncLog(logId, { status: 'success', entityId: mapping.localId });
        } else {
          const localId = await this._createLocalEntity(entity_type, data);
          await this.erpRepo.upsertMapping({
            connectionId,
            entityType: entity_type,
            localId,
            erpId: entity_id,
          });
          await this.erpRepo.updateSyncLog(logId, { status: 'success', entityId: localId });
        }
      }
      return { success: true };
    } catch (err) {
      if (logId) {
        try {
          await this.erpRepo.updateSyncLog(logId, {
            status: 'failed',
            errorMessage: err instanceof AppError ? err.message : String(err?.message || '处理失败'),
          });
        } catch (logErr) {
          console.error('[ErpSync] Failed to update webhook sync log:', logErr);
        }
      }
      // 终态错误（4xx 非 408/429、501、terminal=true）严禁删除去重事件键，仅对瞬态可重试错误释放
      if (
        dedupeEventId &&
        !isTerminalWebhookError(err) &&
        this.db &&
        typeof this.db.prepare === 'function'
      ) {
        try {
          await this.db
            .prepare('DELETE FROM erp_webhook_events WHERE id = ?')
            .bind(dedupeEventId)
            .run();
        } catch (cleanupErr) {
          console.error('[ErpSync] Failed to release webhook dedupe record:', cleanupErr);
        }
      }
      throw err;
    }
  }

  _getPushMethod(adapter, entityType) {
    const methods = {
      product: (e, options) => adapter.pushProduct(e, options),
      customer: (e, options) => adapter.pushCustomer(e, options),
      order: (e, options) => adapter.pushOrder(e, options),
    };
    const fn = methods[entityType];
    if (!fn) {
      throw new AppError(`不支持的 ERP 推送实体类型: ${entityType}`, 501, 'ERP_ENTITY_NOT_IMPLEMENTED');
    }
    return fn;
  }

  async _getLocalEntitiesPage(entityType, { page = 1, limit = DEFAULT_SYNC_BATCH_SIZE } = {}) {
    if (entityType === 'product') {
      if (!this.productRepo) {
        throw new AppError('productRepo 未注入，无法同步商品', 500, 'ERP_MISCONFIGURED');
      }
      const result = await this.productRepo.search(
        { limit, page, status: 'active' },
        { includeFilters: false }
      );
      const entities = Array.isArray(result?.items) ? result.items : result?.data || [];
      const total = Number(result?.total);
      const hasMore = Number.isFinite(total) ? page * limit < total : entities.length >= limit;
      return { entities, hasMore };
    }

    throw new AppError(
      `ERP "${entityType}" 实体同步尚未实现，当前仅支持 product 推送`,
      501,
      'ERP_ENTITY_NOT_IMPLEMENTED'
    );
  }

  async _createLocalEntity(entityType, _data) {
    throw new AppError(
      `ERP 反向创建本地 ${entityType} 尚未实现`,
      501,
      'ERP_WEBHOOK_WRITE_NOT_IMPLEMENTED'
    );
  }

  async _updateLocalEntity(entityType, localId, _data) {
    throw new AppError(
      `ERP 反向更新本地 ${entityType} (${localId}) 尚未实现`,
      501,
      'ERP_WEBHOOK_WRITE_NOT_IMPLEMENTED'
    );
  }

  async _deleteLocalEntity(entityType, localId) {
    throw new AppError(
      `ERP 反向删除本地 ${entityType} (${localId}) 尚未实现`,
      501,
      'ERP_WEBHOOK_WRITE_NOT_IMPLEMENTED'
    );
  }

  async _computeHmacBytes(message, secret) {
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
    return new Uint8Array(sig);
  }

  async _computeHmacHex(message, secret) {
    return bytesToHex(await this._computeHmacBytes(message, secret));
  }

  async _computeHmacBase64(message, secret) {
    return bytesToBase64(await this._computeHmacBytes(message, secret));
  }

  async _verifyWebhookSignature(message, secret, signature) {
    const supplied = String(signature || '').trim();
    if (!supplied) return false;

    const expectedHex = await this._computeHmacHex(message, secret);
    const expectedBase64 = await this._computeHmacBase64(message, secret);
    if (supplied.toLowerCase().startsWith('sha256=')) {
      const value = supplied.slice('sha256='.length).trim();
      if (/^[a-f0-9]{64}$/i.test(value)) {
        return this._timingSafeEqual(expectedHex, value.toLowerCase());
      }
      return this._timingSafeEqual(expectedBase64, value);
    }

    if (/^[a-f0-9]{64}$/i.test(supplied)) {
      return this._timingSafeEqual(expectedHex, supplied.toLowerCase());
    }

    return false;
  }

  _timingSafeEqual(a, b) {
    return timingSafeCompare(a, b);
  }
}
