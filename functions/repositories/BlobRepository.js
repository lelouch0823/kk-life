/**
 * Blob 仓库 (Blob Repository)
 * ===================================
 *
 * 负责 Content-Addressable Storage (blobs) 表的数据库操作。
 * 管理 blob 引用计数和去重逻辑。
 */

export class BlobRepository {
  /**
   * 构造函数
   * @param {D1Database} db - Cloudflare D1 数据库实例
   * @param {Object} [deps] - 依赖注入
   * @param {Function} [deps.now] - 时间戳函数，默认 Date.now
   */
  constructor(db, deps = {}) {
    this.db = db;
    this.now = deps.now || Date.now;
  }

  /**
   * 根据哈希查询 blob 记录
   * @param {string} hash - SHA-256 哈希
   * @returns {Promise<Object|null>}
   */
  async findByHash(hash) {
    if (!hash) return null;
    return await this.db
      .prepare(
        'SELECT content_hash, size, mime_type, ref_count, gc_eligible_at FROM blobs WHERE content_hash = ?'
      )
      .bind(hash)
      .first();
  }

  /**
   * 幂等创建新的 blob 记录（并发同内容上传撞主键时 ON CONFLICT DO NOTHING）
   * @param {string} hash - SHA-256 哈希
   * @param {number} size - 文件大小
   * @param {string} mimeType - MIME 类型
   * @returns {Promise<{ id: string, inserted: boolean }>}
   */
  async create(hash, size, mimeType) {
    const timestamp = this.now();
    const result = await this.db
      .prepare(
        `INSERT INTO blobs (content_hash, size, mime_type, ref_count, created_at, gc_eligible_at)
         VALUES (?, ?, ?, 1, ?, NULL)
         ON CONFLICT(content_hash) DO NOTHING`
      )
      .bind(hash, size, mimeType, timestamp)
      .run();

    return { id: hash, inserted: Number(result?.meta?.changes || 0) === 1 };
  }

  /**
   * 增加 blob 引用计数并清除延迟 GC 标记（返回是否成功认领活跃行）
   * @param {string} hash - SHA-256 哈希
   * @returns {Promise<boolean>}
   */
  async incrementRefCount(hash) {
    if (!hash) return false;
    const result = await this.db
      .prepare(
        'UPDATE blobs SET ref_count = ref_count + 1, gc_eligible_at = NULL WHERE content_hash = ?'
      )
      .bind(hash)
      .run();
    return Number(result?.meta?.changes || 0) === 1;
  }

  /**
   * 原子减少引用计数（防负值）并在归零时标记延迟 GC 时间戳，返回更新后的引用计数
   * 使用 D1 batch 保证原子性，避免 TOCTOU 竞态
   * @param {string} hash - SHA-256 哈希
   * @returns {Promise<Object|null>} 更新后的 blob 记录，不存在则返回 null
   */
  async decrementRefCount(hash) {
    if (!hash) return null;
    const updateStmt = this.db
      .prepare('UPDATE blobs SET ref_count = ref_count - 1 WHERE content_hash = ? AND ref_count > 0')
      .bind(hash);

    const selectStmt = this.db
      .prepare('SELECT ref_count FROM blobs WHERE content_hash = ?')
      .bind(hash);

    const [, selectResult] = await this.db.batch([updateStmt, selectStmt]);
    const row = selectResult?.results?.[0] || null;
    if (row && Number(row.ref_count) <= 0) {
      await this.db
        .prepare(
          'UPDATE blobs SET gc_eligible_at = ? WHERE content_hash = ? AND ref_count <= 0 AND gc_eligible_at IS NULL'
        )
        .bind(this.now(), hash)
        .run();
    }
    return row;
  }

  /**
   * 条件认领删除引用计数为 0 的 blob 记录（可选要求 gc_eligible_at 超过宽限期）
   * @param {string} hash - SHA-256 哈希
   * @param {{ gcBefore?: number|null }} [options]
   * @returns {Promise<boolean>} 是否成功认领删除
   */
  async deleteByHashIfUnreferenced(hash, { gcBefore = null } = {}) {
    if (!hash) return false;
    if (gcBefore !== null && gcBefore !== undefined) {
      const result = await this.db
        .prepare(
          'DELETE FROM blobs WHERE content_hash = ? AND ref_count <= 0 AND gc_eligible_at IS NOT NULL AND gc_eligible_at <= ?'
        )
        .bind(hash, gcBefore)
        .run();
      return Number(result?.meta?.changes || 0) === 1;
    }
    const result = await this.db
      .prepare('DELETE FROM blobs WHERE content_hash = ? AND ref_count <= 0')
      .bind(hash)
      .run();
    return Number(result?.meta?.changes || 0) === 1;
  }
}
