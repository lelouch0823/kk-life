import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  now: vi.fn(),
}));

vi.mock('../id.js', async () => {
  const actual = await vi.importActual('../id.js');
  return {
    ...actual,
    now: (...args) => mocks.now(...args),
  };
});

import {
  cleanupOldBackups,
  filterBackupTables,
  listAllBackupObjects,
  performStreamingBackup,
  uploadCompressedStreamToR2,
} from '../backup-utils.js';

describe('backup utils', () => {
  const originalCompressionStream = globalThis.CompressionStream;
  const originalBlobStream = Blob.prototype.stream;
  const originalBlobArrayBuffer = Blob.prototype.arrayBuffer;

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-18T08:00:00.000Z'));
    mocks.now.mockReset().mockReturnValue(1700000000000);
    globalThis.CompressionStream = class CompressionStreamMock {
      constructor() {
        return new TransformStream();
      }
    };
    Blob.prototype.stream = function stream() {
      const blob = this;
      return new ReadableStream({
        async start(controller) {
          controller.enqueue(new Uint8Array(await blob.arrayBuffer()));
          controller.close();
        },
      });
    };
    Blob.prototype.arrayBuffer = async function arrayBuffer() {
      return new Uint8Array().buffer;
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.CompressionStream = originalCompressionStream;
    Blob.prototype.stream = originalBlobStream;
    Blob.prototype.arrayBuffer = originalBlobArrayBuffer;
  });

  it('exports table schemas and paginated rows into a fixed-length Uint8Array gzip backup uploaded to R2', async () => {
    const put = vi.fn(async (_key, body) => {
      expect(body).toBeInstanceOf(Uint8Array);
      expect(body.byteLength).toBeGreaterThan(0);
    });
    const env = {
      DB: {
        prepare: vi.fn((sql) => {
          if (sql.includes("WHERE type ='table'")) {
            return {
              all: vi.fn(async () => ({
                results: [
                  { name: 'orders', sql: 'CREATE TABLE orders (id INT)' },
                  { name: 'customers', sql: 'CREATE TABLE customers (id TEXT)' },
                ],
              })),
            };
          }

          if (sql.includes('FROM "orders"')) {
            return {
              bind: vi.fn((lastRowid) => ({
                all: vi.fn(async () => ({
                  results: lastRowid === 0 ? [{ id: 1, __rk: 1 }, { id: 2, __rk: 2 }] : [],
                })),
              })),
            };
          }

          if (sql.includes('FROM "customers"')) {
            return {
              bind: vi.fn((lastRowid) => ({
                all: vi.fn(async () => ({
                  results: lastRowid === 0 ? [{ id: 'c-1', __rk: 1 }] : [],
                })),
              })),
            };
          }

          throw new Error(`Unexpected SQL: ${sql}`);
        }),
      },
      R2_BACKUP_BUCKET: {
        put,
      },
    };

    const result = await performStreamingBackup(env);

    expect(result).toEqual({
      filename: 'backup_2026-04-18T08-00-00-000Z.json.gz',
      key: 'backup_2026-04-18T08-00-00-000Z.json.gz',
      tables: 2,
      originalSize: expect.any(Number),
      compressedSize: expect.any(Number),
    });
    expect(result.compressedSize).toBeGreaterThan(0);
    expect(put).toHaveBeenCalledWith(
      'backup_2026-04-18T08-00-00-000Z.json.gz',
      expect.any(Uint8Array),
      expect.objectContaining({
        httpMetadata: {
          contentType: 'application/gzip',
          contentDisposition: 'attachment; filename="backup_2026-04-18T08-00-00-000Z.json.gz"',
        },
        customMetadata: expect.objectContaining({
          type: 'auto-backup',
          timestamp: '1700000000000',
          tables: '2',
          compressedSize: String(result.compressedSize),
        }),
      })
    );
  });

  it('excludes FTS5 virtual tables and their shadow tables while exporting WITHOUT ROWID tables via OFFSET', async () => {
    const filtered = filterBackupTables([
      { name: 'orders', sql: 'CREATE TABLE orders (id TEXT)' },
      { name: 'orders_fts', sql: 'CREATE VIRTUAL TABLE orders_fts USING fts5(content)' },
      { name: 'orders_fts_data', sql: 'CREATE TABLE orders_fts_data(id INTEGER PRIMARY KEY, block BLOB)' },
      { name: 'orders_fts_idx', sql: 'CREATE TABLE orders_fts_idx(segid, term, pgno, PRIMARY KEY(segid, term)) WITHOUT ROWID' },
      { name: 'orders_fts_config', sql: 'CREATE TABLE orders_fts_config(k PRIMARY KEY, v) WITHOUT ROWID' },
      { name: 'orders_fts_docsize', sql: 'CREATE TABLE orders_fts_docsize(id INTEGER PRIMARY KEY, sz BLOB)' },
      { name: 'orders_fts_content', sql: 'CREATE TABLE orders_fts_content(id INTEGER PRIMARY KEY, c0)' },
      { name: 'kv_without_rowid', sql: 'CREATE TABLE kv_without_rowid (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID' },
    ]);
    expect(filtered.map((t) => t.name)).toEqual(['orders', 'kv_without_rowid']);

    let uploadedText = '';
    const put = vi.fn(async (_key, body) => {
      uploadedText = new TextDecoder().decode(body);
    });
    const env = {
      DB: {
        prepare: vi.fn((sql) => {
          if (sql.includes("WHERE type ='table'")) {
            return {
              all: vi.fn(async () => ({
                results: [
                  { name: 'products_fts', sql: 'CREATE VIRTUAL TABLE products_fts USING fts5(name)' },
                  { name: 'products_fts_config', sql: 'CREATE TABLE products_fts_config(k PRIMARY KEY, v) WITHOUT ROWID' },
                  { name: 'kv_without_rowid', sql: 'CREATE TABLE kv_without_rowid (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID' },
                  { name: 'fallback_table', sql: 'CREATE TABLE fallback_table (k TEXT PRIMARY KEY)' },
                ],
              })),
            };
          }
          if (sql.includes('FROM "kv_without_rowid"') && sql.includes('LIMIT ? OFFSET ?')) {
            return {
              bind: vi.fn((_limit, offset) => ({
                all: vi.fn(async () => ({
                  results: offset === 0 ? [{ k: 'a', v: '1' }] : [],
                })),
              })),
            };
          }
          if (sql.includes('FROM "fallback_table"') && sql.includes('rowid')) {
            return {
              bind: vi.fn(() => ({
                all: vi.fn(async () => {
                  throw new Error('D1_ERROR: no such column: rowid');
                }),
              })),
            };
          }
          if (sql.includes('FROM "fallback_table"') && sql.includes('LIMIT ? OFFSET ?')) {
            return {
              bind: vi.fn((_limit, offset) => ({
                all: vi.fn(async () => ({
                  results: offset === 0 ? [{ k: 'b' }] : [],
                })),
              })),
            };
          }
          throw new Error(`Unexpected SQL: ${sql}`);
        }),
      },
      R2_BACKUP_BUCKET: { put },
    };

    const result = await performStreamingBackup(env);
    expect(result.tables).toBe(2);
    const parsed = JSON.parse(uploadedText);
    expect(Object.keys(parsed.data)).toEqual(['kv_without_rowid', 'fallback_table']);
    expect(parsed.data.kv_without_rowid.rows).toEqual([{ k: 'a', v: '1' }]);
    expect(parsed.data.fallback_table.rows).toEqual([{ k: 'b' }]);
  });

  it('uses R2 multipart upload when compressed backup exceeds multipart part size', async () => {
    const uploadPart = vi.fn(async (partNumber, data) => ({
      partNumber,
      etag: `etag-${partNumber}`,
      size: data.byteLength,
    }));
    const complete = vi.fn(async () => {});
    const createMultipartUpload = vi.fn(async () => ({
      uploadPart,
      complete,
      abort: vi.fn(async () => {}),
    }));
    const put = vi.fn();

    const env = {
      DB: {
        prepare: vi.fn((sql) => {
          if (sql.includes("WHERE type ='table'")) {
            return {
              all: vi.fn(async () => ({
                results: [{ name: 'orders', sql: 'CREATE TABLE orders (id INT)' }],
              })),
            };
          }
          if (sql.includes('FROM "orders"')) {
            return {
              bind: vi.fn((lastRowid) => ({
                all: vi.fn(async () => ({
                  results:
                    lastRowid === 0
                      ? [{ id: 1, payload: 'x'.repeat(200), __rk: 1 }]
                      : [],
                })),
              })),
            };
          }
          throw new Error(`Unexpected SQL: ${sql}`);
        }),
      },
      R2_BACKUP_BUCKET: {
        put,
        createMultipartUpload,
      },
    };

    const result = await performStreamingBackup(env, { multipartPartSize: 64 });
    expect(createMultipartUpload).toHaveBeenCalledTimes(1);
    expect(uploadPart).toHaveBeenCalled();
    expect(complete).toHaveBeenCalledTimes(1);
    expect(put).not.toHaveBeenCalled();
    expect(result.compressedSize).toBeGreaterThan(64);
  });

  it('slices irregular gzip stream chunks into strictly equal-length non-trailing R2 multipart parts (>= 3 parts) and round-trips JSON', async () => {
    globalThis.CompressionStream = originalCompressionStream;

    const uploadedBuffers = [];
    const uploadPart = vi.fn(async (partNumber, data) => {
      expect(data).toBeInstanceOf(Uint8Array);
      uploadedBuffers.push({ partNumber, data: new Uint8Array(data) });
      return { partNumber, etag: `etag-${partNumber}` };
    });
    const complete = vi.fn(async () => {});
    const createMultipartUpload = vi.fn(async () => ({
      uploadPart,
      complete,
      abort: vi.fn(async () => {}),
    }));

    // 构造多行高熵数据，确保真实 gzip 压缩后跨越 >= 3 个 128 字节分片
    const sampleRows = Array.from({ length: 18 }, (_, index) => ({
      id: index + 1,
      code: `ORD-${index + 1}-${((index * 7919 + 104729) % 99991).toString(36)}`,
      note: Array.from(
        { length: 48 },
        (__, c) => String.fromCharCode(33 + ((index * 37 + c * 17 + c * c) % 90))
      ).join(''),
      __rk: index + 1,
    }));

    const env = {
      DB: {
        prepare: vi.fn((sql) => {
          if (sql.includes("WHERE type ='table'")) {
            return {
              all: vi.fn(async () => ({
                results: [{ name: 'orders', sql: 'CREATE TABLE orders (id INT, code TEXT, note TEXT)' }],
              })),
            };
          }
          if (sql.includes('FROM "orders"')) {
            return {
              bind: vi.fn((lastRowid) => ({
                all: vi.fn(async () => ({
                  results: lastRowid === 0 ? sampleRows : [],
                })),
              })),
            };
          }
          throw new Error(`Unexpected SQL: ${sql}`);
        }),
      },
      R2_BACKUP_BUCKET: {
        put: vi.fn(),
        createMultipartUpload,
      },
    };

    const partSize = 128;
    const result = await performStreamingBackup(env, { multipartPartSize: partSize });

    expect(createMultipartUpload).toHaveBeenCalledTimes(1);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(uploadedBuffers.length).toBeGreaterThanOrEqual(3);

    const nonTrailingLengths = uploadedBuffers.slice(0, -1).map((p) => p.data.byteLength);
    expect(nonTrailingLengths.every((len) => len === partSize)).toBe(true);
    const trailingLength = uploadedBuffers[uploadedBuffers.length - 1].data.byteLength;
    expect(trailingLength).toBeGreaterThan(0);
    expect(trailingLength).toBeLessThanOrEqual(partSize);

    // 合并所有分片并解压验证 JSON 完整一致
    const totalLength = uploadedBuffers.reduce((sum, p) => sum + p.data.byteLength, 0);
    expect(totalLength).toBe(result.compressedSize);
    const combined = new Uint8Array(totalLength);
    let offset = 0;
    for (const part of uploadedBuffers) {
      combined.set(part.data, offset);
      offset += part.data.byteLength;
    }

    const decompressedStream = new ReadableStream({
      start(controller) {
        controller.enqueue(combined);
        controller.close();
      },
    }).pipeThrough(new globalThis.DecompressionStream('gzip'));

    const restoredText = await new Response(decompressedStream).text();
    const restored = JSON.parse(restoredText);
    expect(restored.data.orders.rows).toEqual(
      sampleRows.map(({ __rk: _ignored, ...row }) => row)
    );
  });

  it('enforces equal non-trailing part sizes when upstream yields wildly varying chunk lengths (oversized + tiny chunks)', async () => {
    const payloadObj = {
      version: '2.0',
      records: Array.from({ length: 24 }, (_, i) => ({
        id: i + 1,
        token: `${i}-${((i * 48271 + 9973) % 1000003).toString(36)}`,
        blob: Array.from(
          { length: 40 },
          (__, j) => String.fromCharCode(48 + ((i * 29 + j * 13 + j * j) % 74))
        ).join(''),
      })),
    };
    const rawBytes = new TextEncoder().encode(JSON.stringify(payloadObj));
    const gzipStream = new ReadableStream({
      start(controller) {
        controller.enqueue(rawBytes);
        controller.close();
      },
    }).pipeThrough(new originalCompressionStream('gzip'));
    const fullGzip = new Uint8Array(await new Response(gzipStream).arrayBuffer());

    // 刻意按不等长（含跨多片超大块 287B 与微小碎块 3B/17B）切片喂入
    const irregularSizes = [17, 287, 3, 141, 11, 205, 9];
    const irregularChunks = [];
    let cursor = 0;
    let sizeIdx = 0;
    while (cursor < fullGzip.byteLength) {
      const nextLen = irregularSizes[sizeIdx % irregularSizes.length];
      irregularChunks.push(fullGzip.subarray(cursor, Math.min(cursor + nextLen, fullGzip.byteLength)));
      cursor += nextLen;
      sizeIdx += 1;
    }

    const uploadedBuffers = [];
    const uploadPart = vi.fn(async (partNumber, data) => {
      uploadedBuffers.push({ partNumber, data: new Uint8Array(data) });
      return { partNumber, etag: `etag-${partNumber}` };
    });
    const complete = vi.fn(async () => {});
    const bucket = {
      put: vi.fn(),
      createMultipartUpload: vi.fn(async () => ({
        uploadPart,
        complete,
        abort: vi.fn(async () => {}),
      })),
    };

    const partSize = 100;
    const totalWritten = await uploadCompressedStreamToR2({
      bucket,
      key: 'backup_irregular.json.gz',
      compressedStream: new ReadableStream({
        start(controller) {
          for (const chunk of irregularChunks) {
            controller.enqueue(chunk);
          }
          controller.close();
        },
      }),
      httpMetadata: { contentType: 'application/gzip' },
      baseCustomMetadata: { version: '2.0' },
      getOriginalSize: () => rawBytes.byteLength,
      multipartPartSize: partSize,
    });

    expect(totalWritten).toBe(fullGzip.byteLength);
    expect(uploadedBuffers.length).toBeGreaterThanOrEqual(4);
    expect(uploadedBuffers.map((p) => p.partNumber)).toEqual(
      uploadedBuffers.map((_, idx) => idx + 1)
    );

    const nonTrailingSizes = uploadedBuffers.slice(0, -1).map((p) => p.data.byteLength);
    expect(new Set(nonTrailingSizes)).toEqual(new Set([partSize]));
    const lastSize = uploadedBuffers[uploadedBuffers.length - 1].data.byteLength;
    expect(lastSize).toBeGreaterThan(0);
    expect(lastSize).toBeLessThanOrEqual(partSize);

    const merged = new Uint8Array(totalWritten);
    let offset = 0;
    for (const part of uploadedBuffers) {
      merged.set(part.data, offset);
      offset += part.data.byteLength;
    }
    const restoredStream = new ReadableStream({
      start(controller) {
        controller.enqueue(merged);
        controller.close();
      },
    }).pipeThrough(new globalThis.DecompressionStream('gzip'));
    const restoredObj = JSON.parse(await new Response(restoredStream).text());
    expect(restoredObj).toEqual(payloadObj);
  });

  it('does not materialize the compressed backup with Blob.arrayBuffer', async () => {
    Blob.prototype.arrayBuffer = vi.fn(async () => {
      throw new Error('Blob.arrayBuffer should not be used for streaming backups');
    });
    const put = vi.fn(async (_key, body) => {
      expect(body).toBeInstanceOf(Uint8Array);
    });
    const env = {
      DB: {
        prepare: vi.fn((sql) => {
          if (sql.includes("WHERE type ='table'")) {
            return {
              all: vi.fn(async () => ({
                results: [{ name: 'orders', sql: 'CREATE TABLE orders (...)' }],
              })),
            };
          }

          if (sql.includes('FROM "orders"')) {
            return {
              bind: vi.fn((lastRowid) => ({
                all: vi.fn(async () => ({
                  results: lastRowid === 0 ? [{ id: 1, __rk: 1 }] : [],
                })),
              })),
            };
          }

          throw new Error(`Unexpected SQL: ${sql}`);
        }),
      },
      R2_BACKUP_BUCKET: {
        put,
      },
    };

    await expect(performStreamingBackup(env)).resolves.toEqual(
      expect.objectContaining({
        filename: 'backup_2026-04-18T08-00-00-000Z.json.gz',
      })
    );
    expect(Blob.prototype.arrayBuffer).not.toHaveBeenCalled();
  });

  it('paginates R2 backup listing with backup_ prefix', async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce({
        objects: [{ key: 'backup_1.json.gz', uploaded: '2026-04-01T00:00:00.000Z' }],
        truncated: true,
        cursor: 'page-2',
      })
      .mockResolvedValueOnce({
        objects: [{ key: 'backup_2.json.gz', uploaded: '2026-04-02T00:00:00.000Z' }],
        truncated: false,
      });

    const objects = await listAllBackupObjects({ list });
    expect(objects).toHaveLength(2);
    expect(list).toHaveBeenNthCalledWith(1, { prefix: 'backup_' });
    expect(list).toHaveBeenNthCalledWith(2, { prefix: 'backup_', cursor: 'page-2' });
  });

  it('deletes only the oldest backups beyond the retention count', async () => {
    const deleteSpy = vi.fn(async () => {});
    const env = {
      R2_BACKUP_BUCKET: {
        list: vi.fn(async () => ({
          objects: [
            { key: 'a', uploaded: '2026-04-01T00:00:00.000Z' },
            { key: 'b', uploaded: '2026-04-02T00:00:00.000Z' },
            { key: 'c', uploaded: '2026-04-03T00:00:00.000Z' },
          ],
        })),
        delete: deleteSpy,
      },
    };

    await expect(cleanupOldBackups(env, 1)).resolves.toBe(2);
    expect(deleteSpy).toHaveBeenCalledTimes(2);
    expect(deleteSpy).toHaveBeenNthCalledWith(1, 'a');
    expect(deleteSpy).toHaveBeenNthCalledWith(2, 'b');
  });

  it('returns zero when cleanup has nothing to delete', async () => {
    const env = {
      R2_BACKUP_BUCKET: {
        list: vi.fn(async () => ({
          objects: [{ key: 'only', uploaded: '2026-04-01T00:00:00.000Z' }],
        })),
        delete: vi.fn(async () => {}),
      },
    };

    await expect(cleanupOldBackups(env, 7)).resolves.toBe(0);
    expect(env.R2_BACKUP_BUCKET.delete).not.toHaveBeenCalled();
  });
});
