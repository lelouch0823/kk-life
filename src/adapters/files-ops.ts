/**
 * 文件 / 空间 / OAuth / 通知域统一 DTO 适配器（Single Source of Truth）
 * @module adapters/files-ops
 *
 * 隔离后端各端点的字段命名差异（snake_case vs camelCase、脱敏字段、签名 URL），
 * 杜绝视图层直接访问已下线或拼错字段导致的运行时崩溃与静默空白。
 */

export type FileItemSource = 'list' | 'folder' | 'search' | 'trash';

export interface NormalizedFileItem {
  id: string;
  name: string;
  originalName: string;
  size: number;
  mimeType: string;
  type: 'file' | 'folder';
  url: string;
  storageKey: string;
  folderId: string | null;
  parentId: string | null;
  originalPath: string;
  blurhash: string | null;
  createdAt: number | string | null;
  updatedAt: number | string | null;
  deletedAt: number | string | null;
  isPublic: boolean;
  hasPassword: boolean;
  [key: string]: unknown;
}

export interface NormalizedPublicSpaceFile {
  id: string;
  name: string;
  originalName?: string;
  size: number;
  type: string;
  mimeType: string;
  url: string;
  thumbnailUrl?: string | null;
  blurhash?: string | null;
  [key: string]: unknown;
}

export interface NormalizedPublicSpace {
  id?: string;
  name: string;
  description?: string;
  template?: string;
  templateData: Record<string, unknown>;
  coverImage?: string | null;
  coverFileId?: string | null;
  fileCount: number;
  viewCount: number;
  downloadCount?: number;
  files: NormalizedPublicSpaceFile[];
  subspaces: Record<string, unknown>[];
  [key: string]: unknown;
}

export interface NormalizedOAuthToken {
  id: string;
  tokenHint: string;
  clientId: string;
  userId: string;
  scopes: string[];
  expiresAt: number | string | null;
  refreshExpiresAt: number | string | null;
  revoked: boolean;
  createdAt: number | string | null;
  isExpired: boolean;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function isUnsafeSchemeOrProtocolRelative(value: string): boolean {
  if (hasControlChars(value)) return true;
  if (value.startsWith('//')) return true;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) {
    return !/^(https?|blob):/i.test(value);
  }
  return false;
}

/**
 * 将后端返回的文件标识/存储键解析为可访问的二进制媒体 URL（严禁回退到 JSON 元数据接口）。
 */
export function resolveSafeFileUrl(raw: Record<string, unknown> | string | null | undefined): string {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || isUnsafeSchemeOrProtocolRelative(trimmed)) return '';
    if (
      trimmed.startsWith('/') ||
      /^https?:\/\//i.test(trimmed) ||
      /^blob:/i.test(trimmed)
    ) {
      return trimmed;
    }
    return `/file/${encodeURIComponent(trimmed)}`;
  }

  if (!raw || typeof raw !== 'object') return '';

  const explicitUrl = String(raw.url || '').trim();
  if (
    explicitUrl &&
    !explicitUrl.startsWith('/api/manage/files/') &&
    !isUnsafeSchemeOrProtocolRelative(explicitUrl)
  ) {
    return explicitUrl;
  }

  const storageKey = String(raw.storageKey || raw.storage_key || '').trim();
  if (storageKey) {
    return `/file/${encodeURIComponent(storageKey)}`;
  }

  const id = String(raw.id || '').trim();
  if (id) {
    return `/file/${encodeURIComponent(id)}`;
  }

  return '';
}

/**
 * 归一化文件列表、目录详情、全局搜索与回收站返回项。
 */
export function normalizeFileItem(
  raw: Record<string, unknown> | null | undefined,
  source: FileItemSource = 'list'
): NormalizedFileItem {
  const item = raw && typeof raw === 'object' ? raw : {};
  const id = String(item.id || '');
  const rawType = String(item.type || item.result_type || '').toLowerCase();
  const type: 'file' | 'folder' = rawType === 'folder' ? 'folder' : 'file';
  const name = String(item.name || item.originalName || item.original_name || '');
  const originalName = String(item.originalName || item.original_name || name);
  const storageKey = String(item.storageKey || item.storage_key || '');
  const mimeType = String(item.mimeType || item.mime_type || '');
  const url = type === 'folder' ? '' : resolveSafeFileUrl(item);

  return {
    ...item,
    id,
    name,
    originalName,
    size: Number(item.size || 0),
    mimeType,
    type,
    url,
    storageKey,
    folderId: (item.folderId ?? item.folder_id ?? null) as string | null,
    parentId: (item.parentId ?? item.parent_id ?? null) as string | null,
    originalPath: String(
      item.originalPath || item.original_path || item.folder_name || item.folderName || ''
    ),
    blurhash: typeof item.blurhash === 'string' && item.blurhash ? item.blurhash : null,
    createdAt: (item.createdAt ?? item.created_at ?? null) as number | string | null,
    updatedAt: (item.updatedAt ?? item.updated_at ?? null) as number | string | null,
    deletedAt: (item.deletedAt ?? item.deleted_at ?? null) as number | string | null,
    isPublic: Boolean(item.isPublic ?? item.is_public),
    hasPassword: Boolean(item.hasPassword ?? item.has_password),
    _source: source,
  };
}

/**
 * 归一化回收站项目（兼容后端 `url` 与 `original_path` 字段契约）。
 */
export function normalizeTrashItem(raw: Record<string, unknown> | null | undefined): NormalizedFileItem {
  const normalized = normalizeFileItem(raw, 'trash');
  return {
    ...normalized,
    thumbnail: typeof normalized.thumbnail === 'string' && normalized.thumbnail
      ? normalized.thumbnail
      : normalized.url,
  };
}

/**
 * 提取媒体 URL 的规范去重键：剥离 `?access=` 等临时签名参数，统一比较路径部分。
 */
export function extractCanonicalMediaKey(url: string): string {
  const trimmed = String(url || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed, 'http://local.invalid');
    if (parsed.origin === 'http://local.invalid') {
      return decodeURIComponent(parsed.pathname);
    }
    return `${parsed.origin}${decodeURIComponent(parsed.pathname)}`;
  } catch {
    const qIndex = trimmed.indexOf('?');
    return qIndex >= 0 ? trimmed.slice(0, qIndex) : trimmed;
  }
}

function hasAccessSignature(url: string): boolean {
  return /[?&]access=/.test(url);
}

/**
 * 归一化公开/销售空间详情：
 * - 优先消费后端已签发 `?access=` 的 `space.files`（避免公开访客首图 401 破图）；
 * - 仅当 `templateData.images` 存在后端未注入 `space.files` 的遗留图片时才做补充，
 *   且通过规范路径键去重，彻底消除商品图双份渲染。
 */
export function normalizePublicSpace(
  raw: Record<string, unknown> | null | undefined
): NormalizedPublicSpace {
  const space = raw && typeof raw === 'object' ? raw : {};
  const templateData =
    space.templateData && typeof space.templateData === 'object' && !Array.isArray(space.templateData)
      ? (space.templateData as Record<string, unknown>)
      : {};

  const mediaByKey = new Map<string, NormalizedPublicSpaceFile>();
  const orderedKeys: string[] = [];

  const upsertMedia = (candidate: NormalizedPublicSpaceFile, preferFront = false) => {
    if (!candidate.url) return;
    const key = extractCanonicalMediaKey(candidate.url);
    if (!key) return;

    const existing = mediaByKey.get(key);
    if (existing) {
      // 若新项带有签名而旧项无签名，原地升级为签名版本
      if (hasAccessSignature(candidate.url) && !hasAccessSignature(existing.url)) {
        mediaByKey.set(key, { ...existing, ...candidate, url: candidate.url });
      }
      return;
    }

    mediaByKey.set(key, candidate);
    if (preferFront) {
      orderedKeys.unshift(key);
    } else {
      orderedKeys.push(key);
    }
  };

  // 1. 优先消费后端已排序、已签名的 space.files
  const rawFiles = Array.isArray(space.files) ? space.files : [];
  for (let i = 0; i < rawFiles.length; i += 1) {
    const f = rawFiles[i];
    if (!f || typeof f !== 'object') continue;
    const rec = f as Record<string, unknown>;
    const url = resolveSafeFileUrl(rec);
    if (!url) continue;
    const name = String(rec.name || rec.originalName || rec.original_name || `file-${i + 1}`);
    upsertMedia({
      ...rec,
      id: String(rec.id || `space-file-${i}`),
      name,
      originalName: String(rec.originalName || rec.original_name || name),
      size: Number(rec.size || 0),
      type: String(rec.type || ''),
      mimeType: String(rec.mimeType || rec.mime_type || ''),
      url,
      thumbnailUrl: typeof rec.thumbnailUrl === 'string' ? rec.thumbnailUrl : null,
      blurhash: typeof rec.blurhash === 'string' ? rec.blurhash : null,
    });
  }

  // 2. 仅当 templateData.images 中存在未出现在 space.files 的图片（如离线预览或遗留数据）时补充
  const templateImages = Array.isArray(templateData.images) ? templateData.images : [];
  const missingTemplateMedia: NormalizedPublicSpaceFile[] = [];
  for (let idx = 0; idx < templateImages.length; idx += 1) {
    const rawImg = templateImages[idx];
    const url = resolveSafeFileUrl(typeof rawImg === 'string' ? rawImg : null);
    if (!url) continue;
    const key = extractCanonicalMediaKey(url);
    if (!key || mediaByKey.has(key)) continue;
    const cleanPath = key.split('/').pop() || `image-${idx + 1}`;
    missingTemplateMedia.push({
      id: `p-img-${idx}`,
      url,
      name: cleanPath,
      size: 0,
      type: 'image',
      mimeType: 'image/jpeg',
    });
  }
  for (let i = missingTemplateMedia.length - 1; i >= 0; i -= 1) {
    upsertMedia(missingTemplateMedia[i], true);
  }

  const normalizedFiles = orderedKeys
    .map((key) => mediaByKey.get(key))
    .filter((item): item is NormalizedPublicSpaceFile => Boolean(item));

  return {
    ...space,
    name: String(space.name || ''),
    description: typeof space.description === 'string' ? space.description : undefined,
    template: typeof space.template === 'string' ? space.template : undefined,
    templateData,
    coverImage: typeof space.coverImage === 'string' ? space.coverImage : null,
    coverFileId: typeof space.coverFileId === 'string' ? space.coverFileId : null,
    fileCount: Number(space.fileCount ?? normalizedFiles.length),
    viewCount: Number(space.viewCount ?? 0),
    downloadCount: space.downloadCount !== undefined ? Number(space.downloadCount) : undefined,
    files: normalizedFiles,
    subspaces: Array.isArray(space.subspaces) ? (space.subspaces as Record<string, unknown>[]) : [],
  };
}

/**
 * 归一化 OAuth 活跃令牌记录（后端 S-M1 仅存哈希、不回传明文 accessToken）。
 */
export function normalizeOAuthToken(
  raw: Record<string, unknown> | null | undefined,
  nowMs: number = Date.now()
): NormalizedOAuthToken {
  const item = raw && typeof raw === 'object' ? raw : {};
  const id = String(item.id || '');
  const rawAccess = typeof item.accessToken === 'string' ? item.accessToken.trim() : '';
  const tokenHint = rawAccess
    ? `${rawAccess.slice(0, 12)}…`
    : id
      ? `tok_${id.slice(0, 8)}…`
      : '••••••';

  const expiresAt = (item.expiresAt ?? item.expires_at ?? null) as number | string | null;
  const expiresMs = expiresAt ? new Date(Number(expiresAt) || String(expiresAt)).getTime() : NaN;

  return {
    id,
    tokenHint,
    clientId: String(item.clientId || item.client_id || ''),
    userId: String(item.userId || item.user_id || ''),
    scopes: Array.isArray(item.scopes) ? item.scopes.map(String) : [],
    expiresAt,
    refreshExpiresAt: (item.refreshExpiresAt ?? item.refresh_expires_at ?? null) as
      | number
      | string
      | null,
    revoked: Boolean(item.revoked),
    createdAt: (item.createdAt ?? item.created_at ?? null) as number | string | null,
    isExpired: Number.isFinite(expiresMs) && expiresMs < nowMs,
  };
}

/**
 * 校验站内安全跳转路径（拒绝协议相对路径 //、javascript: 与外部域名）。
 */
export function resolveSafeInternalRoute(
  rawLink: unknown,
  fallbackOrderId?: unknown
): string | null {
  const link = typeof rawLink === 'string' ? rawLink.trim() : '';
  if (link) {
    // 禁止控制字符与协议相对 URL
    if (hasControlChars(link)) return null;
    if (link.startsWith('/') && !link.startsWith('//')) {
      return link;
    }
    return null;
  }

  const orderId = typeof fallbackOrderId === 'string' ? fallbackOrderId.trim() : '';
  if (orderId) {
    return `/admin/orders?id=${encodeURIComponent(orderId)}`;
  }

  return null;
}
