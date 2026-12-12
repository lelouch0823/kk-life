/**
 * @fileoverview 冗余存储管理器 - 管理多存储同步和镜像 (D1 版本)
 * @module storage/redundancy
 */

import { getStorageProvider } from './index.js';
import { SmartRouter } from './router.js';

/**
 * 冗余存储管理器
 */
export class RedundancyManager {
  /**
   * @param {Object} env - 环境变量
   * @param {ExecutionContext} [context] - Workers 执行上下文 (用于 waitUntil)
   */
  constructor(env, context = null) {
    this.env = env;
    this.context = context;
    this.router = new SmartRouter(env);
  }

  /**
   * 上传文件（包含冗余处理）
   * @param {File|Blob} file - 上传的文件
   * @param {Object} options - 上传选项
   * @returns {Promise<Object>} 上传结果
   */
  async upload(file, options) {
    // 1. 选择主存储
    const primaryProviderName = this.router.selectStorage(file);
    const primaryProvider = getStorageProvider(this.env, primaryProviderName);

    if (!primaryProvider) {
      throw new Error(`Storage provider '${primaryProviderName}' not found`);
    }

    // 2. 上传到主存储
    let result;
    try {
      result = await primaryProvider.upload(file, options);
      if (!result.success) {
        throw new Error(result.error || 'Upload failed');
      }
    } catch (error) {
      console.error(`Upload to primary storage (${primaryProviderName}) failed:`, error);
      throw error;
    }

    // 3. 处理镜像上传
    const mirrors = this.router.getMirrors();
    const secondaryMirrors = mirrors.filter((m) => m !== primaryProviderName);

    if (secondaryMirrors.length > 0) {
      const storageMetadata = {
        primary: primaryProviderName,
        primaryId: result.fileId,
        mirrors: [],
      };

      // 如果结果中已有 metadata，合并它
      if (result.metadata) {
        result.metadata.storage = storageMetadata;
      } else {
        result.metadata = { storage: storageMetadata };
      }

      // 镜像上传始终异步执行，不阻塞主上传响应
      // storage_mirrors.file_id 引用 files(id) 外键：优先使用调用方传入的数据库 dbFileId/fileId
      const mirrorFileId = options?.dbFileId || options?.fileId || result.fileId;
      this._mirrorAsync(file, options, secondaryMirrors, mirrorFileId, storageMetadata);
    } else {
      // 即使没有镜像，也记录主存储信息
      if (!result.metadata) result.metadata = {};
      result.metadata.storage = {
        primary: primaryProviderName,
        primaryId: result.fileId,
      };
    }

    return result;
  }

  /**
   * 异步镜像上传（后台处理，SOTA: 并发执行）
   * @private
   */
  _mirrorAsync(file, options, mirrors, primaryFileId, _storageInfo) {
    // 后台镜像任务 - 使用 Promise.all 并发执行所有镜像
    const mirrorTask = async () => {
      await Promise.all(
        mirrors.map(async (mirrorName) => {
          try {
            const provider = getStorageProvider(this.env, mirrorName);
            const result = await provider.upload(file, options);

            // 更新 D1 中的镜像状态
            if (result.success && this.env.DB) {
              await this._updateMirrorStatus(primaryFileId, mirrorName, result.fileId, 'synced');
            }
          } catch (error) {
            console.error(`Async mirror to ${mirrorName} failed:`, error);
            if (this.env.DB) {
              await this._updateMirrorStatus(
                primaryFileId,
                mirrorName,
                null,
                'failed',
                error.message
              );
            }
          }
        })
      );
    };

    // 使用 context.waitUntil 确保后台任务完成（带 try/catch + .catch() 兜底）
    const guardedMirrorTask = Promise.resolve(mirrorTask()).catch((err) => {
      console.error('Mirror task failed:', err);
    });
    let scheduled = false;
    try {
      if (this.context && typeof this.context.waitUntil === 'function') {
        this.context.waitUntil(guardedMirrorTask);
        scheduled = true;
      }
    } catch {
      // context.waitUntil 不可用时降级记录警告
    }
    if (!scheduled) {
      // 如果没有 context (如测试环境)，则不等待但捕获错误
      console.warn(
        'RedundancyManager: No context provided for async mirror, task may be cancelled.'
      );
    }
  }

  /**
   * 更新 D1 中的镜像状态（使用 ON CONFLICT DO UPDATE 避免 INSERT OR REPLACE 的删除再插副作用）
   * @private
   */
  async _updateMirrorStatus(fileId, mirrorProvider, mirrorId, status, error = null) {
    if (!this.env.DB || !fileId || !mirrorProvider) {
      return;
    }

    try {
      const now = Date.now();

      await this.env.DB.prepare(
        `
                INSERT INTO storage_mirrors (file_id, provider, provider_file_id, status, error, synced_at)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(file_id, provider) DO UPDATE SET
                  provider_file_id = excluded.provider_file_id,
                  status = excluded.status,
                  error = excluded.error,
                  synced_at = excluded.synced_at
            `
      )
        .bind(fileId, mirrorProvider, mirrorId, status, error, now)
        .run();
    } catch (err) {
      console.error('Failed to update mirror status:', err);
    }
  }

  /**
   * 获取文件的镜像状态
   */
  async getMirrorStatus(fileId) {
    if (!this.env.DB) {
      return [];
    }

    try {
      const { results } = await this.env.DB.prepare(
        'SELECT * FROM storage_mirrors WHERE file_id = ?'
      )
        .bind(fileId)
        .all();

      return results.map((row) => ({
        provider: row.provider,
        id: row.provider_file_id,
        status: row.status,
        error: row.error,
        syncedAt: row.synced_at,
      }));
    } catch (err) {
      console.error('Failed to get mirror status:', err);
      return [];
    }
  }
}

/**
 * 获取带回退的文件
 * @param {Object} env - 环境变量
 * @param {string} fileId - 文件 ID
 * @param {Request} request - 原始请求
 * @param {Object} metadata - 文件元数据
 * @returns {Promise<Response>}
 */
export async function getFileWithFallback(env, fileId, request, metadata) {
  const { getFallbackChain } = await import('./router.js');

  // 如果未启用回退，使用默认提供者
  if (env.STORAGE_FALLBACK_ENABLED === 'false') {
    const provider = getStorageProvider(env);
    return provider.getFile(fileId, request);
  }

  // 从 D1 获取镜像信息
  let mirrors = [];
  if (env.DB) {
    const { results } = await env.DB.prepare(
      'SELECT * FROM storage_mirrors WHERE file_id = ? AND status = ?'
    )
      .bind(fileId, 'synced')
      .all();
    mirrors = results;
  }

  const chain = getFallbackChain(env, metadata);
  const timeout = parseInt(env.STORAGE_FALLBACK_TIMEOUT || '3000', 10);

  // 构建 provider 列表及其对应的 fileId
  const providers = chain.map((providerName) => {
    let targetFileId = fileId;
    if (metadata?.storage) {
      if (metadata.storage.primary === providerName) {
        targetFileId = metadata.storage.primaryId || fileId;
      } else {
        const mirror = mirrors.find((m) => m.provider === providerName);
        if (mirror?.provider_file_id) {
          targetFileId = mirror.provider_file_id;
        }
      }
    }
    return { name: providerName, fileId: targetFileId };
  });

  // 竞速策略：主存储超时后，同时请求镜像竞速
  if (providers.length === 0) {
    return new Response('File not found in any storage', { status: 404 });
  }

  // 1. 尝试主存储
  const primary = providers[0];
  try {
    const provider = getStorageProvider(env, primary.name);
    if (provider) {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeout);
      try {
        const response = await provider.getFile(primary.fileId, request, controller.signal);
        if (response?.ok) return response;
        await response?.body?.cancel?.().catch(() => {});
      } finally {
        clearTimeout(timeoutId);
      }
    }
  } catch (error) {
    console.warn(`Fallback: ${primary.name} failed for ${fileId}:`, error.message);
  }

  // 2. 主存储失败/超时，同时请求所有镜像竞速；首个胜出后立即中断并释放所有败者连接/响应体（§4.1.6）
  if (providers.length > 1) {
    const rest = providers.slice(1);
    const controllers = rest.map(() => new AbortController());
    const timeoutId = setTimeout(() => {
      for (const ctrl of controllers) {
        ctrl.abort();
      }
    }, timeout);

    let winnerIndex = -1;
    try {
      const restPromises = rest.map((r, index) => {
        const p = getStorageProvider(env, r.name);
        if (!p) return Promise.reject(new Error('No provider'));
        return p.getFile(r.fileId, request, controllers[index].signal).then(async (res) => {
          if (res?.ok) {
            if (winnerIndex === -1) {
              winnerIndex = index;
              return { index, response: res };
            }
            // 已有胜出者，释放迟到成功响应体防止占用 Workers 出站连接
            await res.body?.cancel?.().catch(() => {});
            throw new Error('Lost race');
          }
          await res?.body?.cancel?.().catch(() => {});
          throw new Error('Not OK');
        });
      });

      // 使用 Promise.any：首个成功镜像胜出，避免某个快速失败的镜像提前打断其他健康镜像
      const winner = await Promise.any(restPromises);
      // 立即中止所有败者请求，避免耗尽 Workers 并发出站连接槽位
      controllers.forEach((ctrl, idx) => {
        if (idx !== winner.index) {
          ctrl.abort();
        }
      });
      if (winner?.response?.ok) return winner.response;
    } catch {
      // 所有镜像都失败，中止可能残留的在途请求
      controllers.forEach((ctrl) => ctrl.abort());
    } finally {
      clearTimeout(timeoutId);
    }
  }

  return new Response('File not found in any storage', { status: 404 });
}
