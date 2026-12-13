/**
 * 轻量级 Blurhash 解码器（含输入校验、三角函数查表与有界 LRU 缓存）
 * @module utils/blurhash
 *
 * 基于 woltapp/blurhash 的优化实现：
 * - 校验 Base83 非法字符与期望长度，杜绝畸形串产生 NaN/RangeError
 * - 预计算 X/Y 轴余弦查表，将 Math.cos 调用从 O(W*H*numX*numY) 降至 O(W*numX + H*numY)
 * - 有界 LRU 缓存（上限 200 条）避免列表滚动与重渲染重复解码
 */

const digitCharacters =
  '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#$%*+,-.:;=?@[]^_{|}~';

const MAX_BLURHASH_CACHE_SIZE = 200;
const dataUrlCache = new Map<string, string>();

/**
 * 解码 Base83 字符（遇到非法字符时抛出错误）
 */
function decode83(str: string): number {
  let value = 0;
  for (let i = 0; i < str.length; i++) {
    const c = str[i];
    const digit = digitCharacters.indexOf(c);
    if (digit === -1) {
      throw new Error('Invalid blurhash');
    }
    value = value * 83 + digit;
  }
  return value;
}

/**
 * sRGB 转线性
 */
function sRGBToLinear(value: number): number {
  const v = value / 255;
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

/**
 * 线性转 sRGB
 */
function linearToSRGB(value: number): number {
  const v = Math.max(0, Math.min(1, value));
  return v <= 0.0031308
    ? Math.round(v * 12.92 * 255 + 0.5)
    : Math.round((1.055 * Math.pow(v, 1 / 2.4) - 0.055) * 255 + 0.5);
}

/**
 * 解码颜色
 */
function decodeDC(value: number): number[] {
  const r = value >> 16;
  const g = (value >> 8) & 255;
  const b = value & 255;
  return [sRGBToLinear(r), sRGBToLinear(g), sRGBToLinear(b)];
}

/**
 * 解码 AC 分量
 */
function decodeAC(value: number, maximumValue: number): number[] {
  const quantR = Math.floor(value / (19 * 19));
  const quantG = Math.floor(value / 19) % 19;
  const quantB = value % 19;

  return [
    signPow((quantR - 9) / 9, 2.0) * maximumValue,
    signPow((quantG - 9) / 9, 2.0) * maximumValue,
    signPow((quantB - 9) / 9, 2.0) * maximumValue,
  ];
}

/**
 * 带符号的幂运算
 */
function signPow(base: number, exp: number): number {
  return Math.sign(base) * Math.pow(Math.abs(base), exp);
}

/**
 * 解码 Blurhash 字符串
 * @param blurhash - Blurhash 字符串
 * @param width - 输出图像宽度 (推荐 32)
 * @param height - 输出图像高度 (推荐 32)
 * @param punch - 颜色增强系数 (默认 1)
 * @returns RGBA 像素数据
 */
export function decode(blurhash: string, width: number, height: number, punch: number = 1): Uint8ClampedArray {
  if (!blurhash || typeof blurhash !== 'string' || blurhash.length < 6) {
    throw new Error('Invalid blurhash');
  }
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new Error('Invalid blurhash dimensions');
  }

  const sizeFlag = decode83(blurhash[0]);
  const numY = Math.floor(sizeFlag / 9) + 1;
  const numX = (sizeFlag % 9) + 1;
  const expectedLength = 4 + 2 * numX * numY;

  if (blurhash.length !== expectedLength) {
    throw new Error('Invalid blurhash');
  }

  const quantisedMaximumValue = decode83(blurhash[1]);
  const maximumValue = (quantisedMaximumValue + 1) / 166;
  const effectivePunch = Number.isFinite(punch) && punch > 0 ? punch : 1;

  const colors: number[][] = new Array(numX * numY);

  for (let i = 0; i < colors.length; i++) {
    if (i === 0) {
      const value = decode83(blurhash.substring(2, 6));
      colors[i] = decodeDC(value);
    } else {
      const value = decode83(blurhash.substring(4 + i * 2, 6 + i * 2));
      colors[i] = decodeAC(value, maximumValue * effectivePunch);
    }
  }

  // 预计算 X/Y 轴余弦查表，避免内层循环重复 Math.cos
  const cosX = new Float64Array(width * numX);
  for (let x = 0; x < width; x++) {
    const base = x * numX;
    for (let i = 0; i < numX; i++) {
      cosX[base + i] = Math.cos((Math.PI * x * i) / width);
    }
  }

  const cosY = new Float64Array(height * numY);
  for (let y = 0; y < height; y++) {
    const base = y * numY;
    for (let j = 0; j < numY; j++) {
      cosY[base + j] = Math.cos((Math.PI * y * j) / height);
    }
  }

  const pixels = new Uint8ClampedArray(width * height * 4);

  for (let y = 0; y < height; y++) {
    const yBase = y * numY;
    for (let x = 0; x < width; x++) {
      const xBase = x * numX;
      let r = 0;
      let g = 0;
      let b = 0;

      for (let j = 0; j < numY; j++) {
        const cy = cosY[yBase + j];
        const rowOffset = j * numX;
        for (let i = 0; i < numX; i++) {
          const basis = cosX[xBase + i] * cy;
          const color = colors[rowOffset + i];
          r += color[0] * basis;
          g += color[1] * basis;
          b += color[2] * basis;
        }
      }

      const idx = 4 * (x + y * width);
      pixels[idx] = linearToSRGB(r);
      pixels[idx + 1] = linearToSRGB(g);
      pixels[idx + 2] = linearToSRGB(b);
      pixels[idx + 3] = 255;
    }
  }

  return pixels;
}

function getCachedDataUrl(cacheKey: string): string | undefined {
  const cached = dataUrlCache.get(cacheKey);
  if (cached !== undefined) {
    // 刷新 LRU 顺序
    dataUrlCache.delete(cacheKey);
    dataUrlCache.set(cacheKey, cached);
  }
  return cached;
}

function setCachedDataUrl(cacheKey: string, dataUrl: string): void {
  if (dataUrlCache.has(cacheKey)) {
    dataUrlCache.delete(cacheKey);
  } else if (dataUrlCache.size >= MAX_BLURHASH_CACHE_SIZE) {
    const oldestKey = dataUrlCache.keys().next().value;
    if (oldestKey !== undefined) {
      dataUrlCache.delete(oldestKey);
    }
  }
  dataUrlCache.set(cacheKey, dataUrl);
}

export function clearBlurhashCache(): void {
  dataUrlCache.clear();
}

/**
 * 将 Blurhash 解码为 Data URL（带 LRU 缓存与显式 Canvas 释放）
 * @param blurhash - Blurhash 字符串
 * @param width - 输出宽度 (默认 32)
 * @param height - 输出高度 (默认 32)
 * @returns Data URL
 */
export function blurhashToDataURL(blurhash: string, width: number = 32, height: number = 32): string {
  if (typeof document === 'undefined') return '';
  if (!isBlurhashValid(blurhash)) return '';

  const cacheKey = `${blurhash}:${width}x${height}`;
  const cached = getCachedDataUrl(cacheKey);
  if (cached) return cached;

  try {
    const pixels = decode(blurhash, width, height);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return '';
    const imageData = ctx.createImageData(width, height);
    imageData.data.set(pixels);
    ctx.putImageData(imageData, 0, 0);
    const dataUrl = canvas.toDataURL();
    // 显式释放离屏 canvas 位图内存
    canvas.width = 0;
    canvas.height = 0;
    if (dataUrl) {
      setCachedDataUrl(cacheKey, dataUrl);
    }
    return dataUrl;
  } catch {
    return '';
  }
}

/**
 * 验证 Blurhash 字符串是否有效（含 Base83 字符合法性与长度检查）
 */
export function isBlurhashValid(blurhash: unknown): boolean {
  if (!blurhash || typeof blurhash !== 'string') return false;
  if (blurhash.length < 6) return false;

  try {
    for (let i = 0; i < blurhash.length; i++) {
      if (digitCharacters.indexOf(blurhash[i]) === -1) return false;
    }
    const sizeFlag = decode83(blurhash[0]);
    const numY = Math.floor(sizeFlag / 9) + 1;
    const numX = (sizeFlag % 9) + 1;
    const expectedLength = 4 + 2 * numX * numY;
    return blurhash.length === expectedLength;
  } catch {
    return false;
  }
}
