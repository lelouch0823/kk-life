/**
 * Blob (CAS) 工具函数
 * 用于管理 Content-Addressable Storage 的引用计数、去重与两阶段墓碑锁 GC。
 * 全部数据库操作收敛委托至 BlobRepository（单一真源）。
 */

import { BlobRepository } from '../../repositories/BlobRepository.js';
import { now } from './id.js';

const MAX_CAS_CLAIM_ATTEMPTS = 3;

function createBlobRepo(env) {
  return new BlobRepository(env.DB, { now });
}

/**
 * 构造 CAS 不可变物理对象键：`cas/<contentHash>/<uuid>`。
 * 全站 R2 写入一律使用不可变键，杜绝覆写裸 `contentHash` 导致并发 GC ABA 误删。
 *
 * @param {string} hash
 * @returns {string}
 */
export function buildImmutableBlobStorageKey(hash) {
  return `cas/${hash}/${crypto.randomUUID()}`;
}

async function cleanupOrphanR2Object(env, orphanKey) {
  if (!orphanKey || !env?.R2_BUCKET || typeof env.R2_BUCKET.delete !== 'function') {
    return;
  }
  try {
    await env.R2_BUCKET.delete(orphanKey);
  } catch (cleanupErr) {
    console.warn(
      '[CAS] Failed to cleanup orphan immutable R2 object:',
      orphanKey,
      cleanupErr?.message || cleanupErr
    );
  }
}

async function cancelUnconsumedStream(body) {
  if (
    body &&
    typeof body === 'object' &&
    typeof body.cancel === 'function' &&
    body.locked !== true
  ) {
    try {
      await body.cancel();
    } catch {
      // ignore stream cancel errors
    }
  }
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
 * 原子认领活跃（非 deleting）blob 并同步返回真实物理键与元数据（UPDATE ... RETURNING）。
 *
 * @param {Object} env - Cloudflare 环境
 * @param {string} hash - SHA-256 哈希
 * @returns {Promise<Object|null>}
 */
export async function claimActiveBlobReturning(env, hash) {
  if (!hash) return null;
  return createBlobRepo(env).claimActiveBlobReturning(hash);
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
 * 全站唯一 CAS 写入状态机（`storeFile`、`uploadToBlobStorage` 共享）：
 * 1. 先执行单条 SQL `UPDATE ... RETURNING` 原子认领活跃 blob，命中直接秒传复用其真实活跃 `storage_key`（零 Read-Then-Increment ABA）；
 * 2. 未命中则分配全局不可变物理键 `cas/<hash>/<uuid>` 写入 R2（彻底废除可覆写裸 `contentHash` 键）；
 * 3. 有限轮次竞争建行 / 替换 `deleting` 墓碑 / 重新原子认领；若败北给并发胜出者或最终失败，立即补偿删除本次孤儿 `freshKey`。
 *
 * @param {Object} env - Cloudflare 环境
 * @param {{ hash: string, body: ReadableStream|Uint8Array|ArrayBuffer|File|string, mimeType: string, size: number, tryClaimFirst?: boolean }} options
 * @returns {Promise<{ storageKey: string, size: number, mimeType: string, instantUpload: boolean, claimedBlobRef: boolean }>}
 */
export async function claimOrUploadCasBlob(
  env,
  { hash, body, mimeType, size, tryClaimFirst = true }
) {
  const normalizedHash = String(hash || '').trim();
  if (!normalizedHash) {
    throw new Error('CAS blob hash is required');
  }

  const canUseDb = typeof env?.DB?.prepare === 'function';
  const repo = canUseDb ? createBlobRepo(env) : null;

  if (tryClaimFirst && repo) {
    const claimed = await repo.claimActiveBlobReturning(normalizedHash);
    if (claimed) {
      await cancelUnconsumedStream(body);
      return {
        storageKey: claimed.storage_key || normalizedHash,
        size: Number(claimed.size ?? size) || 0,
        mimeType: claimed.mime_type || mimeType,
        instantUpload: true,
        claimedBlobRef: true,
      };
    }
  }

  const freshKey = buildImmutableBlobStorageKey(normalizedHash);
  await env.R2_BUCKET.put(freshKey, body, {
    httpMetadata: { contentType: mimeType },
  });

  if (!repo) {
    return {
      storageKey: freshKey,
      size: Number(size) || 0,
      mimeType,
      instantUpload: false,
      claimedBlobRef: false,
    };
  }

  let claimedResult = null;
  try {
    for (let attempt = 0; attempt < MAX_CAS_CLAIM_ATTEMPTS; attempt += 1) {
      const { inserted } = await repo.create(normalizedHash, size, mimeType, {
        storageKey: freshKey,
      });
      if (inserted) {
        claimedResult = {
          storageKey: freshKey,
          size: Number(size) || 0,
          mimeType,
          instantUpload: false,
          claimedBlobRef: true,
        };
        return claimedResult;
      }

      const replaced = await repo.replaceDeletingBlobWithNewPhysicalKey({
        contentHash: normalizedHash,
        storageKey: freshKey,
        size,
        mimeType,
      });
      if (replaced) {
        claimedResult = {
          storageKey: freshKey,
          size: Number(size) || 0,
          mimeType,
          instantUpload: false,
          claimedBlobRef: true,
        };
        return claimedResult;
      }

      const reclaimed = await repo.claimActiveBlobReturning(normalizedHash);
      if (reclaimed) {
        const winningKey = reclaimed.storage_key || normalizedHash;
        if (winningKey !== freshKey) {
          await cleanupOrphanR2Object(env, freshKey);
        }
        claimedResult = {
          storageKey: winningKey,
          size: Number(reclaimed.size ?? size) || 0,
          mimeType: reclaimed.mime_type || mimeType,
          instantUpload: false,
          claimedBlobRef: true,
        };
        return claimedResult;
      }
    }

    throw new Error(`Failed to claim CAS blob reference for ${normalizedHash}`);
  } catch (err) {
    if (!claimedResult) {
      await cleanupOrphanR2Object(env, freshKey);
    }
    throw err;
  }
}

/**
 * 上传到 R2 并创建/认领 blob 记录（统一委托 `claimOrUploadCasBlob`）。
 * 始终使用不可变物理键 `cas/<hash>/<uuid>`，且在竞争败北时自动清理本次孤儿键。
 *
 * @param {Object} env - Cloudflare 环境
 * @param {string} hash - 内容哈希
 * @param {ReadableStream|Uint8Array|string} stream - 文件内容
 * @param {string} mimeType - MIME 类型
 * @param {number} size - 文件大小
 * @returns {Promise<{ storageKey: string }>}
 */
export async function uploadToBlobStorage(env, hash, stream, mimeType, size) {
  const result = await claimOrUploadCasBlob(env, {
    hash,
    body: stream,
    mimeType,
    size,
    tryClaimFirst: true,
  });
  return { storageKey: result.storageKey };
}
