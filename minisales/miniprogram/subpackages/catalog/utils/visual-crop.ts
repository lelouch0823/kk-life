/**
 * 以图搜图主体框选与 Canvas 2D 白底压缩工具（与 Web visual-search-image.ts 对齐）
 * - 默认中心 80% 主体框，支持拖拽平移/缩放/全图切换
 * - 最长边 <= 640px、白底填充、JPEG 0.82 压缩（确保远低于后端 1.5 MiB 上限）
 */

export interface NormalizedCropBox {
  x: number; // 0..1
  y: number; // 0..1
  width: number; // 0.15..1
  height: number; // 0.15..1
}

export const DEFAULT_CROP_BOX: NormalizedCropBox = {
  x: 0.1,
  y: 0.1,
  width: 0.8,
  height: 0.8,
};

export const FULL_CROP_BOX: NormalizedCropBox = {
  x: 0,
  y: 0,
  width: 1,
  height: 1,
};

export const TIGHT_CROP_BOX: NormalizedCropBox = {
  x: 0.2,
  y: 0.2,
  width: 0.6,
  height: 0.6,
};

export function clampCropBox(box: NormalizedCropBox): NormalizedCropBox {
  const minSize = 0.18;
  const width = Math.min(1, Math.max(minSize, Number(box.width) || 0.8));
  const height = Math.min(1, Math.max(minSize, Number(box.height) || 0.8));
  const x = Math.min(1 - width, Math.max(0, Number(box.x) || 0));
  const y = Math.min(1 - height, Math.max(0, Number(box.y) || 0));
  return {
    x: Number(x.toFixed(4)),
    y: Number(y.toFixed(4)),
    width: Number(width.toFixed(4)),
    height: Number(height.toFixed(4)),
  };
}

export function computeOutputDimensions(
  naturalWidth: number,
  naturalHeight: number,
  crop: NormalizedCropBox,
  maxEdge = 640
): {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  outWidth: number;
  outHeight: number;
} {
  const safeCrop = clampCropBox(crop);
  const nw = Math.max(1, Math.round(naturalWidth));
  const nh = Math.max(1, Math.round(naturalHeight));
  const sx = Math.round(nw * safeCrop.x);
  const sy = Math.round(nh * safeCrop.y);
  const sw = Math.max(1, Math.min(nw - sx, Math.round(nw * safeCrop.width)));
  const sh = Math.max(1, Math.min(nh - sy, Math.round(nh * safeCrop.height)));

  const longest = Math.max(sw, sh);
  const scale = longest > maxEdge ? maxEdge / longest : 1;
  const outWidth = Math.max(1, Math.round(sw * scale));
  const outHeight = Math.max(1, Math.round(sh * scale));

  return { sx, sy, sw, sh, outWidth, outHeight };
}

export async function compressCroppedImageViaCanvas(
  pageInstance: WechatMiniprogram.Page.Instance<WechatMiniprogram.IAnyObject, WechatMiniprogram.IAnyObject>,
  canvasSelector: string,
  filePath: string,
  crop: NormalizedCropBox
): Promise<string> {
  try {
    const imgInfo = await new Promise<WechatMiniprogram.GetImageInfoSuccessCallbackResult>(
      (resolve, reject) => {
        wx.getImageInfo({ src: filePath, success: resolve, fail: reject });
      }
    );

    const dims = computeOutputDimensions(imgInfo.width, imgInfo.height, crop, 640);

    const canvasNode = await new Promise<WechatMiniprogram.Canvas | null>((resolve) => {
      const query = wx.createSelectorQuery().in(pageInstance);
      query
        .select(canvasSelector)
        .fields({ node: true, size: true })
        .exec((res) => {
          resolve(res?.[0]?.node || null);
        });
    });

    if (!canvasNode) {
      return filePath;
    }

    canvasNode.width = dims.outWidth;
    canvasNode.height = dims.outHeight;
    const ctx = canvasNode.getContext('2d');
    if (!ctx) return filePath;

    // 暖白底填充，避免 PNG 透明区域转 JPEG 后发黑
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, dims.outWidth, dims.outHeight);

    const imageObj = canvasNode.createImage();
    await new Promise<void>((resolve, reject) => {
      imageObj.onload = () => resolve();
      imageObj.onerror = (err) => reject(err);
      imageObj.src = imgInfo.path || filePath;
    });

    ctx.drawImage(
      imageObj,
      dims.sx,
      dims.sy,
      dims.sw,
      dims.sh,
      0,
      0,
      dims.outWidth,
      dims.outHeight
    );

    const exported = await new Promise<string>((resolve, reject) => {
      wx.canvasToTempFilePath({
        canvas: canvasNode,
        width: dims.outWidth,
        height: dims.outHeight,
        destWidth: dims.outWidth,
        destHeight: dims.outHeight,
        fileType: 'jpg',
        quality: 0.82,
        success: (res) => resolve(res.tempFilePath),
        fail: reject,
      });
    });

    return exported || filePath;
  } catch {
    return filePath;
  }
}
