/**
 * 销售端以图搜图纯逻辑向量与二进制快照工具（零运行时/框架依赖）。
 *
 * - 图片魔数校验（JPEG / PNG / WebP，拒绝伪装扩展名）
 * - L2 单位向量归一化与 Int8 对称量化（[-127, 127]，余弦相似度误差 < 0.002）
 * - KKVS v1 二进制快照帧编解码（24B 帧头 + Int8 矩阵 + UTF-8 Manifest）
 * - 全量精确余弦点积 Top-K 扫描与多图按 productId 归并打分
 */

export const KKVS_MAGIC = 'KKVS';
export const KKVS_FORMAT_VERSION = 1;
export const KKVS_HEADER_BYTES = 24;
export const VISUAL_VECTOR_QUANT_SCALE = 127;
export const VISUAL_SIMILARITY_TIERS = Object.freeze({
  HIGH: 0.78,
  MEDIUM: 0.64,
  MIN_DISPLAY: 0.45,
});

const PRIMARY_IMAGE_TIEBREAK_BONUS = 0.005;

/**
 * 通过文件真实魔数头检测允许的图片 MIME（严禁轻信文件名后缀或 Content-Type）
 *
 * @param {Uint8Array | ArrayBuffer} input
 * @returns {'image/jpeg' | 'image/png' | 'image/webp' | null}
 */
export function detectImageMimeFromMagicBytes(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input || 0);
  if (bytes.byteLength < 12) return null;

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }

  // WebP: RIFF .... WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }

  return null;
}

/**
 * 将浮点向量 L2 归一化后对称量化为 Int8Array（[-127, 127]）
 *
 * @param {ArrayLike<number>} floatVec
 * @returns {Int8Array}
 */
export function quantizeUnitVectorToInt8(floatVec) {
  if (!floatVec || typeof floatVec.length !== 'number' || floatVec.length === 0) {
    throw new Error('Embedding vector must be a non-empty numeric array');
  }
  const dim = floatVec.length;
  let normSq = 0;
  for (let i = 0; i < dim; i += 1) {
    const val = Number(floatVec[i]);
    if (!Number.isFinite(val)) {
      throw new Error(`Invalid non-finite embedding value at index ${i}`);
    }
    normSq += val * val;
  }
  const norm = Math.sqrt(normSq);
  if (!Number.isFinite(norm) || norm <= 1e-12) {
    throw new Error('Embedding vector has zero L2 norm');
  }

  const out = new Int8Array(dim);
  for (let i = 0; i < dim; i += 1) {
    const scaled = Math.round((Number(floatVec[i]) / norm) * VISUAL_VECTOR_QUANT_SCALE);
    out[i] = Math.max(-VISUAL_VECTOR_QUANT_SCALE, Math.min(VISUAL_VECTOR_QUANT_SCALE, scaled));
  }
  return out;
}

/**
 * 计算两个已 L2 归一化 Int8 单位向量的余弦相似度（范围 [-1, 1]）
 *
 * @param {Int8Array} a
 * @param {Int8Array} b
 * @returns {number}
 */
export function cosineSimilarityInt8(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) return -1;
  let dot = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
  }
  return Math.max(-1, Math.min(1, dot / (VISUAL_VECTOR_QUANT_SCALE * VISUAL_VECTOR_QUANT_SCALE)));
}

/**
 * 相似度映射为销售端展示分档
 *
 * @param {number} similarity
 * @returns {'high' | 'medium' | 'low'}
 */
export function classifyVisualSimilarityTier(similarity) {
  const score = Number(similarity) || 0;
  if (score >= VISUAL_SIMILARITY_TIERS.HIGH) return 'high';
  if (score >= VISUAL_SIMILARITY_TIERS.MEDIUM) return 'medium';
  return 'low';
}

/**
 * 将 Int8Array 编码为 Base64（用于 KV 缓存）
 *
 * @param {Int8Array | Uint8Array} vec
 * @returns {string}
 */
export function encodeInt8VectorToBase64(vec) {
  const bytes = new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

/**
 * 将 Base64 解码回 Int8Array
 *
 * @param {string} base64
 * @param {number} [expectedDim]
 * @returns {Int8Array | null}
 */
export function decodeInt8VectorFromBase64(base64, expectedDim) {
  if (typeof base64 !== 'string' || !base64.trim()) return null;
  try {
    const binary = atob(base64.trim());
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    if (expectedDim && bytes.length !== expectedDim) return null;
    return new Int8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  } catch {
    return null;
  }
}

/**
 * 编码 KKVS v1 二进制快照帧
 *
 * @param {Array<{ productId: string, fileId: string, isPrimary?: boolean | number, vector: Int8Array | Uint8Array }>} rows
 * @param {{ model: string, dimensions: number, snapshotId?: string }} meta
 * @returns {Uint8Array}
 */
export function encodeVisualSnapshot(rows = [], meta = {}) {
  const dimensions = Number(meta.dimensions);
  if (!Number.isInteger(dimensions) || dimensions <= 0 || dimensions > 4096) {
    throw new Error(`Invalid snapshot dimensions: ${meta.dimensions}`);
  }
  const model = String(meta.model || '').trim();
  if (!model) {
    throw new Error('Snapshot metadata requires model id');
  }

  const validRows = [];
  for (const row of rows || []) {
    if (!row?.productId || !row?.fileId || !row?.vector) continue;
    const vecBytes =
      row.vector instanceof Int8Array
        ? new Uint8Array(row.vector.buffer, row.vector.byteOffset, row.vector.byteLength)
        : new Uint8Array(row.vector.buffer || row.vector, row.vector.byteOffset || 0, row.vector.byteLength || row.vector.length);
    if (vecBytes.byteLength !== dimensions) {
      throw new Error(
        `Vector dimension mismatch for file ${row.fileId}: expected ${dimensions}, got ${vecBytes.byteLength}`
      );
    }
    validRows.push({
      productId: String(row.productId),
      fileId: String(row.fileId),
      isPrimary: row.isPrimary ? 1 : 0,
      vecBytes,
    });
  }

  const count = validRows.length;
  const manifestObj = {
    model,
    snapshotId: meta.snapshotId || '',
    rows: validRows.map((r) => [r.productId, r.fileId, r.isPrimary]),
  };
  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifestObj));
  const matrixBytes = count * dimensions;
  const totalBytes = KKVS_HEADER_BYTES + matrixBytes + manifestBytes.byteLength;

  const buffer = new ArrayBuffer(totalBytes);
  const view = new DataView(buffer);
  const out = new Uint8Array(buffer);

  // Magic "KKVS"
  for (let i = 0; i < 4; i += 1) {
    out[i] = KKVS_MAGIC.charCodeAt(i);
  }
  view.setUint16(4, KKVS_FORMAT_VERSION, true);
  view.setUint16(6, dimensions, true);
  view.setUint32(8, count, true);
  view.setUint32(12, manifestBytes.byteLength, true);
  view.setUint32(16, 0, true);
  view.setUint32(20, 0, true);

  let offset = KKVS_HEADER_BYTES;
  for (const row of validRows) {
    out.set(row.vecBytes, offset);
    offset += dimensions;
  }
  out.set(manifestBytes, offset);

  return out;
}

/**
 * 解码 KKVS v1 二进制快照帧
 *
 * @param {ArrayBuffer | Uint8Array} input
 * @returns {{ version: number, dimensions: number, count: number, model: string, snapshotId: string, matrix: Int8Array, rows: Array<[string, string, number]> }}
 */
export function decodeVisualSnapshot(input) {
  const bytes =
    input instanceof Uint8Array
      ? input
      : input instanceof ArrayBuffer
        ? new Uint8Array(input)
        : null;
  if (!bytes || bytes.byteLength < KKVS_HEADER_BYTES) {
    throw new Error('Invalid KKVS snapshot: buffer too short');
  }

  const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (magic !== KKVS_MAGIC) {
    throw new Error(`Invalid KKVS snapshot magic: ${magic}`);
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint16(4, true);
  if (version !== KKVS_FORMAT_VERSION) {
    throw new Error(`Unsupported KKVS snapshot version: ${version}`);
  }

  const dimensions = view.getUint16(6, true);
  const count = view.getUint32(8, true);
  const manifestLen = view.getUint32(12, true);
  const matrixBytes = count * dimensions;
  const expectedTotal = KKVS_HEADER_BYTES + matrixBytes + manifestLen;
  if (dimensions === 0 || bytes.byteLength < expectedTotal) {
    throw new Error('Corrupted KKVS snapshot: length mismatch');
  }

  const matrix = new Int8Array(bytes.buffer, bytes.byteOffset + KKVS_HEADER_BYTES, matrixBytes);
  const manifestSlice = bytes.subarray(
    KKVS_HEADER_BYTES + matrixBytes,
    KKVS_HEADER_BYTES + matrixBytes + manifestLen
  );
  const manifest = JSON.parse(new TextDecoder().decode(manifestSlice));
  const rows = Array.isArray(manifest?.rows) ? manifest.rows : [];
  if (rows.length !== count) {
    throw new Error(`Corrupted KKVS manifest: expected ${count} rows, got ${rows.length}`);
  }

  return {
    version,
    dimensions,
    count,
    model: String(manifest?.model || ''),
    snapshotId: String(manifest?.snapshotId || ''),
    matrix,
    rows,
  };
}

/**
 * 在解码后的 KKVS 快照中执行全量精确 Int8 余弦点积，按 productId 归并多图并返回 Top-K
 *
 * @param {ReturnType<typeof decodeVisualSnapshot>} snapshot
 * @param {Int8Array} queryVector
 * @param {{ limit?: number, minSimilarity?: number }} [options]
 * @returns {Array<{ productId: string, matchedFileId: string, similarity: number, tier: 'high' | 'medium' | 'low', isPrimary: boolean }>}
 */
export function searchVisualSnapshot(snapshot, queryVector, options = {}) {
  const limit = Math.max(1, Math.min(200, Number(options.limit) || 60));
  const minSimilarity = Number.isFinite(Number(options.minSimilarity))
    ? Number(options.minSimilarity)
    : -1;

  if (!snapshot || !queryVector || snapshot.count === 0) return [];
  const { dimensions: D, count: N, matrix, rows } = snapshot;
  if (queryVector.length !== D) {
    throw new Error(`Query vector dimension mismatch: expected ${D}, got ${queryVector.length}`);
  }

  const denom = VISUAL_VECTOR_QUANT_SCALE * VISUAL_VECTOR_QUANT_SCALE;
  const bestByProduct = new Map();

  for (let i = 0; i < N; i += 1) {
    const offset = i * D;
    let dot = 0;
    for (let j = 0; j < D; j += 1) {
      dot += matrix[offset + j] * queryVector[j];
    }
    const rawSimilarity = Math.max(-1, Math.min(1, dot / denom));
    if (rawSimilarity < minSimilarity) continue;

    const [productId, fileId, isPrimaryFlag] = rows[i];
    const isPrimary = Boolean(isPrimaryFlag);
    const rankScore = rawSimilarity + (isPrimary ? PRIMARY_IMAGE_TIEBREAK_BONUS : 0);

    const existing = bestByProduct.get(productId);
    if (!existing || rankScore > existing.rankScore) {
      bestByProduct.set(productId, {
        productId,
        matchedFileId: fileId,
        similarity: Number(rawSimilarity.toFixed(4)),
        rankScore,
        tier: classifyVisualSimilarityTier(rawSimilarity),
        isPrimary,
      });
    }
  }

  return [...bestByProduct.values()]
    .sort((a, b) => b.rankScore - a.rankScore || a.productId.localeCompare(b.productId))
    .slice(0, limit)
    .map(({ rankScore: _rankScore, ...rest }) => rest);
}
