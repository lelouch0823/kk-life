/**
 * D1 批量操作封装
 * 提供强语义区分的原子单批（executeAtomicBatch）、按聚合单元分组的尽力分块（executeBestEffortBatchChunks）
 * 与兼容分块接口（executeBatchChunks）。
 */

import { D1_MAX_BATCH_SIZE } from '../../api/utils/constants.js';
import { BadRequestError } from '../hono/errors.js';

function normalizeChunkSize(chunkSize) {
  const numeric = Number(chunkSize);
  if (!Number.isFinite(numeric) || numeric < 1) {
    throw new RangeError(`chunkSize must be a finite number >= 1, received: ${chunkSize}`);
  }
  return Math.floor(numeric);
}

export function chunkArray(items = [], chunkSize = D1_MAX_BATCH_SIZE) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const size = normalizeChunkSize(chunkSize);

  const chunks = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

/**
 * 单事务原子批处理：严格断言 `statements.length <= D1_MAX_BATCH_SIZE`（100），
 * 超限时立即抛错，绝不静默拆块破坏原子性。
 *
 * @param {D1Database} db
 * @param {D1PreparedStatement[]} statements
 * @returns {Promise<D1Result[]>}
 */
export async function executeAtomicBatch(db, statements = []) {
  if (!Array.isArray(statements)) {
    throw new TypeError('statements must be an array');
  }
  if (statements.length === 0) return [];
  if (statements.length > D1_MAX_BATCH_SIZE) {
    throw new BadRequestError(
      `原子批处理语句数（${statements.length}）超过 D1 单批上限 ${D1_MAX_BATCH_SIZE}，请缩小单次提交规模`
    );
  }
  const results = await db.batch(statements);
  return Array.isArray(results) ? results : [];
}

/**
 * 按聚合单元组（`Statement[][]`）分块执行：保证任一业务聚合单元永不跨 100 语句边界被切裂；
 * 若单个聚合单元本身超过分块上限，立即拒绝执行。
 * 注意：不同分块之间不具备跨块原子性，调用方须知晓尽力分块语义。
 *
 * @param {D1Database} db
 * @param {D1PreparedStatement[][]} statementGroups
 * @param {number} [chunkSize=D1_MAX_BATCH_SIZE]
 * @returns {Promise<D1Result[]>}
 */
export async function executeBestEffortBatchChunks(
  db,
  statementGroups = [],
  chunkSize = D1_MAX_BATCH_SIZE
) {
  if (!Array.isArray(statementGroups) || statementGroups.length === 0) return [];
  const effectiveChunkSize = Math.min(normalizeChunkSize(chunkSize), D1_MAX_BATCH_SIZE);

  const packedChunks = [];
  let currentChunk = [];

  for (const group of statementGroups) {
    if (!Array.isArray(group) || group.length === 0) continue;
    if (group.length > effectiveChunkSize) {
      throw new BadRequestError(
        `单个原子写入单元语句数（${group.length}）超过 D1 单批上限 ${effectiveChunkSize}`
      );
    }
    if (currentChunk.length + group.length > effectiveChunkSize) {
      packedChunks.push(currentChunk);
      currentChunk = [];
    }
    currentChunk.push(...group);
  }
  if (currentChunk.length > 0) {
    packedChunks.push(currentChunk);
  }

  const results = [];
  for (const chunk of packedChunks) {
    const chunkResults = await db.batch(chunk);
    if (Array.isArray(chunkResults)) {
      results.push(...chunkResults);
    }
  }
  return results;
}

/**
 * 分块执行批量语句（兼容既有接口；跨块不原子，强原子场景请使用 executeAtomicBatch）
 * @param {D1Database} db - D1 数据库实例
 * @param {D1PreparedStatement[]} statements - 预编译语句数组
 * @param {number} [chunkSize=D1_MAX_BATCH_SIZE] - 单批语句数（自动钳制不超过 D1 上限 100）
 */
export async function executeBatchChunks(db, statements = [], chunkSize = D1_MAX_BATCH_SIZE) {
  if (!Array.isArray(statements) || statements.length === 0) return [];
  const effectiveChunkSize = Math.min(normalizeChunkSize(chunkSize), D1_MAX_BATCH_SIZE);
  const results = [];

  for (const chunk of chunkArray(statements, effectiveChunkSize)) {
    const chunkResults = await db.batch(chunk);
    if (Array.isArray(chunkResults)) {
      results.push(...chunkResults);
    }
  }

  return results;
}
