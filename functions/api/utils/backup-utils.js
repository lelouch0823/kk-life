/**
 * 数据库备份核心工具
 * 提供数据导出、压缩以及自动清理旧备份的功能。
 *
 * SOTA 优化：
 * - 自动排除 FTS5 虚表及其影子表、以及 d1_migrations / sqlite_* / _cf_* 内部表
 * - 对 BLOB 列（如 product_image_embeddings.vector_int8）使用显式无损标记
 *   { __d1_blob_base64__: '<base64>' }，与 scripts/restore.js 联动无损还原
 * - 首轮 rowid 游标不预设 rowid > 0，兼容 INTEGER PRIMARY KEY <= 0 的记录
 * - 对 WITHOUT ROWID 表自动降级带确定性 ORDER BY 的 OFFSET 分页，避免 `no such column: rowid`
 * - 小于 5 MiB 时输出定长 Uint8Array 经 R2Bucket.put 上传；超过 5 MiB 且支持
 *   R2 Multipart Upload 时自动分片流式上传，兼容 Cloudflare Workers 定长约束且避免 OOM
 * - cleanupOldBackups 使用 R2 批量 bucket.delete(keys) 按 1000 分块顺序删除，控制并发
 */

import { now } from './id.js';

export const BLOB_BASE64_MARKER = '__d1_blob_base64__';

const BACKUP_PAGE_LIMIT = 500;
const DEFAULT_R2_MULTIPART_SIZE = 5 * 1024 * 1024; // R2 非末片最小 5 MiB
const R2_DELETE_BATCH_SIZE = 1000;
const MAX_BACKUP_LIST_PAGES = 50;
const FTS5_SHADOW_SUFFIXES = ['_data', '_idx', '_content', '_docsize', '_config'];
const FTS5_NAME_PATTERN = /_fts(?:_(?:data|idx|content|docsize|config))?$/i;
const TABLE_CONSTRAINT_PREFIX_RE = /^(?:CONSTRAINT|PRIMARY|UNIQUE|CHECK|FOREIGN)\b/i;

function quoteSqlIdentifier(identifier) {
  return `"${String(identifier).replace(/"/g, '""')}"`;
}

function unquoteSqlIdentifier(raw) {
  const trimmed = String(raw || '').trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/""/g, '"');
  }
  if (trimmed.startsWith('`') && trimmed.endsWith('`') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/``/g, '`');
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']') && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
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
 * 提取 CREATE TABLE (...) 最外层括号内的顶层逗号分隔定义项（正确跳过注释、引号与嵌套括号）
 * @param {string} schemaSql
 * @returns {string[]}
 */
function splitTableDefinitionItems(schemaSql) {
  const text = String(schemaSql || '');
  const openIdx = text.indexOf('(');
  if (openIdx === -1) return [];

  const items = [];
  let depth = 0;
  let current = '';
  let i = openIdx;

  while (i < text.length) {
    const ch = text[i];
    const next = i + 1 < text.length ? text[i + 1] : '';

    // 跳过单行注释 -- ...
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < text.length && text[i] !== '\n') i += 1;
      current += ' ';
      continue;
    }

    // 跳过块注释 /* ... */
    if (ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i = i + 1 < text.length ? i + 2 : text.length;
      current += ' ';
      continue;
    }

    // 保留单引号字符串字面量
    if (ch === "'") {
      let literal = ch;
      i += 1;
      while (i < text.length) {
        literal += text[i];
        if (text[i] === "'") {
          if (i + 1 < text.length && text[i + 1] === "'") {
            literal += text[i + 1];
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      if (depth >= 1) current += literal;
      continue;
    }

    // 保留双引号/反引号标识符
    if (ch === '"' || ch === '`') {
      const quote = ch;
      let ident = ch;
      i += 1;
      while (i < text.length) {
        ident += text[i];
        if (text[i] === quote) {
          if (i + 1 < text.length && text[i + 1] === quote) {
            ident += text[i + 1];
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      if (depth >= 1) current += ident;
      continue;
    }

    if (ch === '(') {
      depth += 1;
      if (depth > 1) current += ch;
      i += 1;
      continue;
    }

    if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        if (current.trim()) items.push(current.trim());
        break;
      }
      if (depth >= 1) current += ch;
      i += 1;
      continue;
    }

    if (ch === ',' && depth === 1) {
      if (current.trim()) items.push(current.trim());
      current = '';
      i += 1;
      continue;
    }

    if (depth >= 1) current += ch;
    i += 1;
  }

  return items;
}

/**
 * 从 CREATE TABLE DDL 中提取声明为 BLOB 类型的列名集合
 * @param {string} schemaSql
 * @returns {Set<string>}
 */
export function extractBlobColumnsFromSchema(schemaSql) {
  const blobColumns = new Set();
  for (const item of splitTableDefinitionItems(schemaSql)) {
    if (TABLE_CONSTRAINT_PREFIX_RE.test(item)) continue;
    const match = /^(?:"(?:[^"]|"")+"|`(?:[^`]|``)+`|\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_$]*)\s+([\s\S]+)$/.exec(
      item
    );
    if (!match) continue;
    const rawName = item.slice(0, item.length - match[1].length).trim();
    const rest = match[1];
    // 仅检查约束关键词之前或列类型声明中的 BLOB 亲和类型
    const typeSegment = rest.split(
      /\b(?:PRIMARY|NOT|NULL|UNIQUE|CHECK|DEFAULT|COLLATE|REFERENCES|GENERATED|AS)\b/i
    )[0];
    if (/\bBLOB\b/i.test(typeSegment)) {
      blobColumns.add(unquoteSqlIdentifier(rawName));
    }
  }
  return blobColumns;
}

/**
 * 从 CREATE TABLE DDL 中提取主键列名（用于 WITHOUT ROWID 降级 OFFSET 分页的确定性 ORDER BY）
 * @param {string} schemaSql
 * @returns {string[]}
 */
export function extractPrimaryKeyColumnsFromSchema(schemaSql) {
  const items = splitTableDefinitionItems(schemaSql);

  // 1) 表级 PRIMARY KEY (col1, col2)
  for (const item of items) {
    const pkMatch = /^(?:CONSTRAINT\s+(?:"(?:[^"]|"")+"|`(?:[^`]|``)+`|\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_$]*)\s+)?PRIMARY\s+KEY\s*\(([^)]+)\)/i.exec(
      item
    );
    if (pkMatch) {
      const cols = pkMatch[1]
        .split(',')
        .map((part) => {
          const identMatch = /^\s*("(?:[^"]|"")+"|`(?:[^`]|``)+`|\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_$]*)/.exec(
            part
          );
          return identMatch ? unquoteSqlIdentifier(identMatch[1]) : '';
        })
        .filter(Boolean);
      if (cols.length > 0) return cols;
    }
  }

  // 2) 列级 PRIMARY KEY
  for (const item of items) {
    if (TABLE_CONSTRAINT_PREFIX_RE.test(item)) continue;
    if (!/\bPRIMARY\s+KEY\b/i.test(item)) continue;
    const identMatch = /^("(?:[^"]|"")+"|`(?:[^`]|``)+`|\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_$]*)/.exec(
      item
    );
    if (identMatch) {
      return [unquoteSqlIdentifier(identMatch[1])];
    }
  }

  return [];
}

/**
 * 将 Uint8Array 安全编码为 Base64（兼容 Cloudflare Workers，无 Buffer 依赖，分块避免参数栈溢出）
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function bytesToBase64(bytes) {
  if (!bytes || bytes.byteLength === 0) return '';
  const CHUNK_SIZE = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += CHUNK_SIZE) {
    const slice = bytes.subarray(i, Math.min(i + CHUNK_SIZE, bytes.byteLength));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

/**
 * 编码单行记录，对二进制 BLOB 值输出显式无损包装对象 { __d1_blob_base64__: '<base64>' }
 * @param {Record<string, unknown>} row
 * @param {Set<string>} [blobColumns]
 * @returns {Record<string, unknown>}
 */
export function serializeBackupRow(row, blobColumns = new Set()) {
  if (!row || typeof row !== 'object') return row;
  let cloned = null;

  for (const [key, value] of Object.entries(row)) {
    if (value === null || value === undefined) continue;

    let encoded = null;
    if (value instanceof Uint8Array) {
      encoded = { [BLOB_BASE64_MARKER]: bytesToBase64(value) };
    } else if (ArrayBuffer.isView(value)) {
      encoded = {
        [BLOB_BASE64_MARKER]: bytesToBase64(
          new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
        ),
      };
    } else if (value instanceof ArrayBuffer) {
      encoded = { [BLOB_BASE64_MARKER]: bytesToBase64(new Uint8Array(value)) };
    } else if (blobColumns.has(key) && Array.isArray(value)) {
      // Cloudflare D1 JS 绑定将 SQLite BLOB 列返回为 number[] 字节数组
      encoded = { [BLOB_BASE64_MARKER]: bytesToBase64(Uint8Array.from(value)) };
    }

    if (encoded !== null) {
      if (!cloned) cloned = { ...row };
      cloned[key] = encoded;
    }
  }

  return cloned || row;
}

/**
 * 过滤可备份的真实业务表（排除 FTS5 虚表/影子表及 d1_migrations / sqlite_* / _cf_* 内部表）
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
    if (name === 'd1_migrations' || name.startsWith('sqlite_') || name.startsWith('_cf_')) {
      return false;
    }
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

async function* exportTableRowsWithOffset(env, quotedTable, schema, blobColumns) {
  let offset = 0;
  let hasRows = false;
  const pkCols = extractPrimaryKeyColumnsFromSchema(schema);
  const orderByClause =
    pkCols.length > 0 ? pkCols.map((col) => `${quoteSqlIdentifier(col)} ASC`).join(', ') : '1 ASC';

  while (true) {
    const { results } = await env.DB.prepare(
      `SELECT * FROM ${quotedTable} ORDER BY ${orderByClause} LIMIT ? OFFSET ?`
    )
      .bind(BACKUP_PAGE_LIMIT, offset)
      .all();

    if (!results || results.length === 0) break;

    for (const row of results) {
      const serialized = serializeBackupRow(row, blobColumns);
      yield `${hasRows ? ',' : ''}${JSON.stringify(serialized)}`;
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
    const blobColumns = extractBlobColumnsFromSchema(schema);
    const tablePrefix = `${i > 0 ? ',' : ''}${JSON.stringify(table)}:{"schema":${JSON.stringify(
      schema
    )},"rows":[`;
    yield tablePrefix;

    const quotedTable = quoteSqlIdentifier(table);
    if (isWithoutRowidSql(schema)) {
      yield* exportTableRowsWithOffset(env, quotedTable, schema, blobColumns);
      yield ']}';
      continue;
    }

    let hasRows = false;
    // rowid keyset 翻页：首轮不加 rowid > 0 假设（兼容 INTEGER PRIMARY KEY <= 0），
    // 仅从第二页起基于前批末行 lastRowid 追加 WHERE rowid > ?
    let lastRowid = null;
    let fallbackToOffset = false;

    while (true) {
      let results;
      try {
        const statement =
          lastRowid === null
            ? env.DB.prepare(
                `SELECT * FROM (SELECT *, rowid AS __rk FROM ${quotedTable} ORDER BY rowid ASC LIMIT ?)`
              ).bind(BACKUP_PAGE_LIMIT)
            : env.DB.prepare(
                `SELECT * FROM (SELECT *, rowid AS __rk FROM ${quotedTable} WHERE rowid > ? ORDER BY rowid ASC LIMIT ?)`
              ).bind(lastRowid, BACKUP_PAGE_LIMIT);
        const queryRes = await statement.all();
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
        const rk = Number(__rk);
        if (Number.isFinite(rk) && (lastRowid === null || rk > lastRowid)) {
          lastRowid = rk;
        }
        const serialized = serializeBackupRow(rowData, blobColumns);
        yield `${hasRows ? ',' : ''}${JSON.stringify(serialized)}`;
        hasRows = true;
      }

      if (results.length < BACKUP_PAGE_LIMIT) break;
    }

    if (fallbackToOffset) {
      yield* exportTableRowsWithOffset(env, quotedTable, schema, blobColumns);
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

export const MIN_R2_MULTIPART_SIZE = 5 * 1024 * 1024;

export async function uploadCompressedStreamToR2({
  bucket,
  key,
  compressedStream,
  httpMetadata,
  baseCustomMetadata,
  getOriginalSize,
  multipartPartSize = DEFAULT_R2_MULTIPART_SIZE,
  enforceMinPartSize = false,
}) {
  if (
    multipartPartSize !== undefined &&
    (!Number.isInteger(multipartPartSize) || multipartPartSize <= 0)
  ) {
    throw new RangeError(`multipartPartSize must be a positive integer, received: ${multipartPartSize}`);
  }
  if (enforceMinPartSize && multipartPartSize < MIN_R2_MULTIPART_SIZE) {
    throw new RangeError(
      `Cloudflare R2 multipart part size must be >= ${MIN_R2_MULTIPART_SIZE} bytes, received: ${multipartPartSize}`
    );
  }
  const normalizedPartSize = multipartPartSize || DEFAULT_R2_MULTIPART_SIZE;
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
    // CAT-11：异常退出前显式 cancel reader 释放上游 CompressionStream 与 D1 异步生成器
    await reader.cancel?.(err).catch(() => {});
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
        WHERE type ='table'
          AND name NOT LIKE 'sqlite_%'
          AND name NOT LIKE '_cf_%'
          AND name != 'd1_migrations'
    `
  ).all();
  const tableEntries = filterBackupTables(rawTables || []);

  const metadataJson = JSON.stringify({
    timestamp: now(),
    createdAt: new Date().toISOString(),
    version: '1.2',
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
 * 自动清理旧备份（保留最近 N 个；采用 R2 批量 bucket.delete(keys) 按 1000 分块控制并发）
 * @param {Object} env - 环境
 * @param {number} keepCount - 保留数量
 */
export async function cleanupOldBackups(env, keepCount = 7) {
  const safeKeepCount = Math.max(0, Number.isFinite(Number(keepCount)) ? Math.floor(Number(keepCount)) : 7);
  const objects = await listAllBackupObjects(env.R2_BACKUP_BUCKET);
  if (objects.length <= safeKeepCount) return 0;

  // 按上传时间排序 (由旧到新)
  const sorted = [...objects].sort((a, b) => new Date(a.uploaded) - new Date(b.uploaded));
  const toDeleteKeys = sorted.slice(0, sorted.length - safeKeepCount).map((obj) => obj.key);

  for (let i = 0; i < toDeleteKeys.length; i += R2_DELETE_BATCH_SIZE) {
    const keyChunk = toDeleteKeys.slice(i, i + R2_DELETE_BATCH_SIZE);
    await env.R2_BACKUP_BUCKET.delete(keyChunk);
  }

  return toDeleteKeys.length;
}
