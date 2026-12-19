/**
 * R2VisualIndexStore — 基于现有 R2_BUCKET 的私有二进制向量快照读写与边缘缓存。
 *
 * 特点：
 * - 零 Vectorize 费用，全库 ~2,699×512 Int8 快照仅 ~1.32 MB
 * - 存于私有前缀 `internal/visual-index/v1/`（严禁经 `/file/` 公开分发）
 * - 结合 Cloudflare Edge Cache API（immutable 不可变版本键）避免重复 R2 读取
 * - 原子切换 `visual_search_snapshots.is_active` 并自动回收 3 代之前的旧快照
 */

import {
  decodeVisualSnapshot,
  encodeVisualSnapshot,
} from '../../../shared/utils/visual-vector.js';
import {
  NON_SELLABLE_CATEGORY_IDS,
  NON_SELLABLE_CATEGORY_NAMES,
} from '../../../shared/utils/category-taxonomy.js';
import { sha256Hex } from '../../api/utils/crypto.js';
import { isMissingColumnError } from '../../lib/db/errors.js';
import { safeWaitUntil } from '../../lib/async/wait-until.js';
import { VISUAL_SNAPSHOT_R2_PREFIX } from './config.js';
import { hasProjectionBoutiqueVmColumn } from '../SalesCatalogPolicy.js';

const SNAPSHOT_RETAIN_COUNT = 3;

function getEdgeCache() {
  try {
    if (typeof caches !== 'undefined' && caches?.default) {
      return caches.default;
    }
  } catch {
    // 非 Workers 运行时无 caches.default 时安全降级
  }
  return null;
}

function buildInternalCacheRequest(r2Key) {
  return new Request(`https://visual-index.internal/${r2Key}`);
}

function normalizeBlobToUint8Array(blob) {
  if (!blob) return null;
  if (blob instanceof Uint8Array) return blob;
  if (blob instanceof ArrayBuffer) return new Uint8Array(blob);
  if (ArrayBuffer.isView(blob)) {
    return new Uint8Array(blob.buffer, blob.byteOffset, blob.byteLength);
  }
  if (Array.isArray(blob)) return new Uint8Array(blob);
  return null;
}

export class R2VisualIndexStore {
  /**
   * @param {D1Database} db
   * @param {R2Bucket} r2Bucket
   * @param {{ prefix?: string }} [options]
   */
  constructor(db, r2Bucket, options = {}) {
    this.db = db;
    this.r2 = r2Bucket;
    this.prefix = options.prefix || VISUAL_SNAPSHOT_R2_PREFIX;
  }

  /**
   * 读取当前生效快照元数据（含 0123_ content_fingerprint）
   */
  async getActiveSnapshotMeta() {
    if (!this.db) return null;
    let row = null;
    try {
      row = await this.db
        .prepare(
          `SELECT snapshot_id, r2_key, model_id, dimensions, vector_count, byte_size,
                  content_fingerprint, created_at
           FROM visual_search_snapshots
           WHERE is_active = 1
           ORDER BY created_at DESC
           LIMIT 1`
        )
        .first();
    } catch (err) {
      if (!isMissingColumnError(err, ['content_fingerprint'])) throw err;
      row = await this.db
        .prepare(
          `SELECT snapshot_id, r2_key, model_id, dimensions, vector_count, byte_size, created_at
           FROM visual_search_snapshots
           WHERE is_active = 1
           ORDER BY created_at DESC
           LIMIT 1`
        )
        .first();
    }
    if (!row) return null;
    return {
      snapshotId: row.snapshot_id,
      r2Key: row.r2_key,
      modelId: row.model_id,
      dimensions: Number(row.dimensions || 0),
      vectorCount: Number(row.vector_count || 0),
      byteSize: Number(row.byte_size || 0),
      contentFingerprint: row.content_fingerprint || null,
      createdAt: Number(row.created_at || 0),
    };
  }

  /**
   * 加载并解码当前生效的 KKVS 快照（Edge Cache 优先 -> R2 兜底）
   *
   * @param {{ executionCtx?: any }} [opts]
   */
  async loadActiveSnapshot(opts = {}) {
    const meta = await this.getActiveSnapshotMeta();
    if (!meta || !this.r2) return null;

    const cache = getEdgeCache();
    const cacheReq = buildInternalCacheRequest(meta.r2Key);
    if (cache) {
      try {
        const cachedRes = await cache.match(cacheReq);
        if (cachedRes) {
          const buf = await cachedRes.arrayBuffer();
          return { meta, snapshot: decodeVisualSnapshot(buf), edgeCacheHit: true };
        }
      } catch {
        // 缓存读取异常时回退 R2
      }
    }

    const r2Obj = await this.r2.get(meta.r2Key);
    if (!r2Obj) return null;
    const buf = await r2Obj.arrayBuffer();
    const snapshot = decodeVisualSnapshot(buf);

    if (cache) {
      const responseToCache = new Response(buf.slice(0), {
        headers: {
          'Content-Type': 'application/octet-stream',
          'Cache-Control': 'public, max-age=86400, immutable',
        },
      });
      safeWaitUntil(opts.executionCtx, cache.put(cacheReq, responseToCache), 'visual-index-cache');
    }

    return { meta, snapshot, edgeCacheHit: false };
  }

  async _buildPublishableFilter(modelId, dimensions) {
    const hasBoutiqueVmCol = await hasProjectionBoutiqueVmColumn(this.db);
    const boutiqueFastGuard = hasBoutiqueVmCol ? 'AND pp.is_boutique_vm = 0\n           ' : '';
    return {
      clause: `${boutiqueFastGuard}AND COALESCE(p.category, '') NOT IN (SELECT value FROM json_each(?))
           AND NOT EXISTS (
             SELECT 1
             FROM product_categories pc_ex
             WHERE pc_ex.product_id = p.id
               AND pc_ex.category_id IN (SELECT value FROM json_each(?))
           )`,
      params: [
        modelId,
        dimensions,
        JSON.stringify(NON_SELLABLE_CATEGORY_NAMES),
        JSON.stringify(NON_SELLABLE_CATEGORY_IDS),
      ],
    };
  }

  /**
   * 计算当前可发布 (product_id, file_id, content_hash) 集合的计数与内容指纹，
   * 解决等量换图时仅比对 vector_count 无法感知快照漂移的盲区（CAT-03）。
   */
  async getPublishableSummary({ modelId, dimensions }) {
    if (!this.db) return { count: 0, contentFingerprint: null };
    const filter = await this._buildPublishableFilter(modelId, dimensions);
    const { results } = await this.db
      .prepare(
        `SELECT p.id AS product_id,
                pie.file_id AS file_id,
                MAX(CASE WHEN CAST(j.key AS INTEGER) = 0 THEN 1 ELSE 0 END) AS is_primary,
                COALESCE(pie.content_hash, '') AS content_hash
         FROM products p
         JOIN product_projection pp ON pp.product_id = p.id
         JOIN json_each(p.images) j
         JOIN product_image_embeddings pie ON pie.file_id = j.value
         JOIN files f ON f.id = pie.file_id AND f.is_deleted = 0
         WHERE pie.status = 'ready'
           AND pie.model_id = ?
           AND pie.dimensions = ?
           AND pie.vector_int8 IS NOT NULL
           AND json_valid(p.images)
           AND pp.active_variant_count > 0
           ${filter.clause}
         GROUP BY p.id, pie.file_id
         ORDER BY p.id ASC, is_primary DESC, pie.file_id ASC`
      )
      .bind(...filter.params)
      .all();

    const list = results || [];
    if (list.length === 0) {
      return { count: 0, contentFingerprint: null };
    }
    const canonical = `${modelId}|${dimensions}|${list
      .map((r) => `${r.product_id}:${r.file_id}:${r.is_primary}:${r.content_hash}`)
      .join('\n')}`;
    const contentFingerprint = (await sha256Hex(canonical)).slice(0, 32);
    return { count: list.length, contentFingerprint };
  }

  /**
   * 统计当前可打包进快照的有效 (product_id, file_id) 映射总数
   */
  async countPublishableEmbeddings({ modelId, dimensions }) {
    const summary = await this.getPublishableSummary({ modelId, dimensions });
    return summary.count;
  }

  /**
   * 从 D1 中全部有效在售商品的 ready 量化向量打包发布一份新的 R2 快照，并原子切换激活指针
   */
  async publishSnapshotFromReadyEmbeddings({ modelId, dimensions, now = Date.now() }) {
    if (!this.db || !this.r2) {
      throw new Error('DB and R2_BUCKET are required to publish visual search snapshot');
    }

    const filter = await this._buildPublishableFilter(modelId, dimensions);
    const { results } = await this.db
      .prepare(
        `SELECT p.id AS product_id,
                pie.file_id AS file_id,
                MAX(CASE WHEN CAST(j.key AS INTEGER) = 0 THEN 1 ELSE 0 END) AS is_primary,
                COALESCE(pie.content_hash, '') AS content_hash,
                pie.vector_int8 AS vector_int8
         FROM products p
         JOIN product_projection pp ON pp.product_id = p.id
         JOIN json_each(p.images) j
         JOIN product_image_embeddings pie ON pie.file_id = j.value
         JOIN files f ON f.id = pie.file_id AND f.is_deleted = 0
         WHERE pie.status = 'ready'
           AND pie.model_id = ?
           AND pie.dimensions = ?
           AND pie.vector_int8 IS NOT NULL
           AND json_valid(p.images)
           AND pp.active_variant_count > 0
           ${filter.clause}
         GROUP BY p.id, pie.file_id
         ORDER BY p.id ASC, is_primary DESC, pie.file_id ASC`
      )
      .bind(...filter.params)
      .all();

    const rows = [];
    const fingerprintParts = [];
    for (const row of results || []) {
      const vecBytes = normalizeBlobToUint8Array(row.vector_int8);
      if (!vecBytes || vecBytes.byteLength !== dimensions) continue;
      const isPrimary = Number(row.is_primary || 0) === 1;
      rows.push({
        productId: row.product_id,
        fileId: row.file_id,
        isPrimary,
        vector: new Int8Array(vecBytes.buffer, vecBytes.byteOffset, vecBytes.byteLength),
      });
      fingerprintParts.push(
        `${row.product_id}:${row.file_id}:${isPrimary ? 1 : 0}:${row.content_hash || ''}`
      );
    }

    if (rows.length === 0) {
      return null;
    }

    const contentFingerprint = (
      await sha256Hex(`${modelId}|${dimensions}|${fingerprintParts.join('\n')}`)
    ).slice(0, 32);

    const snapshotId = `vs_${now}_${Math.random().toString(36).slice(2, 8)}`;
    const r2Key = `${this.prefix}${snapshotId}.bin`;
    const binary = encodeVisualSnapshot(rows, { model: modelId, dimensions, snapshotId });

    await this.r2.put(r2Key, binary, {
      httpMetadata: {
        contentType: 'application/octet-stream',
        cacheControl: 'public, max-age=86400, immutable',
      },
      customMetadata: {
        snapshotId,
        modelId,
        dimensions: String(dimensions),
        vectorCount: String(rows.length),
        contentFingerprint: contentFingerprint || '',
      },
    });

    try {
      await this.db.batch([
        this.db.prepare('UPDATE visual_search_snapshots SET is_active = 0 WHERE is_active = 1'),
        this.db
          .prepare(
            `INSERT INTO visual_search_snapshots (
               snapshot_id, r2_key, model_id, dimensions, vector_count, byte_size,
               content_fingerprint, is_active, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`
          )
          .bind(
            snapshotId,
            r2Key,
            modelId,
            dimensions,
            rows.length,
            binary.byteLength,
            contentFingerprint,
            now
          ),
      ]);
    } catch (err) {
      if (!isMissingColumnError(err, ['content_fingerprint'])) throw err;
      await this.db.batch([
        this.db.prepare('UPDATE visual_search_snapshots SET is_active = 0 WHERE is_active = 1'),
        this.db
          .prepare(
            `INSERT INTO visual_search_snapshots (
               snapshot_id, r2_key, model_id, dimensions, vector_count, byte_size, is_active, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, 1, ?)`
          )
          .bind(snapshotId, r2Key, modelId, dimensions, rows.length, binary.byteLength, now),
      ]);
    }

    // 清理过旧快照（保留最新 SNAPSHOT_RETAIN_COUNT 代以便紧急回滚）
    const { results: staleRows } = await this.db
      .prepare(
        `SELECT snapshot_id, r2_key
         FROM visual_search_snapshots
         WHERE is_active = 0
         ORDER BY created_at DESC
         LIMIT -1 OFFSET ?`
      )
      .bind(Math.max(0, SNAPSHOT_RETAIN_COUNT - 1))
      .all();

    for (const stale of staleRows || []) {
      try {
        await this.r2.delete(stale.r2_key);
      } catch {
        // R2 旧对象删除失败不阻断新快照生效
      }
      await this.db
        .prepare('DELETE FROM visual_search_snapshots WHERE snapshot_id = ?')
        .bind(stale.snapshot_id)
        .run();
    }

    return {
      snapshotId,
      r2Key,
      modelId,
      dimensions,
      vectorCount: rows.length,
      byteSize: binary.byteLength,
      contentFingerprint,
      createdAt: now,
    };
  }
}
