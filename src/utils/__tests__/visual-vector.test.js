import { describe, expect, it } from 'vitest';
import {
  classifyVisualSimilarityTier,
  cosineSimilarityInt8,
  decodeInt8VectorFromBase64,
  decodeVisualSnapshot,
  detectImageMimeFromMagicBytes,
  encodeInt8VectorToBase64,
  encodeVisualSnapshot,
  quantizeUnitVectorToInt8,
  searchVisualSnapshot,
} from '../../../shared/utils/visual-vector.js';

describe('shared/utils/visual-vector', () => {
  it('validates image magic headers strictly and rejects spoofed SVG/HTML payloads', () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const webp = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0x12, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
    ]);
    const spoofedSvg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');

    expect(detectImageMimeFromMagicBytes(jpeg)).toBe('image/jpeg');
    expect(detectImageMimeFromMagicBytes(png)).toBe('image/png');
    expect(detectImageMimeFromMagicBytes(webp)).toBe('image/webp');
    expect(detectImageMimeFromMagicBytes(spoofedSvg)).toBeNull();
    expect(detectImageMimeFromMagicBytes(new Uint8Array([0xff, 0xd8]))).toBeNull();
  });

  it('quantizes float embeddings to unit Int8 vectors with <0.005 cosine error and round-trips Base64', () => {
    const dim = 512;
    const rawA = new Float32Array(dim);
    const rawB = new Float32Array(dim);
    let dot = 0;
    let na = 0;
    let nb = 0;
    for (let i = 0; i < dim; i += 1) {
      rawA[i] = Math.sin(i * 0.13) + 0.25 * Math.cos(i * 0.07);
      rawB[i] = Math.sin(i * 0.13 + 0.4) - 0.15 * Math.sin(i * 0.21);
      dot += rawA[i] * rawB[i];
      na += rawA[i] * rawA[i];
      nb += rawB[i] * rawB[i];
    }
    const exactCosine = dot / (Math.sqrt(na) * Math.sqrt(nb));
    const qA = quantizeUnitVectorToInt8(rawA);
    const qB = quantizeUnitVectorToInt8(rawB);
    const quantizedCosine = cosineSimilarityInt8(qA, qB);

    expect(Math.abs(exactCosine - quantizedCosine)).toBeLessThan(0.005);
    expect(cosineSimilarityInt8(qA, qA)).toBeGreaterThan(0.99);

    const b64 = encodeInt8VectorToBase64(qA);
    const restored = decodeInt8VectorFromBase64(b64, dim);
    expect(restored).toBeInstanceOf(Int8Array);
    expect([...restored]).toEqual([...qA]);
    expect(decodeInt8VectorFromBase64(b64, dim + 1)).toBeNull();
  });

  it('encodes/decodes KKVS v1 snapshots and aggregates multi-image matches per productId accurately', () => {
    const v1 = quantizeUnitVectorToInt8([1, 0, 0, 0]);
    const v2 = quantizeUnitVectorToInt8([0.92, 0.39, 0, 0]);
    const v3 = quantizeUnitVectorToInt8([0, 1, 0, 0]);

    const encoded = encodeVisualSnapshot(
      [
        { productId: 'prod-a', fileId: 'file-a-alt', isPrimary: false, vector: v3 },
        { productId: 'prod-a', fileId: 'file-a-main', isPrimary: true, vector: v1 },
        { productId: 'prod-b', fileId: 'file-b-main', isPrimary: true, vector: v2 },
        { productId: 'prod-c', fileId: 'file-c-main', isPrimary: true, vector: v3 },
      ],
      { model: '@cf/google/embeddinggemma-2', dimensions: 4, snapshotId: 'snap-1' }
    );

    const decoded = decodeVisualSnapshot(encoded);
    expect(decoded.count).toBe(4);
    expect(decoded.dimensions).toBe(4);
    expect(decoded.model).toBe('@cf/google/embeddinggemma-2');
    expect(decoded.snapshotId).toBe('snap-1');

    const hits = searchVisualSnapshot(decoded, v1, { limit: 10 });
    expect(hits.map((h) => h.productId)).toEqual(['prod-a', 'prod-b', 'prod-c']);
    expect(hits[0].matchedFileId).toBe('file-a-main');
    expect(hits[0].similarity).toBeCloseTo(1, 2);
    expect(hits[0].tier).toBe('high');
    expect(hits[1].similarity).toBeGreaterThan(0.9);
    expect(hits[2].similarity).toBeCloseTo(0, 2);
    expect(hits[2].tier).toBe('low');

    expect(classifyVisualSimilarityTier(0.82)).toBe('high');
    expect(classifyVisualSimilarityTier(0.68)).toBe('medium');
    expect(classifyVisualSimilarityTier(0.5)).toBe('low');
  });
});
