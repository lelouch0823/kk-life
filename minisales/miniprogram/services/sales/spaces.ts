import { API_ENDPOINTS, resolveApiBaseUrl } from '../../config/api';
import { httpRequest, type RequestCancelController } from '../http/client';
import { resolveMediaUrl } from '../media/index';
import { formatFileSize, resolveSpaceTemplate, type StatusMeta } from '../../utils/editorial';

export interface SalesSpaceFile {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  sizeLabel: string;
  url: string;
  resolvedUrl: string;
  section: string;
  isImage: boolean;
  isPdf: boolean;
}

export interface SalesSpaceCard {
  id: string;
  parentId: string | null;
  name: string;
  description: string;
  template: string;
  templateMeta: StatusMeta;
  coverRaw: string;
  coverUrl: string;
  fileCount: number;
  viewCount: number;
  downloadCount: number;
  isPublic: boolean;
  hasPassword: boolean;
  shareToken: string;
  publicShareUrl: string;
  productBrand: string;
  productSeries: string;
  productSku: string;
  productPrice: string;
}

export interface SalesSpaceDetail extends SalesSpaceCard {
  templateData: Record<string, unknown>;
  specs: Array<{ label: string; value: string }>;
  files: SalesSpaceFile[];
  imageFiles: SalesSpaceFile[];
  docFiles: SalesSpaceFile[];
  subspaces: SalesSpaceCard[];
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function parseJsonObject(v: unknown): Record<string, unknown> {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
  if (typeof v === 'string' && v.trim().startsWith('{')) {
    try {
      const p = JSON.parse(v);
      if (p && typeof p === 'object' && !Array.isArray(p)) return p as Record<string, unknown>;
    } catch {
      // ignore
    }
  }
  return {};
}

function pickCoverRaw(r: Record<string, unknown>, templateData: Record<string, unknown>): string {
  const candidates = [
    r.cover_storage_key,
    r.coverStorageKey,
    r.cover_file_id,
    r.display_image_id,
    r.variant_primary_image_id,
    templateData.cover,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim();
  }
  if (Array.isArray(templateData.images) && templateData.images.length > 0) {
    const first = templateData.images[0];
    if (typeof first === 'string' && first.trim()) return first.trim();
  }
  return '';
}

export function normalizeSpaceCard(raw: unknown): SalesSpaceCard {
  const r = asRecord(raw);
  const templateData = parseJsonObject(r.template_data ?? r.templateData);
  const template = String(r.template || 'gallery').trim().toLowerCase();
  const coverRaw = pickCoverRaw(r, templateData);
  const shareToken = String(r.share_token || r.shareToken || '').trim();
  const isPublic =
    r.is_public !== undefined || r.isPublic !== undefined
      ? Boolean(r.is_public ?? r.isPublic)
      : Boolean(shareToken);
  const publicShareUrl =
    isPublic && shareToken ? `${resolveApiBaseUrl()}/space/${encodeURIComponent(shareToken)}` : '';

  return {
    id: String(r.id || ''),
    parentId: r.parent_id || r.parentId ? String(r.parent_id || r.parentId) : null,
    name: String(r.name || '未命名空间'),
    description: String(r.description || ''),
    template,
    templateMeta: resolveSpaceTemplate(template),
    coverRaw,
    coverUrl: resolveMediaUrl(coverRaw),
    fileCount: Number(r.file_count ?? r.fileCount ?? 0) || 0,
    viewCount: Number(r.view_count ?? r.viewCount ?? 0) || 0,
    downloadCount: Number(r.download_count ?? r.downloadCount ?? 0) || 0,
    isPublic,
    hasPassword: Boolean(r.hasPassword ?? r.has_password),
    shareToken,
    publicShareUrl,
    productBrand: String(r.p_brand || templateData.brand || ''),
    productSeries: String(r.p_series || templateData.series || ''),
    productSku: String(r.pv_sku || r.p_sku || templateData.sku || ''),
    productPrice:
      r.pv_price || r.p_price || templateData.price
        ? String(r.pv_price ?? r.p_price ?? templateData.price)
        : '',
  };
}

export function normalizeSpaceDetail(raw: unknown): SalesSpaceDetail {
  const r = asRecord(raw);
  const card = normalizeSpaceCard(r);
  const templateData = parseJsonObject(r.template_data ?? r.templateData);

  const rawFiles = Array.isArray(r.files) ? r.files : [];
  const files: SalesSpaceFile[] = rawFiles.map((f) => {
    const fr = asRecord(f);
    const name = String(fr.original_name || fr.name || '文件');
    const mimeType = String(fr.mime_type || fr.mimeType || '');
    const url = String(fr.url || (fr.id ? `/file/${fr.id}` : '')).trim();
    const isImage =
      mimeType.startsWith('image/') || /\.(jpg|jpeg|png|webp|gif|heic)$/i.test(name);
    const isPdf = mimeType === 'application/pdf' || /\.pdf$/i.test(name);
    const size = Number(fr.size || 0);
    return {
      id: String(fr.id || url),
      name,
      mimeType,
      size,
      sizeLabel: formatFileSize(size),
      url,
      resolvedUrl: resolveMediaUrl(url),
      section: String(fr.section || ''),
      isImage,
      isPdf,
    };
  });

  // 兼容仅绑定商品图片而未上传空间文件的 product 模板（修复历史断图缺陷）
  if (files.length === 0 && Array.isArray(templateData.images)) {
    templateData.images.forEach((img, idx) => {
      const rawImg = typeof img === 'string' ? img.trim() : '';
      if (!rawImg) return;
      files.push({
        id: `tpl-img-${idx}`,
        name: `${card.name || '商品图'}-${idx + 1}`,
        mimeType: 'image/jpeg',
        size: 0,
        sizeLabel: '',
        url: rawImg,
        resolvedUrl: resolveMediaUrl(rawImg),
        section: 'product',
        isImage: true,
        isPdf: false,
      });
    });
  }

  const specs: Array<{ label: string; value: string }> = [];
  if (card.productBrand) specs.push({ label: '品牌', value: card.productBrand });
  if (card.productSeries) specs.push({ label: '系列', value: card.productSeries });
  if (card.productSku) specs.push({ label: 'SKU', value: card.productSku });
  const material = String(templateData.material || r.p_material || '').trim();
  if (material) specs.push({ label: '材质', value: material });
  const extraSpecs = parseJsonObject(templateData.specifications);
  for (const [k, v] of Object.entries(extraSpecs)) {
    if (v !== null && v !== undefined && String(v).trim()) {
      specs.push({ label: k, value: String(v).trim() });
    }
  }

  const rawSubs = Array.isArray(r.subspaces) ? r.subspaces : [];
  const subspaces = rawSubs.map(normalizeSpaceCard);

  return {
    ...card,
    templateData,
    specs,
    files,
    imageFiles: files.filter((f) => f.isImage),
    docFiles: files.filter((f) => !f.isImage),
    subspaces,
  };
}

export async function fetchSalesSpaces(
  cancelController?: RequestCancelController
): Promise<{
  ok: boolean;
  aborted?: boolean;
  items: SalesSpaceCard[];
  error: string | null;
}> {
  const res = await httpRequest<unknown[]>({
    path: API_ENDPOINTS.salesSpaces,
    method: 'GET',
    cancelController,
  });
  if (!res.ok) {
    return {
      ok: false,
      aborted: res.aborted,
      items: [],
      error: res.aborted ? null : res.error || '共享空间加载失败',
    };
  }
  const rawList = Array.isArray(res.data) ? res.data : [];
  return {
    ok: true,
    items: rawList.map(normalizeSpaceCard),
    error: null,
  };
}

export async function fetchSalesSpaceDetail(
  id: string,
  cancelController?: RequestCancelController
): Promise<{
  ok: boolean;
  aborted?: boolean;
  data: SalesSpaceDetail | null;
  error: string | null;
}> {
  const res = await httpRequest<Record<string, unknown>>({
    path: API_ENDPOINTS.salesSpaceById(id),
    method: 'GET',
    cancelController,
  });
  if (!res.ok || !res.data) {
    return {
      ok: false,
      aborted: res.aborted,
      data: null,
      error: res.aborted ? null : res.error || '共享空间详情加载失败',
    };
  }
  return { ok: true, data: normalizeSpaceDetail(res.data), error: null };
}
