/**
 * Blob 仓库 (Blob Repository)
 * ===================================
 *
 * 负责 Content-Addressable Storage (blobs) 表的数据库操作。
 * 支持 0123_ 两阶段墓碑锁（active -> pending_gc -> deleting）与不可变物理键 storage_key，
 * 彻底消除 CAS 延迟 GC 与并发同内容上传之间的 ABA 误删竞态。
 */

const DEFAULT_GC_LEASE_MS = 60_000;
const MAX_GC_CLAIM_LIMIT = 100;

export class BlobRepository {
  /**
   * 构造函数
   * @param {D1Database} db - Cloudflare D1 数据库实例
   * @param {Object} [deps] - 依赖注入
   * @param {Function} [deps.now] - 时间戳函数，默认 Date.now
   * @param {Function} [deps.uuid] - UUID 生成器，默认 crypto.randomUUID
   */
  constructor(db, deps = {}) {
    this.db = db;
    this.now = deps.now || Date.now;
    this.uuid = deps.uuid || (() => crypto.randomUUID());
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
        `SELECT content_hash, size, mime_type, ref_count, gc_eligible_at,
                storage_key, gc_state, gc_lease_until, gc_token
         FROM blobs
         WHERE content_hash = ?`
      )
      .bind(hash)
      .first();
  }

  /**
   * 幂等创建新的 blob 记录（并发同内容上传撞主键时 ON CONFLICT DO NOTHING）
   * @param {string} hash - SHA-256 哈希
   * @param {number} size - 文件大小
   * @param {string} mimeType - MIME 类型
   * @param {{ storageKey?: string|null }} [options]
   * @returns {Promise<{ id: string, storageKey: string, inserted: boolean }>}
   */
  async create(hash, size, mimeType, { storageKey = null } = {}) {
    const timestamp = this.now();
    const effectiveStorageKey = String(storageKey || '').trim() || hash;
    const result = await this.db
      .prepare(
        `INSERT INTO blobs (
           content_hash, size, mime_type, ref_count, created_at,
           gc_eligible_at, storage_key, gc_state
         )
         VALUES (?, ?, ?, 1, ?, NULL, ?, 'active')
         ON CONFLICT(content_hash) DO NOTHING`
      )
      .bind(hash, size, mimeType, timestamp, effectiveStorageKey)
      .run();

    return {
      id: hash,
      storageKey: effectiveStorageKey,
      inserted: Number(result?.meta?.changes || 0) === 1,
    };
  }

  /**
   * 原子认领活跃（非 deleting）blob 并通过 RETURNING 同步返回真实活跃物理键与元数据。
   * 单条 SQL 同时完成状态校验、ref_count + 1 与 storage_key 读取，
   * 彻底根除 `findByHash -> incrementRefCount` 两步读后改导致的 ABA 物理键错绑。
   *
   * @param {string} hash - SHA-256 哈希
   * @returns {Promise<{ content_hash: string, storage_key: string, size: number, mime_type: string, ref_count: number }|null>}
   */
  async claimActiveBlobReturning(hash) {
    if (!hash) return null;
    const row = await this.db
      .prepare(
        `UPDATE blobs
         SET ref_count = ref_count + 1,
             gc_eligible_at = NULL,
             gc_state = 'active',
             gc_lease_until = NULL,
             gc_token = NULL
         WHERE content_hash = ?
           AND gc_state != 'deleting'
         RETURNING content_hash, COALESCE(storage_key, content_hash) AS storage_key, size, mime_type, ref_count`
      )
      .bind(hash)
      .first();
    return row || null;
  }

  /**
   * 增加 blob 引用计数并恢复活跃状态（仅允许 gc_state != 'deleting' 的行）。
   * 若返回 false，可能因行已删除或正处于 deleting 墓碑锁，调用方不得秒传复用旧物理键。
   *
   * @param {string} hash - SHA-256 哈希
   * @returns {Promise<boolean>}
   */
  async incrementRefCount(hash) {
    if (!hash) return false;
    const result = await this.db
      .prepare(
        `UPDATE blobs
         SET ref_count = ref_count + 1,
             gc_eligible_at = NULL,
             gc_state = 'active',
             gc_lease_until = NULL,
             gc_token = NULL
         WHERE content_hash = ?
           AND gc_state != 'deleting'`
      )
      .bind(hash)
      .run();
    return Number(result?.meta?.changes || 0) === 1;
  }

  /**
   * 原子减少引用计数并在归零时置为 pending_gc + gc_eligible_at = now + graceMs，
   * 同时返回更新后的记录与本次是否成功标记为待 GC。
   *
   * @param {string} hash - SHA-256 哈希
   * @param {{ graceMs?: number }} [options]
   * @returns {Promise<{ row: Object|null, markedForGc: boolean }>}
   */
  async decrementRefCountWithStatus(hash, { graceMs = 0 } = {}) {
    if (!hash) return { row: null, markedForGc: false };

    const updateStmt = this.db
      .prepare('UPDATE blobs SET ref_count = ref_count - 1 WHERE content_hash = ? AND ref_count > 0')
      .bind(hash);

    const selectStmt = this.db
      .prepare('SELECT ref_count FROM blobs WHERE content_hash = ?')
      .bind(hash);

    const [, selectResult] = await this.db.batch([updateStmt, selectStmt]);
    const row = selectResult?.results?.[0] || null;

    if (!row || Number(row.ref_count) > 0) {
      return { row, markedForGc: false };
    }

    const numericGrace = Number(graceMs);
    const safeGraceMs = Number.isFinite(numericGrace) && numericGrace > 0 ? Math.trunc(numericGrace) : 0;
    const eligibleAt = this.now() + safeGraceMs;

    const markResult = await this.db
      .prepare(
        `UPDATE blobs
         SET gc_eligible_at = ?,
             gc_state = 'pending_gc',
             gc_lease_until = NULL,
             gc_token = NULL
         WHERE content_hash = ?
           AND ref_count <= 0
           AND gc_eligible_at IS NULL
           AND gc_state != 'deleting'`
      )
      .bind(eligibleAt, hash)
      .run();

    return {
      row,
      markedForGc: Number(markResult?.meta?.changes || 0) === 1,
    };
  }

  /**
   * 原子减少引用计数（防负值）并在归零时标记 pending_gc，返回更新后的引用计数记录。
   * 保留向后兼容返回结构（`{ ref_count }` 或 `null`）。
   *
   * @param {string} hash - SHA-256 哈希
   * @param {{ graceMs?: number }} [options]
   * @returns {Promise<Object|null>} 更新后的 blob 记录，不存在则返回 null
   */
  async decrementRefCount(hash, { graceMs = 0 } = {}) {
    const { row } = await this.decrementRefCountWithStatus(hash, { graceMs });
    return row;
  }

  /**
   * 阶段一（两阶段墓碑锁认领）：扫描已到期的 pending_gc 或租约已过期的 deleting 行，
   * 原子认领为 `gc_state = 'deleting'` 并绑定唯一 `gc_token` 与 `gc_lease_until`。
   *
   * @param {{ nowTs?: number, eligibleBeforeTs?: number, limit?: number, leaseMs?: number, gcToken?: string|null }} [options]
   * @returns {Promise<Array<{ content_hash: string, storage_key: string, gc_token: string }>>}
   */
  async claimBlobsForGc({
    nowTs = this.now(),
    eligibleBeforeTs = nowTs,
    limit = MAX_GC_CLAIM_LIMIT,
    leaseMs = DEFAULT_GC_LEASE_MS,
    gcToken = null,
  } = {}) {
    const rawLimit = Number(limit);
    const safeLimit =
      Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.min(Math.trunc(rawLimit), MAX_GC_CLAIM_LIMIT)
        : MAX_GC_CLAIM_LIMIT;
    const rawLeaseMs = Number(leaseMs);
    const safeLeaseMs =
      Number.isFinite(rawLeaseMs) && rawLeaseMs > 0
        ? Math.trunc(rawLeaseMs)
        : DEFAULT_GC_LEASE_MS;
    const effectiveEligibleBeforeTs = Number.isFinite(Number(eligibleBeforeTs))
      ? Number(eligibleBeforeTs)
      : nowTs;
    const token = String(gcToken || '').trim() || this.uuid();
    const leaseUntil = nowTs + safeLeaseMs;

    const candidateResult = await this.db
      .prepare(
        `SELECT content_hash, COALESCE(storage_key, content_hash) AS storage_key
         FROM blobs
         WHERE ref_count <= 0
           AND gc_eligible_at IS NOT NULL
           AND gc_eligible_at <= ?
           AND (
             gc_state = 'pending_gc'
             OR (gc_state = 'deleting' AND COALESCE(gc_lease_until, 0) <= ?)
           )
         ORDER BY gc_eligible_at ASC, content_hash ASC
         LIMIT ?`
      )
      .bind(effectiveEligibleBeforeTs, nowTs, safeLimit)
      .all();

    const candidates = candidateResult?.results || [];
    if (candidates.length === 0) {
      return [];
    }

    const claimStatements = candidates.map((candidate) =>
      this.db
        .prepare(
          `UPDATE blobs
           SET gc_state = 'deleting',
               gc_token = ?,
               gc_lease_until = ?
           WHERE content_hash = ?
             AND COALESCE(storage_key, content_hash) = ?
             AND ref_count <= 0
             AND gc_eligible_at IS NOT NULL
             AND gc_eligible_at <= ?
             AND (
               gc_state = 'pending_gc'
               OR (gc_state = 'deleting' AND COALESCE(gc_lease_until, 0) <= ?)
             )`
        )
        .bind(
          token,
          leaseUntil,
          candidate.content_hash,
          candidate.storage_key,
          effectiveEligibleBeforeTs,
          nowTs
        )
    );

    const claimResults =
      typeof this.db.batch === 'function'
        ? await this.db.batch(claimStatements)
        : await Promise.all(claimStatements.map((stmt) => stmt.run()));

    const claimed = [];
    for (let i = 0; i < candidates.length; i += 1) {
      if (Number(claimResults?.[i]?.meta?.changes || 0) === 1) {
        claimed.push({
          content_hash: candidates[i].content_hash,
          storage_key: candidates[i].storage_key,
          gc_token: token,
        });
      }
    }

    return claimed;
  }

  /**
   * 阶段二（两阶段墓碑锁终结）：在 R2 删除 `storage_key` 成功后，
   * 凭 `gc_token` 条件删除 `blobs` 行；若期间被并发上传替换为新物理键，则命中 0 行返回 false。
   *
   * @param {string} contentHash
   * @param {string} gcToken
   * @returns {Promise<boolean>}
   */
  async completeBlobGc(contentHash, gcToken) {
    if (!contentHash || !gcToken) return false;
    const result = await this.db
      .prepare(
        `DELETE FROM blobs
         WHERE content_hash = ?
           AND gc_token = ?
           AND gc_state = 'deleting'`
      )
      .bind(contentHash, gcToken)
      .run();
    return Number(result?.meta?.changes || 0) === 1;
  }

  /**
   * 只释放租约，保留 deleting 墓碑。即使当前轮次尚未删除，前一任租约也可能已删掉旧键。
   * 空租约可由下一轮 GC 立即重领，但同内容上传必须写入新物理键。
   *
   * @param {string} contentHash
   * @param {string} gcToken
   * @returns {Promise<void>}
   */
  async releaseBlobGcLease(contentHash, gcToken) {
    if (!contentHash || !gcToken) return;
    await this.db
      .prepare(
        `UPDATE blobs
         SET gc_lease_until = NULL,
             gc_token = NULL
         WHERE content_hash = ?
           AND gc_token = ?
           AND gc_state = 'deleting'`
      )
      .bind(contentHash, gcToken)
      .run();
  }

  /**
   * 并发上传遭遇 deleting 墓碑行时，用全新不可变物理键（如 `cas/<hash>/<uuid>`）原子替换：
   * - 拒绝用旧物理键重新激活墓碑，与仍在删除旧物理键的 GC 进程隔离；
   * - 清空 `gc_token` 并重置为 `gc_state = 'active', ref_count = 1`，旧 GC 进程后续
   *   `completeBlobGc(hash, oldToken)` 必然命中 0 行，零 ABA 误删风险。
   *
   * @param {{ contentHash: string, storageKey: string, size: number, mimeType: string, nowTs?: number }} options
   * @returns {Promise<boolean>}
   */
  async replaceDeletingBlobWithNewPhysicalKey({
    contentHash,
    storageKey,
    size,
    mimeType,
    nowTs = this.now(),
  }) {
    const normalizedHash = String(contentHash || '').trim();
    const normalizedStorageKey = String(storageKey || '').trim();
    if (!normalizedHash || !normalizedStorageKey) return false;

    const result = await this.db
      .prepare(
        `UPDATE blobs
         SET storage_key = ?,
             size = ?,
             mime_type = ?,
             ref_count = 1,
             created_at = ?,
             gc_eligible_at = NULL,
             gc_state = 'active',
             gc_lease_until = NULL,
             gc_token = NULL
         WHERE content_hash = ?
           AND gc_state = 'deleting'
           AND COALESCE(storage_key, content_hash) != ?`
      )
      .bind(normalizedStorageKey, size, mimeType, nowTs, normalizedHash, normalizedStorageKey)
      .run();

    return Number(result?.meta?.changes || 0) === 1;
  }

  /**
   * 兼容旧接口：条件认领删除引用计数为 0 且未被 GC 租约占用的 blob 记录
   * @param {string} hash - SHA-256 哈希
   * @param {{ gcBefore?: number|null }} [options]
   * @returns {Promise<boolean>} 是否成功认领删除
   */
  async deleteByHashIfUnreferenced(hash, { gcBefore = null } = {}) {
    if (!hash) return false;
    if (gcBefore !== null && gcBefore !== undefined) {
      const result = await this.db
        .prepare(
          `DELETE FROM blobs
           WHERE content_hash = ?
             AND ref_count <= 0
             AND gc_eligible_at IS NOT NULL
             AND gc_eligible_at <= ?
             AND gc_state != 'deleting'`
        )
        .bind(hash, gcBefore)
        .run();
      return Number(result?.meta?.changes || 0) === 1;
    }
    const result = await this.db
      .prepare("DELETE FROM blobs WHERE content_hash = ? AND ref_count <= 0 AND gc_state != 'deleting'")
      .bind(hash)
      .run();
    return Number(result?.meta?.changes || 0) === 1;
  }
}
