/**
 * 销售端拍照 / 以图搜图前端图片校验、归一化框选几何运算与 Canvas 压缩裁切工具。
 * 保持纯客户端无外部依赖，兼容移动端 EXIF 方向校正与 WebP/JPEG 自动降级。
 */

export interface NormalizedCropRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type CropResizeHandle = 'nw' | 'ne' | 'sw' | 'se';

export interface CompressedCropResult {
  blob: Blob;
  previewUrl: string;
  width: number;
  height: number;
  byteSize: number;
  mimeType: string;
}

export const DEFAULT_SUBJECT_CROP: NormalizedCropRect = Object.freeze({
  x: 0.1,
  y: 0.1,
  w: 0.8,
  h: 0.8,
});

export const FULL_IMAGE_CROP: NormalizedCropRect = Object.freeze({
  x: 0,
  y: 0,
  w: 1,
  h: 1,
});

export const MAX_RAW_PICKED_IMAGE_BYTES = 20 * 1024 * 1024; // 20 MiB 原始手机照片上限
export const TARGET_VISUAL_MAX_DIMENSION = 640;
export const TARGET_VISUAL_QUALITY = 0.82;
const MIN_CROP_SIZE = 0.16;

const ALLOWED_RAW_IMAGE_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
]);

/**
 * 校验用户刚选取/拍摄的原始文件（严格执行位图白名单，阻止 image/svg+xml 等脚本化图片）
 */
export function validateRawImageFile(
  file: Pick<File, 'type' | 'size' | 'name'> | null | undefined
): { ok: true } | { ok: false; reason: 'MISSING' | 'INVALID_TYPE' | 'TOO_LARGE' } {
  if (!file) return { ok: false, reason: 'MISSING' };
  const rawMime = String(file.type || '').trim().toLowerCase();
  const mime = rawMime.split(';')[0]?.trim() || '';
  const hasImageExt = /\.(jpe?g|png|webp|heic|heif)$/i.test(String(file.name || ''));
  if (mime && !ALLOWED_RAW_IMAGE_TYPES.has(mime)) {
    return { ok: false, reason: 'INVALID_TYPE' };
  }
  if (!mime && !hasImageExt) {
    return { ok: false, reason: 'INVALID_TYPE' };
  }
  if (Number(file.size || 0) <= 0) {
    return { ok: false, reason: 'MISSING' };
  }
  if (Number(file.size || 0) > MAX_RAW_PICKED_IMAGE_BYTES) {
    return { ok: false, reason: 'TOO_LARGE' };
  }
  return { ok: true };
}

/**
 * 将归一化裁切框钳制在 [0, 1] 且不小于最小尺寸
 */
export function clampCropRect(
  rect: NormalizedCropRect,
  minSize: number = MIN_CROP_SIZE
): NormalizedCropRect {
  const safeMin = Math.max(0.05, Math.min(0.9, minSize));
  const w = Math.max(safeMin, Math.min(1, Number(rect.w) || safeMin));
  const h = Math.max(safeMin, Math.min(1, Number(rect.h) || safeMin));
  const x = Math.max(0, Math.min(1 - w, Number(rect.x) || 0));
  const y = Math.max(0, Math.min(1 - h, Number(rect.y) || 0));
  return {
    x: Number(x.toFixed(4)),
    y: Number(y.toFixed(4)),
    w: Number(w.toFixed(4)),
    h: Number(h.toFixed(4)),
  };
}

/**
 * 平移归一化裁切框（保持尺寸不变）
 */
export function moveCropRect(
  rect: NormalizedCropRect,
  dx: number,
  dy: number
): NormalizedCropRect {
  return clampCropRect({
    x: rect.x + dx,
    y: rect.y + dy,
    w: rect.w,
    h: rect.h,
  });
}

/**
 * 按四角手柄调整归一化裁切框
 */
export function resizeCropRect(
  rect: NormalizedCropRect,
  handle: CropResizeHandle,
  dx: number,
  dy: number,
  minSize: number = MIN_CROP_SIZE
): NormalizedCropRect {
  let left = rect.x;
  let top = rect.y;
  let right = rect.x + rect.w;
  let bottom = rect.y + rect.h;

  if (handle === 'nw' || handle === 'sw') {
    left = Math.max(0, Math.min(right - minSize, left + dx));
  } else {
    right = Math.min(1, Math.max(left + minSize, right + dx));
  }

  if (handle === 'nw' || handle === 'ne') {
    top = Math.max(0, Math.min(bottom - minSize, top + dy));
  } else {
    bottom = Math.min(1, Math.max(top + minSize, bottom + dy));
  }

  return clampCropRect(
    {
      x: left,
      y: top,
      w: right - left,
      h: bottom - top,
    },
    minSize
  );
}

/**
 * 计算像素级裁切源矩形与目标缩放尺寸（纯函数，便于单测）
 */
export function computeCropPixelGeometry(
  sourceWidth: number,
  sourceHeight: number,
  cropRect: NormalizedCropRect,
  maxDimension: number = TARGET_VISUAL_MAX_DIMENSION
): { sx: number; sy: number; sw: number; sh: number; outWidth: number; outHeight: number } {
  const safeCrop = clampCropRect(cropRect);
  const sx = Math.max(0, Math.round(safeCrop.x * sourceWidth));
  const sy = Math.max(0, Math.round(safeCrop.y * sourceHeight));
  const sw = Math.max(1, Math.min(sourceWidth - sx, Math.round(safeCrop.w * sourceWidth)));
  const sh = Math.max(1, Math.min(sourceHeight - sy, Math.round(safeCrop.h * sourceHeight)));

  const longest = Math.max(sw, sh);
  const scale = longest > maxDimension ? maxDimension / longest : 1;
  const outWidth = Math.max(1, Math.round(sw * scale));
  const outHeight = Math.max(1, Math.round(sh * scale));

  return { sx, sy, sw, sh, outWidth, outHeight };
}

function canvasToBlob(canvas: HTMLCanvasElement, mimeType: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mimeType, quality);
  });
}

async function decodeImageSource(
  file: Blob
): Promise<{ drawable: CanvasImageSource; width: number; height: number; release: () => void }> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
      return {
        drawable: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        release: () => {
          try {
            bitmap.close();
          } catch {
            // ignore
          }
        },
      };
    } catch {
      // 回退 HTMLImageElement（如部分旧环境不支持 options）
    }
  }

  const objectUrl = URL.createObjectURL(file);
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      resolve({
        drawable: img,
        width: img.naturalWidth || img.width,
        height: img.naturalHeight || img.height,
        release: () => URL.revokeObjectURL(objectUrl),
      });
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error('无法解析所选图片'));
    };
    img.src = objectUrl;
  });
}

/**
 * 对用户拍摄/选取的图片执行裁切与最长边 ≤640px 压缩，优先导出 WebP，自动降级 JPEG
 */
export async function cropAndCompressImageFile(
  file: Blob,
  cropRect: NormalizedCropRect = DEFAULT_SUBJECT_CROP,
  options: { maxDimension?: number; quality?: number } = {}
): Promise<CompressedCropResult> {
  const maxDimension = options.maxDimension ?? TARGET_VISUAL_MAX_DIMENSION;
  const quality = options.quality ?? TARGET_VISUAL_QUALITY;
  const decoded = await decodeImageSource(file);

  try {
    const { sx, sy, sw, sh, outWidth, outHeight } = computeCropPixelGeometry(
      decoded.width,
      decoded.height,
      cropRect,
      maxDimension
    );

    const canvas = document.createElement('canvas');
    canvas.width = outWidth;
    canvas.height = outHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('浏览器不支持 Canvas 图像处理');
    }

    // 填充纯净白底，防止透明 PNG 转 JPEG 时背景变黑干扰白陶匹配
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, outWidth, outHeight);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(decoded.drawable, sx, sy, sw, sh, 0, 0, outWidth, outHeight);

    let blob = await canvasToBlob(canvas, 'image/webp', quality);
    if (!blob || blob.type !== 'image/webp') {
      blob = await canvasToBlob(canvas, 'image/jpeg', quality);
    }
    if (!blob) {
      throw new Error('图片压缩失败，请重试');
    }

    const previewUrl = URL.createObjectURL(blob);
    return {
      blob,
      previewUrl,
      width: outWidth,
      height: outHeight,
      byteSize: blob.size,
      mimeType: blob.type || 'image/jpeg',
    };
  } finally {
    decoded.release();
  }
}
