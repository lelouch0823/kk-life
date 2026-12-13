/**
 * 通用文件处理工具 (SOTA 版)
 * 封装文件上传、CAS 去重、安全校验逻辑
 *
 * 特性：
 * - 可配置的文件类型 / 大小限制（从 env 或 options 读取）
 * - 扩展名 ↔ MIME 一致性校验 + 危险扩展名拦截
 * - CAS 秒传（基于 contentHash）
 * - 兼容 Cloudflare Pages / Workers 环境
 *
 * @module utils/file-utils
 */

import { generateId, now, sha256Hex } from './id.js';
import { MSG } from './messages.js';
import {
  getBlobByHash,
  createBlob,
  incrementRefCount,
  decrementRefCount,
  replaceDeletingBlobWithNewPhysicalKey,
} from './blob-utils.js';
import { FileRepository } from '../../repositories/FileRepository.js';
import { AppError, BadRequestError } from '../../lib/hono/errors.js';

// ============================================================
// 安全常量
// ============================================================

/** 危险扩展名黑名单 — 永远拒绝 */
const DANGEROUS_EXTENSIONS = new Set([
  'exe',
  'bat',
  'cmd',
  'com',
  'msi',
  'scr',
  'pif',
  'vbs',
  'vbe',
  'js',
  'jse',
  'wsf',
  'wsh',
  'ps1',
  'dll',
  'sys',
  'cpl',
  'inf',
  'reg',
  'hta',
  'svg',
  'html',
  'htm',
  'xhtml',
  'xml',
  'shtml',
]);

const DANGEROUS_MIME_TYPES = new Set([
  'image/svg+xml',
  'text/html',
  'application/xhtml+xml',
  'application/xml',
  'text/xml',
  'application/javascript',
  'text/javascript',
]);

/** 默认允许的 MIME 类型前缀 (宽松模式) */
const DEFAULT_ALLOWED_MIME_PREFIXES = [
  'image/',
  'video/',
  'audio/',
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats',
  'application/vnd.ms-excel',
  'application/vnd.ms-powerpoint',
  'text/plain',
  'text/csv',
  'application/zip',
  'application/x-rar',
  'application/gzip',
];

/** Cloudflare Workers 最大请求体 100MB */
const CF_MAX_UPLOAD_SIZE = 100 * 1024 * 1024;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/i;

// ============================================================
// 内部工具
// ============================================================

/**
 * 从文件名中提取扩展名（小写）
 * @param {string} name
 * @returns {string}
 */
function getExtension(name) {
  if (!name) return '';
  const parts = name.split('.');
  return parts.length > 1 ? parts.pop().toLowerCase() : '';
}

/**
 * 校验 MIME 类型是否在允许列表中
 * @param {string} mimeType
 * @param {string[]} allowed
 * @returns {boolean}
 */
function isMimeAllowed(mimeType, allowed) {
  if (!mimeType) return false;
  return allowed.some((prefix) => mimeType === prefix || mimeType.startsWith(prefix));
}

/**
 * 获取最大上传大小（字节）
 * 优先级：options.maxSize > env.MAX_UPLOAD_SIZE > CF_MAX_UPLOAD_SIZE
 */
function resolveMaxSize(env, options) {
  if (options?.maxSize) return options.maxSize;
  if (env?.MAX_UPLOAD_SIZE) return Number(env.MAX_UPLOAD_SIZE);
  return CF_MAX_UPLOAD_SIZE;
}

/**
 * 获取允许的 MIME 前缀
 */
function resolveAllowedMimes(options) {
  return options?.allowedMimePrefixes || DEFAULT_ALLOWED_MIME_PREFIXES;
}

function assertSha256Hex(value, label) {
  if (value == null || value === '') return;
  if (typeof value !== 'string' || !SHA256_HEX_PATTERN.test(value)) {
    throw new BadRequestError(`Invalid ${label}`);
  }
}

/**
 * 生成不冲突的文件名
 * @param {FileRepository} repo
 * @param {string} folderId
 * @param {string} fileName
 * @returns {Promise<string>}
 */
// R2（审查 F-2）：导出供 manage/files 的 instant-upload 端点复用，
// 保证秒传建行的重命名语义与 storeFile 场景 B 完全一致
export async function generateUniqueName(repo, folderId, fileName) {
  let name = fileName;
  const ext = getExtension(name);
  const base = ext ? name.substring(0, name.lastIndexOf('.')) : name;
  let counter = 1;
  const MAX_RETRIES = 1000;

  while (await repo.findByNameInFolder(folderId, name)) {
    if (counter >= MAX_RETRIES) {
      // 超过重试上限，使用 UUID 后缀确保唯一
      const uuid = crypto.randomUUID().replace(/-/g, '').substring(0, 8);
      name = `${base}_${uuid}${ext ? '.' + ext : ''}`;
      break;
    }
    name = `${base} (${counter})${ext ? '.' + ext : ''}`;
    counter++;
  }
  return name;
}

// ============================================================
// 公共 API
// ============================================================

/**
 * 存储文件（支持 CAS 秒传）
 *
 * @param {Object} env 环境对象
 * @param {File} file 文件对象
 * @param {Object} [options] 选项
 * @param {string} [options.contentHash] 前端计算的 SHA-256 哈希（用于 CAS 去重）
 * @param {string} [options.originalHash] 原始文件的 SHA-256 哈希（用于跨设备/浏览器去重）
 * @param {string} [options.folderId='root'] 目标文件夹 ID
 * @param {string} [options.createdBy] 创建者信息
 * @param {number} [options.maxSize] 自定义最大文件大小（字节）
 * @param {string[]} [options.allowedMimePrefixes] 自定义允许的 MIME 前缀
 * @param {boolean} [options.skipTypeCheck=false] 跳过类型检查
 * @returns {Promise<Object>} 上传结果 { id, storageKey, url, instantUpload, ... }
 */
export async function storeFile(env, file, options = {}) {
  const { contentHash: inputHash, originalHash, folderId = 'root', createdBy } = options;
  assertSha256Hex(inputHash, 'contentHash');
  assertSha256Hex(originalHash, 'originalHash');
  const normalizedInputHash = inputHash ? inputHash.toLowerCase() : null;
  const normalizedOriginalHash = originalHash ? originalHash.toLowerCase() : null;

  // ── 1. 基础验证 ──
  if (!file || !(file instanceof File)) {
    throw new BadRequestError(MSG.FILE.SELECT_FILE);
  }

  let fileName = file.name || 'unnamed';
  const fileSize = file.size;
  const mimeType =
    String(file.type || '')
      .split(';')[0]
      .trim()
      .toLowerCase() || 'application/octet-stream';

  // ── 2. 安全校验 ──
  const ext = getExtension(fileName);

  // 2a. 危险扩展名拦截
  if (DANGEROUS_EXTENSIONS.has(ext)) {
    throw new BadRequestError(MSG.FILE.DANGEROUS_TYPE);
  }

  // 2b. 主动内容 MIME 拦截 + 白名单校验
  if (DANGEROUS_MIME_TYPES.has(mimeType)) {
    throw new BadRequestError(MSG.FILE.INVALID_TYPE);
  }
  if (!options.skipTypeCheck) {
    const allowed = resolveAllowedMimes(options);
    if (!isMimeAllowed(mimeType, allowed)) {
      throw new BadRequestError(MSG.FILE.INVALID_TYPE);
    }
  }

  // 2c. 文件大小限制
  const maxSize = resolveMaxSize(env, options);
  if (fileSize > maxSize) {
    throw new AppError(MSG.FILE.SIZE_LIMIT, 413, 'FILE_TOO_LARGE');
  }

  // ── 3. 哈希计算 ──
  // 调用方提供的 hash 只作为 CAS hint；CAS 使用服务端计算并校验后的 SHA-256。
  // 优先用 DigestStream 流式哈希：arrayBuffer 会把整个文件再复制一份进内存
  //（Workers isolate 上限 128MB，大文件 + clientHash 组合会直接 OOM）
  let contentHash = null;
  let fileBuffer = null;
  if (normalizedInputHash || fileSize < 50 * 1024 * 1024) {
    try {
      if (
        typeof crypto !== 'undefined' &&
        typeof crypto.DigestStream === 'function' &&
        typeof file.stream === 'function'
      ) {
        const digestStream = new crypto.DigestStream('SHA-256');
        await file.stream().pipeTo(digestStream);
        const rawDigest = await digestStream.digest;
        contentHash = Array.from(new Uint8Array(rawDigest))
          .map((b) => b.toString(16).padStart(2, '0'))
          .join('');
      } else {
        // Node 测试环境回退：一次性读取
        fileBuffer = await file.arrayBuffer();
        contentHash = await sha256Hex(fileBuffer);
      }
      if (normalizedInputHash && contentHash !== normalizedInputHash) {
        throw new BadRequestError('contentHash does not match file content');
      }
    } catch (e) {
      if (normalizedInputHash) {
        throw e;
      }
      console.warn('Hash calculation failed, proceeding without CAS:', e.message);
    }
  }

  const fileRepo = new FileRepository(env.DB);

  // ── 3.1 同名文件检测 (SOTA) ──
  const existingFile = await fileRepo.findByNameInFolder(folderId, fileName);
  if (existingFile) {
    // 场景 A: 同名且内容相同 (Hash 一致) -> 秒传
    if (contentHash && existingFile.content_hash === contentHash) {
      return {
        id: existingFile.id,
        storageKey: existingFile.storage_key,
        storage_key: existingFile.storage_key,
        name: existingFile.name,
        size: existingFile.size,
        type: existingFile.mime_type,
        url: `/file/${existingFile.storage_key}`,
        instantUpload: true,
        isDuplicate: true, // 标记为重复文件
      };
    }

    // 场景 B: 同名但内容不同 -> 自动重命名
    fileName = await generateUniqueName(fileRepo, folderId, fileName);
  }

  // ── 4. CAS 秒传检测与 0123_ 两阶段墓碑锁适配 ──
  let storageKey;
  let isInstantUpload = false;
  let claimedBlobRef = false;
  let uploadedFallbackKey = false;
  let existingBlob = null;

  if (contentHash) {
    existingBlob = await getBlobByHash(env, contentHash);
    if (existingBlob && existingBlob.gc_state !== 'deleting') {
      // 认领检查（审查 B4 + 0123 墓碑锁）：仅当 gc_state != 'deleting' 且 changes()=1 时才拿到引用权
      const claimed = await incrementRefCount(env, contentHash);
      if (claimed) {
        storageKey = existingBlob.storage_key || contentHash;
        isInstantUpload = true;
        claimedBlobRef = true;
      }
    }
  }

  // ── 5. 实际上传到 R2 ──
  if (!storageKey) {
    const cleanupOrphanImmutableKey = async (orphanKey) => {
      if (!orphanKey || !env.R2_BUCKET || typeof env.R2_BUCKET.delete !== 'function') return;
      try {
        await env.R2_BUCKET.delete(orphanKey);
      } catch (cleanupErr) {
        console.warn(
          '[storeFile] Failed to cleanup orphan immutable R2 object:',
          orphanKey,
          cleanupErr?.message || cleanupErr
        );
      }
    };

    /**
     * CAT-11 / 0123 不可变物理键防 ABA 协议：
     * - 永远写入全局唯一键 `cas/<hash>/<uuid>`，绝不覆写正在被 GC 删除的旧 `contentHash` 物理键；
     * - 若竞争败北切回其他并发上传者的 `latestBlob.storage_key` 或认领失败，立即补偿删除未引用的 `freshKey`，杜绝 R2 孤儿对象。
     */
    const uploadAndClaimWithImmutableKey = async (errorMessage) => {
      const freshKey = `cas/${contentHash}/${crypto.randomUUID()}`;
      await env.R2_BUCKET.put(freshKey, fileBuffer || file, {
        httpMetadata: { contentType: mimeType },
      });

      let claimedKey = null;
      try {
        const replaced =
          typeof replaceDeletingBlobWithNewPhysicalKey === 'function'
            ? await replaceDeletingBlobWithNewPhysicalKey(env, {
                contentHash,
                storageKey: freshKey,
                size: fileSize,
                mimeType,
              })
            : false;
        if (replaced) {
          claimedKey = freshKey;
          return freshKey;
        }

        const insertedAfterGc = await createBlob(env, contentHash, fileSize, mimeType, {
          storageKey: freshKey,
        });
        if (insertedAfterGc) {
          claimedKey = freshKey;
          return freshKey;
        }

        const reclaimed = await incrementRefCount(env, contentHash);
        if (!reclaimed) {
          throw new Error(errorMessage);
        }
        const latestBlob = await getBlobByHash(env, contentHash);
        claimedKey = latestBlob?.storage_key || freshKey;
        if (claimedKey !== freshKey) {
          await cleanupOrphanImmutableKey(freshKey);
        }
        return claimedKey;
      } catch (err) {
        if (!claimedKey) {
          await cleanupOrphanImmutableKey(freshKey);
        }
        throw err;
      }
    };

    if (contentHash && existingBlob) {
      // 无论读快照时已是 deleting 还是 incrementRefCount 因并发切入 deleting 返回 false，
      // 只要已有 blob 记录但未能认领，严禁覆写旧 contentHash 物理键（防 ABA）
      storageKey = await uploadAndClaimWithImmutableKey(
        'Failed to claim CAS blob reference after deleting tombstone race'
      );
      claimedBlobRef = true;
    } else {
      storageKey =
        contentHash || `fallback-${Date.now()}-${Math.random().toString(36).substring(2, 10)}`;

      await env.R2_BUCKET.put(storageKey, fileBuffer || file, {
        httpMetadata: { contentType: mimeType },
      });

      if (contentHash) {
        const inserted = await createBlob(env, contentHash, fileSize, mimeType, {
          storageKey,
        });
        if (inserted) {
          claimedBlobRef = true;
        } else {
          const incremented = await incrementRefCount(env, contentHash);
          if (incremented) {
            const activeBlob = await getBlobByHash(env, contentHash);
            if (activeBlob?.storage_key) {
              storageKey = activeBlob.storage_key;
            }
            claimedBlobRef = true;
          } else {
            // 窗口内刚进入 deleting 墓碑锁或已被 GC 删除：切换不可变物理键防 ABA 并清理孤儿键
            storageKey = await uploadAndClaimWithImmutableKey(
              'Failed to claim CAS blob reference after retry'
            );
            claimedBlobRef = true;
          }
        }
      } else {
        uploadedFallbackKey = true;
      }
    }
  }

  // ── 6. 保存数据库记录（失败时补偿回滚 blob 引用或清理独占 fallback 对象）──
  const fileId = generateId();
  const timestamp = now();

  try {
    await fileRepo.create({
      id: fileId,
      folderId: folderId,
      name: fileName, // 使用可能重命名后的名称
      originalName: file.name || fileName, // 原始名称
      storageKey: storageKey,
      size: fileSize,
      mimeType: mimeType,
      contentHash: contentHash,
      originalHash: normalizedOriginalHash || contentHash,
      createdBy: createdBy,
      createdAt: timestamp,
      updatedAt: timestamp,
    });
  } catch (createErr) {
    if (claimedBlobRef && contentHash) {
      try {
        await decrementRefCount(env, contentHash);
      } catch (rollbackErr) {
        console.warn(
          '[storeFile] Failed to rollback blob ref_count after fileRepo.create failure:',
          contentHash,
          rollbackErr?.message || rollbackErr
        );
      }
    } else if (uploadedFallbackKey && env.R2_BUCKET && storageKey) {
      try {
        await env.R2_BUCKET.delete(storageKey);
      } catch (rollbackErr) {
        console.warn(
          '[storeFile] Failed to cleanup fallback R2 object after fileRepo.create failure:',
          storageKey,
          rollbackErr?.message || rollbackErr
        );
      }
    }
    throw createErr;
  }

  return {
    id: fileId,
    storageKey,
    storage_key: storageKey, // 兼容旧代码
    name: fileName,
    size: fileSize,
    type: mimeType,
    url: `/file/${storageKey}`,
    instantUpload: isInstantUpload,
  };
}

/**
 * 根据 MIME 类型和文件名判断文件类型
 * @param {string} mimeType MIME 类型
 * @param {string} name 文件名
 * @returns {'image' | 'pdf' | 'video' | 'file'}
 */
export function getFileType(mimeType, name) {
  if (mimeType?.startsWith('image/')) return 'image';
  if (mimeType?.startsWith('video/')) return 'video';
  if (mimeType === 'application/pdf') return 'pdf';
  const ext = getExtension(name);
  if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'ico'].includes(ext)) return 'image';
  if (['mp4', 'webm', 'mov', 'avi', 'mkv'].includes(ext)) return 'video';
  if (ext === 'pdf') return 'pdf';
  return 'file';
}
