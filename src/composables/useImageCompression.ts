/**
 * Image Compression Composable
 * SOTA implementation using browser-image-compression library
 *
 * Pipeline order (prevents mobile OOM, EXIF rotation distortion & double lossy encode):
 * 1. Compute SHA-256 of raw original file (`originalHash`) for server-side dedup
 * 2. Resize & normalize EXIF orientation via `browser-image-compression` (Web Worker + main-thread fallback)
 * 3. Apply watermark on the already-resized image in a single final encode, releasing Canvas GPU buffer
 * 4. Compute SHA-256 of final upload file (`hash`) for CAS storage
 */

import { useWatermarkSettings } from './useWatermarkSettings';

type ImageCompressionFn = typeof import('browser-image-compression').default;

let imageCompressionLoader: Promise<ImageCompressionFn> | null = null;

/**
 * 按需动态加载 browser-image-compression，避免将 ~50 kB 压缩库打入首屏 main.js；
 * 加载失败时自动清空并发缓存，允许后续重试。
 */
async function loadImageCompression(): Promise<ImageCompressionFn> {
  if (!imageCompressionLoader) {
    imageCompressionLoader = import('browser-image-compression')
      .then((mod) => (mod.default || mod) as ImageCompressionFn)
      .catch((err) => {
        imageCompressionLoader = null;
        throw err;
      });
  }
  return imageCompressionLoader;
}

interface CompressionOptions {
  maxSizeMB?: number;
  maxWidthOrHeight?: number;
  useWebWorker?: boolean;
  fileType?: string;
  preserveExif?: boolean;
  initialQuality?: number;
  applyWatermark?: boolean;
}

interface CompressionResult {
  file: File;
  hash: string;
  originalHash: string;
  originalSize: number;
  compressedSize: number;
  ratio: number;
  skipped?: boolean;
}

interface CompressionSuccessResult extends CompressionResult {
  success: true;
}

interface CompressionFailureResult {
  success: false;
  file: File;
  error: string;
}

interface WatermarkOptions {
  enabled: boolean;
  text: string;
  position: string;
  opacity: number;
  color: string;
  sizeRatio: number;
}

/**
 * 默认压缩配置
 */
const DEFAULT_OPTIONS: Required<CompressionOptions> = {
  maxSizeMB: 1, // 最大 1MB
  maxWidthOrHeight: 1920, // 最大边 1920px
  useWebWorker: true, // 启用 Web Worker (失败会自动降级)
  fileType: 'image/webp', // 输出 WebP 格式
  preserveExif: true, // 保留 EXIF 方向
  initialQuality: 0.8, // 初始质量 80%
  applyWatermark: true, // 是否应用全局水印
};

const MIME_EXTENSION_MAP: Record<string, string> = {
  'image/webp': 'webp',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/avif': 'avif',
};

function resolveOutputFileName(originalName: string, mimeType: string): string {
  const baseName = String(originalName || 'image').replace(/\.[^.]+$/, '');
  const normalizedMime = String(mimeType || '').toLowerCase();
  const extension = MIME_EXTENSION_MAP[normalizedMime] || 'img';
  return `${baseName}.${extension}`;
}

function blobToDataURL(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('Failed to convert blob to data URL'));
    reader.readAsDataURL(blob);
  });
}

/**
 * 计算文件的 SHA-256 哈希
 */
async function computeSHA256(
  file: File | (Blob & { name?: string; lastModified?: number })
): Promise<string> {
  if (typeof window !== 'undefined' && window.crypto && window.crypto.subtle) {
    try {
      const buffer = await file.arrayBuffer();
      const hashBuffer = await crypto.subtle.digest('SHA-256', buffer);
      const hashArray = Array.from(new Uint8Array(hashBuffer));
      return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
    } catch (e) {
      console.warn('[SHA256] Web Crypto API failed, falling back to simple hash', e);
    }
  } else {
    console.warn(
      '[SHA256] Web Crypto API unavailable (Secure Context required), using simple hash fallback'
    );
  }

  const str = (file.name || '') + file.size + (file.lastModified || 0);
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash = hash & hash;
  }
  const hex = (hash >>> 0).toString(16).padStart(8, '0');
  return `fallback-${file.size}-${hex}`;
}

/**
 * 在已缩放/EXIF 归一后的图片上绘制水印并输出单次最终编码。
 * 使用完毕后立即归零 canvas 尺寸以释放 GPU 内存。
 */
async function drawWatermarkOnBlob(
  source: Blob,
  watermarkOptions: WatermarkOptions,
  outputType: string,
  quality: number
): Promise<Blob> {
  const text = String(watermarkOptions?.text || '').trim();
  if (!watermarkOptions?.enabled || !text) return source;

  return new Promise((resolve) => {
    const img = new Image();
    const url = URL.createObjectURL(source);
    let settled = false;
    const finish = (result: Blob) => {
      if (settled) return;
      settled = true;
      URL.revokeObjectURL(url);
      resolve(result);
    };

    img.onload = () => {
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');
      if (!ctx || !img.width || !img.height) {
        console.warn('Canvas 2D context not available. Skipping watermark.');
        finish(source);
        return;
      }

      const releaseCanvas = () => {
        canvas.width = 0;
        canvas.height = 0;
      };

      try {
        canvas.width = img.width;
        canvas.height = img.height;
        ctx.drawImage(img, 0, 0);

        const sizeRatio = Number.isFinite(watermarkOptions.sizeRatio)
          ? Math.min(0.25, Math.max(0.01, watermarkOptions.sizeRatio))
          : 0.05;
        const opacity = Number.isFinite(watermarkOptions.opacity)
          ? Math.min(1, Math.max(0.05, watermarkOptions.opacity))
          : 0.4;

        const fontSize = Math.max(12, Math.floor(Math.min(canvas.width, canvas.height) * sizeRatio));
        ctx.font = `bold ${fontSize}px sans-serif`;
        ctx.fillStyle = watermarkOptions.color || '#ffffff';
        ctx.globalAlpha = opacity;
        ctx.textBaseline = 'middle';
        ctx.textAlign = 'center';

        const padding = Math.max(10, fontSize / 2);
        const maxTextWidth = Math.max(40, canvas.width - padding * 2);
        const measuredWidth = Math.min(ctx.measureText(text).width, maxTextWidth);
        const textHeight = fontSize;

        let x = canvas.width - measuredWidth / 2 - padding;
        let y = canvas.height - textHeight / 2 - padding;

        switch (watermarkOptions.position) {
          case 'bottom-left':
            x = measuredWidth / 2 + padding;
            y = canvas.height - textHeight / 2 - padding;
            break;
          case 'top-right':
            x = canvas.width - measuredWidth / 2 - padding;
            y = textHeight / 2 + padding;
            break;
          case 'top-left':
            x = measuredWidth / 2 + padding;
            y = textHeight / 2 + padding;
            break;
          case 'center':
            x = canvas.width / 2;
            y = canvas.height / 2;
            break;
          case 'bottom-right':
          default:
            break;
        }

        ctx.shadowColor = 'rgba(0, 0, 0, 0.5)';
        ctx.shadowBlur = 4;
        ctx.shadowOffsetX = 2;
        ctx.shadowOffsetY = 2;

        ctx.fillText(text, x, y, maxTextWidth);

        canvas.toBlob(
          (blob) => {
            releaseCanvas();
            if (!blob) {
              console.warn('Canvas toBlob failed. Skipping watermark.');
              finish(source);
              return;
            }
            finish(blob);
          },
          outputType || source.type || 'image/webp',
          quality
        );
      } catch (err) {
        releaseCanvas();
        console.warn('Failed to render watermark. Skipping watermark.', err);
        finish(source);
      }
    };

    img.onerror = () => {
      console.warn('Failed to load image for watermarking. Skipping watermark.');
      finish(source);
    };

    img.src = url;
  });
}

/**
 * 图片压缩 Composable
 * @param customOptions - 自定义压缩选项
 */
export function useImageCompression(customOptions: CompressionOptions = {}) {
  const options = { ...DEFAULT_OPTIONS, ...customOptions };
  const { loadSettings, getSettingsParsed } = useWatermarkSettings();

  /**
   * 压缩单张图片
   * @param file - 原始图片文件
   * @param onProgress - 进度回调 (0-100)
   */
  const compressImage = async (
    file: File,
    onProgress: (progress: number) => void = () => {}
  ): Promise<CompressionResult> => {
    if (!file || !file.type.startsWith('image/')) {
      throw new Error('Invalid image file');
    }

    const originalSize = file.size;

    // 1. 先计算原始文件 hash（用于服务端预检查去重）
    const originalHash = await computeSHA256(file);

    // GIF 跳过压缩与水印（保留动画帧）
    if (file.type === 'image/gif') {
      return {
        file,
        hash: originalHash,
        originalHash,
        originalSize,
        compressedSize: file.size,
        ratio: 1,
        skipped: true,
      };
    }

    // 2. 先读取水印配置（若有需求）；与缩放压缩无竞态
    let wmConfig: WatermarkOptions | null = null;
    if (options.applyWatermark) {
      await loadSettings();
      const parsed = getSettingsParsed();
      if (parsed?.enabled && parsed.text?.trim()) {
        wmConfig = parsed;
      }
    }

    // 3. 先执行缩放与 EXIF 方向归一；若后续还要绘制水印，则先以无损/高质量出图避免双重有损压缩
    const resizeOptions = {
      ...options,
      ...(wmConfig ? { initialQuality: 0.95 } : {}),
    };

    const imageCompression = await loadImageCompression();

    let compressedBlob: Blob;
    try {
      compressedBlob = await imageCompression(file, {
        ...resizeOptions,
        onProgress: (progress: number) => onProgress(Math.round(progress)),
      });
    } catch (err) {
      console.warn(
        '[Compression] Web Worker compression failed, falling back to main thread:',
        err
      );
      try {
        compressedBlob = await imageCompression(file, {
          ...resizeOptions,
          useWebWorker: false,
          onProgress: (progress: number) => onProgress(Math.round(progress)),
        });
      } catch (fallbackErr) {
        console.error('[Compression] All compression attempts failed:', fallbackErr);
        throw fallbackErr;
      }
    }

    const outputType = options.fileType || compressedBlob.type || file.type;

    // 4. 在已缩放后的安全尺寸上绘制水印并做单次目标质量编码
    let finalBlob: Blob = compressedBlob;
    if (wmConfig) {
      finalBlob = await drawWatermarkOnBlob(
        compressedBlob,
        wmConfig,
        outputType,
        options.initialQuality
      );
    }

    const finalType = finalBlob.type || outputType;
    const newFileName = resolveOutputFileName(file.name, finalType);
    const compressedFile = new File([finalBlob], newFileName, {
      type: finalType,
    });

    // 5. 计算最终上传文件哈希（用于 CAS 存储）
    const hash = await computeSHA256(compressedFile);

    return {
      file: compressedFile,
      hash,
      originalHash,
      originalSize,
      compressedSize: compressedFile.size,
      ratio: originalSize > 0 ? compressedFile.size / originalSize : 1,
    };
  };

  /**
   * 批量压缩图片
   */
  const compressImages = async (
    files: File[],
    onItemProgress: (index: number, progress: number) => void = () => {}
  ): Promise<(CompressionSuccessResult | CompressionFailureResult)[]> => {
    const results: (CompressionSuccessResult | CompressionFailureResult)[] = [];

    for (let i = 0; i < files.length; i++) {
      try {
        const result = await compressImage(files[i], (progress) => {
          onItemProgress(i, progress);
        });
        results.push({ success: true, ...result });
      } catch (error) {
        results.push({
          success: false,
          file: files[i],
          error: (error as Error).message,
        });
      }
    }

    return results;
  };

  const getFileHash = computeSHA256;

  const getImageDimensions = async (file: File): Promise<{ width: number; height: number }> => {
    return new Promise((resolve, reject) => {
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolve({ width: img.width, height: img.height });
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('Failed to load image'));
      };
      img.src = url;
    });
  };

  const compressImageToDataUrl = async (
    file: File,
    onProgress: (progress: number) => void = () => {}
  ): Promise<CompressionResult & { dataUrl: string }> => {
    const result = await compressImage(file, onProgress);
    const dataUrl = await blobToDataURL(result.file);
    return {
      ...result,
      dataUrl,
    };
  };

  return {
    compressImage,
    compressImageToDataUrl,
    compressImages,
    getFileHash,
    getImageDimensions,
    options,
  };
}
