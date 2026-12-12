/**
 * ERP 同步服务
 * 编排 ERP 数据同步流程，支持 webhook 回调触发
 *
 * @module services/ErpSyncService
 */
import { ErpAdapterFactory } from './ErpAdapter.js';
import { OutboxRuntimeStateRepository } from '../repositories/OutboxRuntimeStateRepository.js';
import { hashSecret } from '../repositories/OAuthRepository.js';
import { timingSafeCompare } from '../api/utils/crypto.js';
import { BadRequestError } from '../lib/hono/errors.js';

function createWebhookError(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function bytesToHex(bytes) {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function bytesToBase64(bytes) {
  const binary = String.fromCharCode(...bytes);
  if (typeof btoa === 'function') return btoa(binary);
  return globalThis.Buffer.from(binary, 'binary').toString('base64');
}

export class ErpSyncService {
  /**
   * @param {Object} deps
   * @param {D1Database} [deps.db] - D1 句柄（syncAll 租约 / webhook 去重必需，
   *   审查发现 3：旧构造器漏收该参数，this.db 恒 undefined，全量同步 100%
   *   崩溃、webhook 去重被可选链静默跳过）
   */
  constructor({ db = null, erpRepo, productRepo = null, customerRepo = null, orderRepo = null }) {
    this.db = db;
    this.erpRepo = erpRepo;
    this.productRepo = productRepo;
    this.customerRepo = customerRepo;
    this.orderRepo = orderRepo;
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
    if (!connection) throw new Error('连接不存在');
    const adapter = ErpAdapterFactory.create(connection);
    return adapter.testConnection();
  }

  /**
   * 执行全量同步
   * @param {string} connectionId - ERP 连接 ID
   * @param {Object} opts - { entityTypes, direction }
   */
  async syncAll(connectionId, { entityTypes = ['product', 'customer', 'order'], direction } = {}) {
    const connection = await this._getConnectionWithSecrets(connectionId);
    if (!connection) throw new Error('连接不存在');
    if (!connection.enabled) throw new Error('连接已禁用');
    // 审查发现 3：租约依赖 this.db——缺失时给出可诊断的错误而非 undefined 崩溃
    if (!this.db) {
      throw new Error('ErpSyncService 缺少 db 句柄，无法执行同步（装配错误）');
    }

    // R8（发现 8）：拉取方向未实现（_createLocalEntity 等为占位 throw），
    // pull/bidirectional 会把每个实体记 failed——入口显式拒绝并引导配置 push
    const syncDirection = direction || connection.syncDirection;
    if (syncDirection === 'pull' || syncDirection === 'bidirectional') {
      throw new BadRequestError('ERP 拉取方向尚未实现，请将连接的同步方向配置为推送（push）');
    }

    // C-M3：同步运行租约——两个 cron/管理员并发触发同一连接时第二个直接失败，
    // 防止同一批实体被推送 ERP 两次、同步状态互相覆盖。租约 5 分钟自动过期自愈。
    const leaseRepo = new OutboxRuntimeStateRepository(this.db, {
      scope: `erp_sync:${connectionId}`,
      leaseMs: 5 * 60 * 1000,
      minRunIntervalMs: 0,
    });
    const lease = await leaseRepo.tryAcquire({ workerId: `erp-sync:${connectionId}` });
    if (!lease) {
      throw new Error('该连接的同步已在进行中，请稍后重试');
    }

    try {
      const results = {};

      for (const entityType of entityTypes) {
        try {
          results[entityType] = await this._syncEntity(connection, entityType, syncDirection);
        } catch (err) {
          results[entityType] = { success: false, error: err.message };
        }
      }

      const allSuccess = Object.values(results).every((r) => r.success !== false);
      const anyFailed = Object.values(results).some((r) => r.success === false);
      const status = allSuccess ? 'success' : anyFailed ? 'failed' : 'partial';
      await this.erpRepo.updateSyncStatus(connectionId, { status });

      return { status, results };
    } finally {
      try {
        await leaseRepo.finishLease({ scope: lease.scope, leaseToken: lease.leaseToken });
      } catch (releaseError) {
        console.error('[ErpSync] Failed to finish sync lease:', releaseError);
      }
    }
  }

  /**
   * 同步单个实体
   */
  async _syncEntity(connection, entityType, direction) {
    const adapter = ErpAdapterFactory.create(connection);
    const stats = { pushed: 0, pulled: 0, failed: 0, conflicts: 0 };

    if (direction === 'push' || direction === 'bidirectional') {
      const pushResult = await this._pushEntities(connection, adapter, entityType);
      stats.pushed = pushResult.pushed;
      stats.failed += pushResult.failed;
    }

    if (direction === 'pull' || direction === 'bidirectional') {
      const pullResult = await this._pullEntities(connection, adapter, entityType);
      stats.pulled = pullResult.pulled;
      stats.failed += pullResult.failed;
      stats.conflicts = pullResult.conflicts;
    }

    return { success: true, stats };
  }

  /**
   * 推送本地数据到 ERP
   */
  async _pushEntities(connection, adapter, entityType) {
    const entities = await this._getLocalEntities(entityType);
    let pushed = 0;
    let failed = 0;

    // 批量预加载实体映射，消除循环内逐条 getMapping 的 N+1 查询
    let mappingByLocalId = null;
    if (entities.length > 0 && typeof this.erpRepo.getMappingsByLocalIds === 'function') {
      mappingByLocalId = await this.erpRepo.getMappingsByLocalIds(
        connection.id,
        entityType,
        entities.map((e) => e.id).filter(Boolean)
      );
    }

    for (const entity of entities) {
      // 审查发现 7：push 前查既有映射——已同步过的实体走更新，避免每次
      // 全量同步在对端 ERP 重复创建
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

        const savedMapping = await this.erpRepo.upsertMapping({
          connectionId: connection.id,
          entityType,
          localId: entity.id,
          erpId: result.erpId,
          erpCode: result.erpCode,
        });
        if (mappingByLocalId && savedMapping) {
          mappingByLocalId.set(String(entity.id), savedMapping);
        }

        await this.erpRepo.updateSyncLog(logId, {
          status: 'success',
          responsePayload: result.data,
        });
        pushed++;
      } catch (err) {
        console.error(`[ErpSync] push ${entityType} ${entity.id} failed:`, err.message);
        await this.erpRepo.updateSyncLog(logId, {
          status: 'failed',
          errorMessage: err.message,
        });
        failed++;
      }
    }

    return { pushed, failed };
  }

  /**
   * 从 ERP 拉取数据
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

      // 按页批量预加载远程 ERP 实体映射，消除 N+1
      let mappingByErpId = null;
      if (Array.isArray(items) && items.length > 0 && typeof this.erpRepo.getMappingsByErpIds === 'function') {
        const erpIds = items.map((item) => String(item.id || item.erp_id)).filter(Boolean);
        mappingByErpId = await this.erpRepo.getMappingsByErpIds(connection.id, entityType, erpIds);
      }

      for (const remoteEntity of items) {
        const erpId = String(remoteEntity.id || remoteEntity.erp_id);
        const logId = await this.erpRepo.createSyncLog({
          connectionId: connection.id,
          entityType,
          erpId,
          direction: 'pull',
          action: 'update',
          requestPayload: remoteEntity,
        });

        try {
          const existingMapping = mappingByErpId
            ? mappingByErpId.get(erpId) || null
            : await this.erpRepo.getMappingByErpId(connection.id, entityType, erpId);
          if (existingMapping) {
            // 已存在映射 -> 更新本地
            await this._updateLocalEntity(entityType, existingMapping.localId, remoteEntity);
            await this.erpRepo.updateSyncLog(logId, {
              status: 'success',
              entityId: existingMapping.localId,
            });
            pulled++;
          } else {
            // 新实体 -> 创建本地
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
            pulled++;
          }
        } catch (err) {
          if (err.message.includes('conflict')) {
            console.warn(`[ErpSync] pull ${entityType} ${erpId} conflict:`, err.message);
            await this.erpRepo.updateSyncLog(logId, {
              status: 'conflict',
              errorMessage: err.message,
            });
            conflicts++;
          } else {
            console.error(`[ErpSync] pull ${entityType} ${erpId} failed:`, err.message);
            await this.erpRepo.updateSyncLog(logId, {
              status: 'failed',
              errorMessage: err.message,
            });
            failed++;
          }
        }
      }
      page++;
    }

    if (hasMore) {
      truncated = true;
    }

    return { pulled, failed, conflicts, truncated };
  }

  /**
   * 处理 ERP webhook 回调
   * 当 ERP 系统数据变更时推送通知
   * 通过 HMAC-SHA256 签名验证请求合法性
   */
  async handleWebhook(connectionId, rawBody, signature) {
    const connection = await this._getConnectionWithSecrets(connectionId);
    if (!connection || !connection.enabled) {
      throw createWebhookError('连接不存在或已禁用', 404);
    }

    // 验证 HMAC-SHA256 签名
    const webhookSecret =
      connection.webhookSecret ||
      connection.config?.webhook_secret ||
      connection.config?.webhookSecret;
    if (!webhookSecret) {
      throw createWebhookError('连接未配置 webhook_secret，无法验证签名', 500);
    }
    if (!signature) {
      throw createWebhookError('缺少 X-Webhook-Signature 请求头', 401);
    }
    if (!(await this._verifyWebhookSignature(rawBody, webhookSecret, signature))) {
      throw createWebhookError('webhook 签名验证失败', 401);
    }

    let payload;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      throw new Error('webhook 请求体不是有效的 JSON');
    }

    const { entity_type, entity_id, action, data } = payload;
    if (!entity_type || !entity_id) {
      throw new Error('缺少必要字段: entity_type, entity_id');
    }

    // C-M3：webhook 事件去重——ERP 重发同一事件时直接幂等应答。
    // 事件键优先取 payload.event_id，缺失时用请求体哈希（同内容重发=同键）。
    // 生产装配必须注入 db（审查发现 3：旧实现静默跳过=去重失效，ERP 重发
    // 同一事件会重复落库）；缺失时告警而非无声降级。
    let dedupeEventId = null;
    if (!this.db || typeof this.db.prepare !== 'function') {
      console.warn('[ErpSync] webhook dedupe skipped: no db handle injected');
    } else {
      const eventKey =
        String(payload.event_id || '').trim() || (await hashSecret(`${connectionId}:${rawBody}`));
      const candidateId = crypto.randomUUID();
      const dedupeResult = await this.db
        .prepare(
          'INSERT OR IGNORE INTO erp_webhook_events (id, connection_id, event_key, created_at) VALUES (?, ?, ?, ?)'
        )
        .bind(candidateId, connectionId, eventKey, Date.now())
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
        const mapping = await this.erpRepo.getMappingByErpId(connection.id, entity_type, entity_id);
        if (mapping) {
          await this._deleteLocalEntity(entity_type, mapping.localId);
        }
        await this.erpRepo.updateSyncLog(logId, { status: 'success' });
      } else {
        const mapping = await this.erpRepo.getMappingByErpId(connection.id, entity_type, entity_id);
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
          await this.erpRepo.updateSyncLog(logId, { status: 'failed', errorMessage: err.message });
        } catch (logErr) {
          console.error('[ErpSync] Failed to update webhook sync log:', logErr);
        }
      }
      // 处理失败时释放去重占位，允许 ERP 重试投递不被静默吞掉
      if (dedupeEventId && this.db && typeof this.db.prepare === 'function') {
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
    return methods[entityType];
  }

  async _getLocalEntities(entityType) {
    // 审查发现 7：分页拉全——旧实现固定 limit=100/page=1，第 101 条起的
    // 商品静默不同步且无截断提示。逐页循环直到不满一页；上限 50 页
    //（5000 实体）防御异常数据集把同步拖死。
    // customer/order 的 listAll/listRecent 仓库方法未实现（条件守卫返回
    // 空数组），属模块既有状态，不在本次修复范围
    const limit = 100;
    const MAX_PAGES = 50;
    if (entityType === 'product') {
      if (!this.productRepo) throw new Error('productRepo 未注入，无法同步商品');
      const entities = [];
      for (let page = 1; page <= MAX_PAGES; page += 1) {
        const result = await this.productRepo.search(
          { limit, page, status: 'active' },
          { includeFilters: false }
        );
        const batch = Array.isArray(result?.items) ? result.items : result?.data || [];
        entities.push(...batch);
        if (batch.length < limit) break;
      }
      return entities;
    }
    if (entityType === 'customer') {
      if (!this.customerRepo) throw new Error('customerRepo 未注入，无法同步客户');
      return this.customerRepo.listAll ? await this.customerRepo.listAll({ limit }) : [];
    }
    if (entityType === 'order') {
      if (!this.orderRepo) throw new Error('orderRepo 未注入，无法同步订单');
      return this.orderRepo.listRecent ? await this.orderRepo.listRecent(limit) : [];
    }
    return [];
  }

  async _createLocalEntity(entityType, _data) {
    // 根据实体类型创建本地记录
    // 实际实现取决于各 Repository 的接口
    throw new Error(`创建本地 ${entityType} 需要具体实现`);
  }

  async _updateLocalEntity(entityType, localId, _data) {
    throw new Error(`更新本地 ${entityType} (ID: ${localId}) 需要具体实现`);
  }

  async _deleteLocalEntity(entityType, localId) {
    throw new Error(`删除本地 ${entityType} (ID: ${localId}) 需要具体实现`);
  }

  /**
   * 计算 HMAC-SHA256 原始字节
   */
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

  /**
   * 计算 HMAC-SHA256（hex 编码）
   */
  async _computeHmacHex(message, secret) {
    return bytesToHex(await this._computeHmacBytes(message, secret));
  }

  /**
   * 计算 HMAC-SHA256（base64 编码）
   */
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

  /**
   * 常数时间字符串比较（防止时序攻击）
   */
  _timingSafeEqual(a, b) {
    return timingSafeCompare(a, b);
  }
}
