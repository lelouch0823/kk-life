/**
 * Blob (CAS) 工具函数
 * 用于管理 Content-Addressable Storage 的引用计数和去重
 */

import { now } from './id.js';

/**
 * 检查 blob 是否存在
 * @param {Object} env - Cloudflare 环境
 * @param {string} hash - SHA-256 哈希
 * @returns {Promise<Object|null>} blob 信息或 null
 */
export async function getBlobByHash(env, hash) {
  if (!hash) return null;
  return await env.DB.prepare(
    'SELECT content_hash, size, mime_type, ref_count, gc_eligible_at FROM blobs WHERE content_hash = ?'
  )
    .bind(hash)
    .first();
}

/**
 * 创建新的 blob 记录
 * @param {Object} env - Cloudflare 环境
 * @param {string} hash - SHA-256 哈希
 * @param {number} size - 文件大小
 * @param {string} mimeType - MIME 类型
 */
export async function createBlob(env, hash, size, mimeType) {
  if (!hash) return false;
  const timestamp = now();
  // C-R8（C-F9）：并发上传同内容时 INSERT 撞主键会让后到者 500——
  // ON CONFLICT DO NOTHING 幂等化，由调用方按 inserted 布尔决定是否
  // increment（新行的 ref_count=1 已含首个文件，冲突行需 increment 补本次）
  const result = await env.DB.prepare(
    `
        INSERT INTO blobs (content_hash, size, mime_type, ref_count, created_at, gc_eligible_at)
        VALUES (?, ?, ?, 1, ?, NULL)
        ON CONFLICT(content_hash) DO NOTHING
    `
  )
    .bind(hash, size, mimeType, timestamp)
    .run();
  return Number(result?.meta?.changes || 0) === 1;
}

/**
 * 增加 blob 引用计数并原子清空延迟 GC 标记。
 *
 * @param {Object} env - Cloudflare 环境
 * @param {string} hash - SHA-256 哈希
 * @returns {Promise<boolean>} 是否成功认领（blob 行仍存在）。false 表示
 *   行已被并发延迟 GC 清理删除——调用方必须放弃秒传、走完整上传兜底，否则新建的
 *   files 记录会指向已删除的 R2 对象（静默丢数据，审查 B4）
 */
export async function incrementRefCount(env, hash) {
  if (!hash) return false;
  const result = await env.DB.prepare(
    'UPDATE blobs SET ref_count = ref_count + 1, gc_eligible_at = NULL WHERE content_hash = ?'
  )
    .bind(hash)
    .run();
  return Number(result?.meta?.changes || 0) === 1;
}

/**
 * 减少 blob 引用计数；当引用归零时标记延迟 GC 时间戳（不再内联删行和删 R2）。
 *
 * 延迟 GC 契约（消除 CAS 并发上传 ABA 误删活跃 R2 对象）：
 * - 归零时不立即内联 `DELETE FROM blobs` + `R2.delete(hash)`，避免 T1 删行、T2 并发同哈希上传
 *   重新写入 R2 并建新行、T3 迟到的 `R2.delete(hash)` 误删新上传的活跃对象；
 * - 改为原子设置 `gc_eligible_at = now()`（`WHERE ref_count <= 0 AND gc_eligible_at IS NULL`），
 *   保留行作为状态锁；
 * - 若宽限期内有新上传复命中同一哈希，`incrementRefCount` 原子执行 `ref_count + 1, gc_eligible_at = NULL`
 *   即可安全复活对象；
 * - 宽限期过后由定时任务 `cron/outbox.js` 凭 `ref_count <= 0 AND gc_eligible_at <= cutoff`
 *   二次条件认领删除 `blobs` 行与 R2 对象。
 *
 * @param {Object} env - Cloudflare 环境
 * @param {string} hash - SHA-256 哈希
 * @returns {Promise<boolean>} 是否将 blob 标记为待延迟 GC
 */
export async function decrementRefCount(env, hash) {
  if (!hash) return false;

  // 原子减少引用计数（AND ref_count > 0 防止重复扣减把计数压成负数）
  const updateStmt = env.DB.prepare(
    'UPDATE blobs SET ref_count = ref_count - 1 WHERE content_hash = ? AND ref_count > 0'
  ).bind(hash);

  const selectStmt = env.DB.prepare(
    'SELECT ref_count FROM blobs WHERE content_hash = ?'
  ).bind(hash);

  // 使用 batch 保证原子性
  const [, selectResult] = await env.DB.batch([updateStmt, selectStmt]);
  const blob = selectResult?.results?.[0];

  // 如果不存在（可能已被延迟 GC 清理删除），直接返回
  if (!blob) return false;

  if (Number(blob.ref_count) <= 0) {
    const timestamp = now();
    // 原子写入延迟 GC 资格时刻：若在 batch 与本句之间被并发上传复活（ref_count > 0），
    // WHERE ref_count <= 0 命中 0 行，绝不误标活跃 blob
    const markResult = await env.DB.prepare(
      'UPDATE blobs SET gc_eligible_at = ? WHERE content_hash = ? AND ref_count <= 0 AND gc_eligible_at IS NULL'
    )
      .bind(timestamp, hash)
      .run();
    return Number(markResult?.meta?.changes || 0) === 1;
  }

  return false;
}

/**
 * 创建文件引用（虚拟目录条目）
 * @param {Object} env - Cloudflare 环境
 * @param {Object} options - 文件选项
 * @param {string} options.id - 文件 ID
 * @param {string} options.hash - 内容哈希
 * @param {string} options.name - 文件名
 * @param {string} options.folderId - 文件夹 ID
 * @param {string} options.mimeType - MIME 类型
 * @param {number} options.size - 文件大小
 */
export async function createFileReference(env, options) {
  const { id, hash, name, folderId, mimeType, size } = options;
  const timestamp = now();

  await env.DB.prepare(
    `
        INSERT INTO files (id, name, storage_key, original_name, mime_type, size, folder_id, content_hash, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `
  )
    .bind(id, name, hash, name, mimeType, size, folderId, hash, timestamp, timestamp)
    .run();
}

/**
 * 上传到 R2 并创建 blob 记录
 * @param {Object} env - Cloudflare 环境
 * @param {string} hash - 内容哈希（作为 R2 key）
 * @param {ReadableStream} stream - 文件流
 * @param {string} mimeType - MIME 类型
 * @param {number} size - 文件大小
 */
export async function uploadToBlobStorage(env, hash, stream, mimeType, size) {
  // 上传到 R2，使用哈希作为 key
  await env.R2_BUCKET.put(hash, stream, {
    httpMetadata: { contentType: mimeType },
  });

  // 创建 blob 记录；若并发撞主键则补增引用计数并校验认领结果（防止静默丢失引用）
  const inserted = await createBlob(env, hash, size, mimeType);
  if (!inserted) {
    const claimed = await incrementRefCount(env, hash);
    if (!claimed) {
      const reinserted = await createBlob(env, hash, size, mimeType);
      if (!reinserted) {
        const reclaimed = await incrementRefCount(env, hash);
        if (!reclaimed) {
          throw new Error(`Failed to claim CAS blob reference for ${hash}`);
        }
      }
    }
  }
}
