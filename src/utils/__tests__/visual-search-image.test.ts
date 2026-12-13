import { describe, expect, it } from 'vitest';
import { formatEditorialPrice } from '../sales-editorial';
import {
  clampCropRect,
  computeCropPixelGeometry,
  DEFAULT_SUBJECT_CROP,
  MAX_RAW_PICKED_IMAGE_BYTES,
  moveCropRect,
  resizeCropRect,
  validateRawImageFile,
} from '../visual-search-image';

describe('src/utils/visual-search-image', () => {
  it('validates picked image file type and size boundaries', () => {
    expect(validateRawImageFile(null)).toEqual({ ok: false, reason: 'MISSING' });
    expect(
      validateRawImageFile({ name: 'doc.pdf', type: 'application/pdf', size: 1024 })
    ).toEqual({ ok: false, reason: 'INVALID_TYPE' });
    // 严格拒绝 SVG（防止前端 SVG 载荷进入 canvas/视觉识别链路）
    expect(
      validateRawImageFile({ name: 'vector.svg', type: 'image/svg+xml', size: 1024 })
    ).toEqual({ ok: false, reason: 'INVALID_TYPE' });
    expect(
      validateRawImageFile({
        name: 'huge.jpg',
        type: 'image/jpeg',
        size: MAX_RAW_PICKED_IMAGE_BYTES + 1,
      })
    ).toEqual({ ok: false, reason: 'TOO_LARGE' });
    expect(
      validateRawImageFile({ name: 'plate.webp', type: 'image/webp', size: 48_000 })
    ).toEqual({ ok: true });
  });

  it('clamps, moves, and resizes normalized crop rectangles strictly within [0, 1]', () => {
    const movedRight = moveCropRect(DEFAULT_SUBJECT_CROP, 0.5, -0.5);
    expect(movedRight).toEqual({ x: 0.2, y: 0, w: 0.8, h: 0.8 });

    const resizedNw = resizeCropRect({ x: 0.2, y: 0.2, w: 0.6, h: 0.6 }, 'nw', 0.5, 0.5, 0.2);
    expect(resizedNw.x).toBeCloseTo(0.6, 4);
    expect(resizedNw.y).toBeCloseTo(0.6, 4);
    expect(resizedNw.w).toBeCloseTo(0.2, 4);
    expect(resizedNw.h).toBeCloseTo(0.2, 4);

    const clamped = clampCropRect({ x: -0.2, y: 0.95, w: 0.05, h: 0.05 }, 0.16);
    expect(clamped.x).toBe(0);
    expect(clamped.y).toBeCloseTo(0.84, 4);
    expect(clamped.w).toBeCloseTo(0.16, 4);
    expect(clamped.h).toBeCloseTo(0.16, 4);
  });

  it('computes downscaled pixel geometry capped at maxDimension without upscaling small crops', () => {
    const downscaled = computeCropPixelGeometry(3000, 4000, { x: 0.1, y: 0.2, w: 0.5, h: 0.5 }, 640);
    expect(downscaled.sx).toBe(300);
    expect(downscaled.sy).toBe(800);
    expect(downscaled.sw).toBe(1500);
    expect(downscaled.sh).toBe(2000);
    expect(downscaled.outWidth).toBe(480);
    expect(downscaled.outHeight).toBe(640);

    const keptNative = computeCropPixelGeometry(400, 300, { x: 0, y: 0, w: 1, h: 1 }, 640);
    expect(keptNative.outWidth).toBe(400);
    expect(keptNative.outHeight).toBe(300);
  });

  it('formats editorial prices accurately across locales including comma decimal separators', () => {
    const cny = formatEditorialPrice(1280.5, 'CNY', 'zh-CN');
    expect(cny).not.toBeNull();
    expect(cny?.symbol).toBe('¥');
    expect(cny?.int).toBe('1,280');
    expect(cny?.dec).toBe('50');
    expect(cny?.decimalSeparator).toBe('.');

    const eurDe = formatEditorialPrice(1280.5, 'EUR', 'de-DE');
    expect(eurDe).not.toBeNull();
    expect(eurDe?.symbol).toBe('€');
    expect(eurDe?.dec).toBe('50');
    expect(eurDe?.decimalSeparator).toBe(',');
  });
});
