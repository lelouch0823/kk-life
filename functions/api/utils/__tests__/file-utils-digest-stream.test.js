import crypto from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { storeFile } from '../file-utils.js';

describe('storeFile with Cloudflare workerd crypto.DigestStream', () => {
  const originalDigestStream = globalThis.crypto?.DigestStream;

  afterEach(() => {
    if (globalThis.crypto) {
      if (originalDigestStream === undefined) {
        delete globalThis.crypto.DigestStream;
      } else {
        globalThis.crypto.DigestStream = originalDigestStream;
      }
    }
    vi.restoreAllMocks();
  });

  it('does not double-hash the raw SHA-256 ArrayBuffer returned by DigestStream.digest', async () => {
    const payloadBytes = new TextEncoder().encode('fake-webp-binary-payload');
    const expectedHex = crypto.createHash('sha256').update(payloadBytes).digest('hex');

    // Simulate Cloudflare workerd crypto.DigestStream: .digest resolves to raw 32-byte digest ArrayBuffer
    class MockDigestStream extends WritableStream {
      constructor(algorithm) {
        const chunks = [];
        let resolveDigest;
        const digestPromise = new Promise((resolve) => {
          resolveDigest = resolve;
        });
        super({
          write(chunk) {
            chunks.push(Buffer.from(chunk));
          },
          close() {
            const raw = crypto
              .createHash(algorithm.toLowerCase().replace('-', ''))
              .update(Buffer.concat(chunks))
              .digest();
            resolveDigest(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
          },
        });
        this.digest = digestPromise;
      }
    }

    globalThis.crypto.DigestStream = MockDigestStream;

    const putSpy = vi.fn().mockResolvedValue(undefined);
    const mockDb = {
      prepare(sql) {
        return {
          bind() {
            return {
              async first() {
                if (sql.includes('FROM files')) return null;
                if (sql.includes('FROM blobs')) return null;
                return null;
              },
              async run() {
                return { success: true, meta: { changes: 1 } };
              },
            };
          },
        };
      },
    };

    const env = {
      DB: mockDb,
      R2_BUCKET: { put: putSpy, delete: vi.fn() },
    };

    const file = new File([payloadBytes], 'sample.webp', { type: 'image/webp' });
    if (typeof file.stream !== 'function') {
      file.stream = () =>
        new ReadableStream({
          start(controller) {
            controller.enqueue(payloadBytes);
            controller.close();
          },
        });
    }
    const result = await storeFile(env, file, {
      contentHash: expectedHex,
      folderId: 'products',
      createdBy: 'admin',
    });

    expect(result.storageKey).toMatch(new RegExp(`^cas/${expectedHex}/[0-9a-f-]{36}$`, 'i'));
    expect(putSpy).toHaveBeenCalledTimes(1);
    expect(putSpy.mock.calls[0][0]).toBe(result.storageKey);
  });
});
