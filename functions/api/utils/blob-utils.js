/**
 * Blob (CAS) 工具函数
 * 用于管理 Content-Addressable Storage 的引用计数、去重与两阶段墓碑锁 GC。
 * 全部数据库操作收敛委托至 BlobRepository（单一真源）。
 */

import { BlobRepository } from '../../repositories/BlobRepository.js';
import { now } from './id.js';

function createBlobRepo(env) {
  return new BlobRepository(env.DB, { now });
}

/**
 * 检查 blob 是否存在
 * @param {Object} env - Cloudflare 环境
 * @param {string} hash - SHA-256 哈希
 * @returns {Promise<Object|null>} blob 信息或 null
 */
export async function getBlobByHash(env, hash) {
  if (!hash) return null;
  return createBlobRepo(env).findByHash(hash);
}

/**
 * 创建新的 blob 记录
 * @param {Object} env - Cloudflare 环境
 * @param {string} hash - SHA-256 哈希
 * @param {number} size - 文件大小
 * @param {string} mimeType - MIME 类型
 * @param {{ storageKey?: string|null }} [options]
 * @returns {Promise<boolean>}
 */
export async function createBlob(env, hash, size, mimeType, options = {}) {
  if (!hash) return false;
  const { inserted } = await createBlobRepo(env).create(hash, size, mimeType, options);
  return inserted;
}

/**
 * 增加 blob 引用计数并原子恢复活跃状态（仅允许 gc_state != 'deleting'）。
 *
 * @param {Object} env - Cloudflare 环境
 * @param {string} hash - SHA-256 哈希
 * @returns {Promise<boolean>} 是否成功认领（blob 行仍活跃）
 */
export async function incrementRefCount(env, hash) {
  if (!hash) return false;
  return createBlobRepo(env).incrementRefCount(hash);
}

/**
 * 减少 blob 引用计数；当引用归零时标记 pending_gc 与延迟 GC 时间戳（不再内联删行和删 R2）。
 *
 * @param {Object} env - Cloudflare 环境
 * @param {string} hash - SHA-256 哈希
 * @param {{ graceMs?: number }} [options]
 * @returns {Promise<boolean>} 是否将 blob 标记为待延迟 GC
 */
export async function decrementRefCount(env, hash, options = {}) {
  if (!hash) return false;
  const { markedForGc } = await createBlobRepo(env).decrementRefCountWithStatus(hash, options);
  return markedForGc;
}

/**
 * 阶段一：认领到期可清理的 CAS blob（gc_state = 'deleting' + 租约令牌）
 */
export async function claimBlobsForGc(env, options = {}) {
  return createBlobRepo(env).claimBlobsForGc(options);
}

/**
 * 阶段二：凭租约令牌终结已删 R2 对象的 blob 元数据
 */
export async function completeBlobGc(env, contentHash, gcToken) {
  return createBlobRepo(env).completeBlobGc(contentHash, gcToken);
}

/**
 * R2 删除失败时归还 GC 租约至 pending_gc
 */
export async function releaseBlobGcLease(env, contentHash, gcToken) {
  return createBlobRepo(env).releaseBlobGcLease(contentHash, gcToken);
}

/**
 * 用新不可变物理键原子替换处于 deleting 状态的 blob 行
 */
export async function replaceDeletingBlobWithNewPhysicalKey(env, options) {
  return createBlobRepo(env).replaceDeletingBlobWithNewPhysicalKey(options);
}

/**
 * 创建文件引用（虚拟目录条目）
 * @param {Object} env - Cloudflare 环境
 * @param {Object} options - 文件选项
 * @param {string} options.id - 文件 ID
 * @param {string} options.hash - 内容哈希
 * @param {string} [options.storageKey] - 实际 R2 物理键（默认回退 hash）
 * @param {string} options.name - 文件名
 * @param {string} options.folderId - 文件夹 ID
 * @param {string} options.mimeType - MIME 类型
 * @param {number} options.size - 文件大小
 */
export async function createFileReference(env, options) {
  const { id, hash, storageKey, name, folderId, mimeType, size } = options;
  const effectiveStorageKey = String(storageKey || '').trim() || hash;
  const timestamp = now();

  await env.DB.prepare(
    `
        INSERT INTO files (id, name, storage_key, original_name, mime_type, size, folder_id, content_hash, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `
  )
    .bind(
      id,
      name,
      effectiveStorageKey,
      name,
      mimeType,
      size,
      folderId,
      hash,
      timestamp,
      timestamp
    )
    .run();
}

/**
 * 上传到 R2 并创建/认领 blob 记录。
 * 若检测到同哈希行正处于 deleting 墓碑锁，自动分配不可变物理键 `cas/<hash>/<uuid>`，
 * 避免覆盖正在被 GC 删除的旧 R2 物理对象。
 *
 * @param {Object} env - Cloudflare 环境
 * @param {string} hash - 内容哈希
 * @param {ReadableStream|Uint8Array|string} stream - 文件内容
 * @param {string} mimeType - MIME 类型
 * @param {number} size - 文件大小
 * @returns {Promise<{ storageKey: string }>}
 */
export async function uploadToBlobStorage(env, hash, stream, mimeType, size) {
  const repo = createBlobRepo(env);
  const existing = typeof env?.DB?.prepare === 'function' ? await repo.findByHash(hash) : null;

  if (existing?.gc_state === 'deleting') {
    const freshStorageKey = `cas/${hash}/${crypto.randomUUID()}`;
    await env.R2_BUCKET.put(freshStorageKey, stream, {
      httpMetadata: { contentType: mimeType },
    });

    const replaced = await repo.replaceDeletingBlobWithNewPhysicalKey({
      contentHash: hash,
      storageKey: freshStorageKey,
      size,
      mimeType,
    });
    if (replaced) {
      return { storageKey: freshStorageKey };
    }

    // GC 刚在 R2 上传期间完成了 DELETE：尝试用新物理键重新建行或认领并发写入行
    const { inserted } = await repo.create(hash, size, mimeType, { storageKey: freshStorageKey });
    if (inserted) {
      return { storageKey: freshStorageKey };
    }
    const claimed = await repo.incrementRefCount(hash);
    if (claimed) {
      const active = await repo.findByHash(hash);
      return { storageKey: active?.storage_key || hash };
    }
    throw new Error(`Failed to claim CAS blob reference for ${hash}`);
  }

  // 常规路径：使用哈希作为初始 R2 key
  await env.R2_BUCKET.put(hash, stream, {
    httpMetadata: { contentType: mimeType },
  });

  // 创建 blob 记录；若并发撞主键则补增引用计数并校验认领结果（防止静默丢失引用）
  const inserted = await createBlob(env, hash, size, mimeType, { storageKey: hash });
  if (!inserted) {
    const claimed = await incrementRefCount(env, hash);
    if (!claimed) {
      const reinserted = await createBlob(env, hash, size, mimeType, { storageKey: hash });
      if (!reinserted) {
        const reclaimed = await incrementRefCount(env, hash);
        if (!reclaimed) {
          throw new Error(`Failed to claim CAS blob reference for ${hash}`);
        }
      }
    }
  }

  return { storageKey: hash };
}
