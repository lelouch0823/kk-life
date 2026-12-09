/**
 * 数据库备份核心工具
 * 提供数据导出、压缩以及自动清理旧备份的功能。
 *
 * SOTA 优化：
 * - 自动排除 FTS5 虚表及其影子表（恢复时通过 rebuild 重建）
 * - 对 WITHOUT ROWID 表自动降级 OFFSET 分页，避免 `no such column: rowid`
 * - 小于 5 MiB 时输出定长 Uint8Array 经 R2Bucket.put 上传；超过 5 MiB 且支持
 *   R2 Multipart Upload 时自动分片流式上传，兼容 Cloudflare Workers 定长约束且避免 OOM
 */

import { now } from './id.js';

const BACKUP_PAGE_LIMIT = 500;
const DEFAULT_R2_MULTIPART_SIZE = 5 * 1024 * 1024; // R2 非末片最小 5 MiB
const MAX_BACKUP_LIST_PAGES = 50;
const FTS5_SHADOW_SUFFIXES = ['_data', '_idx', '_content', '_docsize', '_config'];
const FTS5_NAME_PATTERN = /_fts(?:_(?:data|idx|content|docsize|config))?$/i;

function quoteSqlIdentifier(identifier) {
  return `"${String(identifier).replace(/"/g, '""')}"`;
}

function isVirtualTableSql(sql) {
  return /^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.test(String(sql || ''));
}

function isWithoutRowidSql(sql) {
  return /\bWITHOUT\s+ROWID\b/i.test(String(sql || ''));
}

function isNoRowidError(err) {
  return /no such column:\s*rowid/i.test(String(err?.message || err || ''));
}

/**
 * 过滤可备份的真实业务表（排除 FTS5 虚表及对应影子表）
 * @param {Array<{ name: string, sql?: string }>} tables
 * @returns {Array<{ name: string, sql?: string }>}
 */
export function filterBackupTables(tables = []) {
  const virtualTables = new Set();
  for (const table of tables || []) {
    if (table?.name && isVirtualTableSql(table.sql)) {
      virtualTables.add(table.name);
    }
  }

  return (tables || []).filter((table) => {
    const name = String(table?.name || '');
    if (!name) return false;
    if (virtualTables.has(name)) return false;
    for (const vt of virtualTables) {
      if (FTS5_SHADOW_SUFFIXES.some((suffix) => name === `${vt}${suffix}`)) {
        return false;
      }
    }
    if (FTS5_NAME_PATTERN.test(name)) return false;
    return true;
  });
}

async function* exportTableRowsWithOffset(env, quotedTable) {
  let offset = 0;
  let hasRows = false;

  while (true) {
    const { results } = await env.DB.prepare(`SELECT * FROM ${quotedTable} LIMIT ? OFFSET ?`)
      .bind(BACKUP_PAGE_LIMIT, offset)
      .all();

    if (!results || results.length === 0) break;

    for (const row of results) {
      yield `${hasRows ? ',' : ''}${JSON.stringify(row)}`;
      hasRows = true;
    }

    offset += results.length;
    if (results.length < BACKUP_PAGE_LIMIT) break;
  }
}

async function* createBackupJsonChunks(env, tableEntries, metadataJson) {
  yield `{"metadata":${metadataJson},"data":{`;

  for (let i = 0; i < tableEntries.length; i += 1) {
    const entry = tableEntries[i];
    const table = entry.name;
    let schema = typeof entry.sql === 'string' ? entry.sql : '';
    if (!schema) {
      const schemaRes = await env.DB.prepare(`SELECT sql FROM sqlite_schema WHERE name = ?`)
        .bind(table)
        .first();
      schema = schemaRes?.sql || '';
    }
    const tablePrefix = `${i > 0 ? ',' : ''}${JSON.stringify(table)}:{"schema":${JSON.stringify(
      schema
    )},"rows":[`;
    yield tablePrefix;

    const quotedTable = quoteSqlIdentifier(table);
    if (isWithoutRowidSql(schema)) {
      yield* exportTableRowsWithOffset(env, quotedTable);
      yield ']}';
      continue;
    }

    let hasRows = false;
    // P-M3：rowid keyset 翻页——OFFSET 深翻页对大表是 O(n²) 扫描，
    // 单调 rowid 游标每页都是索引点查；如表实际无 rowid 则自动降级 OFFSET 翻页
    let lastRowid = 0;
    let fallbackToOffset = false;

    while (true) {
      let results;
      try {
        const queryRes = await env.DB.prepare(
          `SELECT * FROM (SELECT *, rowid AS __rk FROM ${quotedTable} WHERE rowid > ? ORDER BY rowid LIMIT ?)`
        )
          .bind(lastRowid, BACKUP_PAGE_LIMIT)
          .all();
        results = queryRes?.results;
      } catch (err) {
        if (!hasRows && isNoRowidError(err)) {
          fallbackToOffset = true;
          break;
        }
        throw err;
      }

      if (!results || results.length === 0) break;

      for (const row of results) {
        const { __rk, ...rowData } = row;
        if (Number(__rk) > lastRowid) lastRowid = Number(__rk);
        yield `${hasRows ? ',' : ''}${JSON.stringify(rowData)}`;
        hasRows = true;
      }

      if (results.length < BACKUP_PAGE_LIMIT) break;
    }

    if (fallbackToOffset) {
      yield* exportTableRowsWithOffset(env, quotedTable);
    }

    yield ']}';
  }

  yield '}}';
}

function createEncodedTextStream(chunks, onBytes) {
  const encoder = new TextEncoder();
  const iterator = chunks[Symbol.asyncIterator]();

  return new ReadableStream({
    async pull(controller) {
      const { value, done } = await iterator.next();
      if (done) {
        controller.close();
        return;
      }

      const encoded = encoder.encode(value);
      onBytes(encoded.byteLength);
      controller.enqueue(encoded);
    },
    async cancel(reason) {
      if (typeof iterator.return === 'function') {
        await iterator.return(reason);
      }
    },
  });
}

function createByteCounter(onBytes) {
  return new TransformStream({
    transform(chunk, controller) {
      onBytes(chunk?.byteLength ?? chunk?.length ?? 0);
      controller.enqueue(chunk);
    },
  });
}

function concatUint8Arrays(chunks, totalBytes) {
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function toUint8Array(chunk) {
  if (chunk instanceof Uint8Array) return chunk;
  if (ArrayBuffer.isView(chunk)) {
    return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
  return new TextEncoder().encode(String(chunk || ''));
}

function takeExactBytes(pendingChunks, exactSize) {
  const part = new Uint8Array(exactSize);
  let written = 0;

  while (written < exactSize && pendingChunks.length > 0) {
    const head = pendingChunks[0];
    const needed = exactSize - written;
    if (head.byteLength <= needed) {
      part.set(head, written);
      written += head.byteLength;
      pendingChunks.shift();
    } else {
      part.set(head.subarray(0, needed), written);
      pendingChunks[0] = head.subarray(needed);
      written += needed;
    }
  }

  return part;
}

export async function uploadCompressedStreamToR2({
  bucket,
  key,
  compressedStream,
  httpMetadata,
  baseCustomMetadata,
  getOriginalSize,
  multipartPartSize = DEFAULT_R2_MULTIPART_SIZE,
}) {
  const normalizedPartSize =
    Number.isInteger(multipartPartSize) && multipartPartSize > 0
      ? multipartPartSize
      : DEFAULT_R2_MULTIPART_SIZE;
  const reader = compressedStream.getReader();
  const supportsMultipart = typeof bucket.createMultipartUpload === 'function';
  const pendingChunks = [];
  let pendingBytes = 0;
  let totalBytes = 0;
  let multipart = null;
  const uploadedParts = [];
  let partNumber = 1;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;

      const bytes = toUint8Array(value);
      if (bytes.byteLength === 0) continue;

      pendingChunks.push(bytes);
      pendingBytes += bytes.byteLength;
      totalBytes += bytes.byteLength;

      // Cloudflare R2 Multipart Upload 强制要求所有非末片严格等长（且 >= 5 MiB），
      // 因此必须按 normalizedPartSize 精确切片，将余量留给后续分片。
      while (supportsMultipart && pendingBytes >= normalizedPartSize) {
        if (!multipart) {
          multipart = await bucket.createMultipartUpload(key, {
            httpMetadata,
            customMetadata: {
              ...baseCustomMetadata,
              originalSize: 'streamed',
              compressedSize: 'streamed',
            },
          });
        }
        const partData = takeExactBytes(pendingChunks, normalizedPartSize);
        pendingBytes -= partData.byteLength;
        const part = await multipart.uploadPart(partNumber, partData);
        uploadedParts.push(part);
        partNumber += 1;
      }
    }

    if (multipart) {
      if (pendingBytes > 0) {
        const finalPartData = concatUint8Arrays(pendingChunks, pendingBytes);
        const part = await multipart.uploadPart(partNumber, finalPartData);
        uploadedParts.push(part);
      }
      await multipart.complete(uploadedParts);
      return totalBytes;
    }

    const payload = concatUint8Arrays(pendingChunks, pendingBytes);
    await bucket.put(key, payload, {
      httpMetadata,
      customMetadata: {
        ...baseCustomMetadata,
        originalSize: String(getOriginalSize()),
        compressedSize: String(payload.byteLength),
      },
    });
    return payload.byteLength;
  } catch (err) {
    if (multipart && typeof multipart.abort === 'function') {
      await multipart.abort().catch(() => {});
    }
    throw err;
  } finally {
    reader.releaseLock?.();
  }
}

/**
 * 列出所有备份对象（按 backup_ 前缀并分页遍历）
 * @param {Object} bucket - R2_BACKUP_BUCKET 绑定
 * @param {Object} [options]
 * @param {string} [options.prefix='backup_']
 * @returns {Promise<Array>}
 */
export async function listAllBackupObjects(bucket, { prefix = 'backup_' } = {}) {
  const objects = [];
  let cursor;
  let pages = 0;

  do {
    const list = await bucket.list({
      prefix,
      ...(cursor ? { cursor } : {}),
    });
    if (Array.isArray(list?.objects)) {
      objects.push(...list.objects);
    }
    cursor = list?.truncated ? list.cursor : undefined;
    pages += 1;
  } while (cursor && pages < MAX_BACKUP_LIST_PAGES);

  return objects;
}

/**
 * 执行备份到 R2（兼容 Workers 定长 put 与大库 Multipart 流式上传）
 * @param {Object} env - Cloudflare 环境变量
 * @param {Object} [options]
 * @returns {Promise<Object>} 备份结果
 */
export async function performStreamingBackup(env, options = {}) {
  const { results: rawTables } = await env.DB.prepare(
    `
        SELECT name, sql FROM sqlite_schema
        WHERE type ='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'
    `
  ).all();
  const tableEntries = filterBackupTables(rawTables || []);

  const metadataJson = JSON.stringify({
    timestamp: now(),
    createdAt: new Date().toISOString(),
    version: '1.1',
  });

  let totalOriginalSize = 0;
  let totalCompressedSize = 0;
  const sourceStream = createEncodedTextStream(
    createBackupJsonChunks(env, tableEntries, metadataJson),
    (bytes) => {
      totalOriginalSize += bytes;
    }
  );
  const compressedStream = sourceStream
    .pipeThrough(new CompressionStream('gzip'))
    .pipeThrough(
      createByteCounter((bytes) => {
        totalCompressedSize += bytes;
      })
    );

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filename = `backup_${timestamp}.json.gz`;
  const key = filename;

  const uploadedSize = await uploadCompressedStreamToR2({
    bucket: env.R2_BACKUP_BUCKET,
    key,
    compressedStream,
    httpMetadata: {
      contentType: 'application/gzip',
      contentDisposition: `attachment; filename="${filename}"`,
    },
    baseCustomMetadata: {
      type: 'auto-backup',
      timestamp: String(now()),
      tables: String(tableEntries.length),
    },
    getOriginalSize: () => totalOriginalSize,
    multipartPartSize: options.multipartPartSize || DEFAULT_R2_MULTIPART_SIZE,
  });

  return {
    filename,
    key,
    tables: tableEntries.length,
    originalSize: totalOriginalSize,
    compressedSize: totalCompressedSize || uploadedSize,
  };
}

/**
 * 自动清理旧备份（保留最近 N 个）
 * @param {Object} env - 环境
 * @param {number} keepCount - 保留数量
 */
export async function cleanupOldBackups(env, keepCount = 7) {
  const objects = await listAllBackupObjects(env.R2_BACKUP_BUCKET);
  if (objects.length <= keepCount) return 0;

  // 按上传时间排序 (由旧到新)
  const sorted = objects.sort((a, b) => new Date(a.uploaded) - new Date(b.uploaded));
  const toDelete = sorted.slice(0, sorted.length - keepCount);

  if (toDelete.length > 0) {
    await Promise.all(toDelete.map((obj) => env.R2_BACKUP_BUCKET.delete(obj.key)));
  }

  return toDelete.length;
}
