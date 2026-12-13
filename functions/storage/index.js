/**
 * @fileoverview 存储工厂 - 创建和管理存储提供者（CAT-10 Fail-Closed）
 * @module storage/index
 */

import { TelegramStorageProvider } from './providers/telegram.js';
import { R2StorageProvider } from './providers/r2.js';
import { S3StorageProvider } from './providers/s3.js';

export const StorageProviderType = {
  TELEGRAM: 'telegram',
  R2: 'r2',
  S3: 's3',
};

const providerRegistry = {
  [StorageProviderType.TELEGRAM]: TelegramStorageProvider,
  [StorageProviderType.R2]: R2StorageProvider,
  [StorageProviderType.S3]: S3StorageProvider,
};

const providerCache = new WeakMap();

function getProviderCacheBucket(env) {
  if (!env || typeof env !== 'object') {
    return null;
  }

  let bucket = providerCache.get(env);
  if (!bucket) {
    bucket = new Map();
    providerCache.set(env, bucket);
  }
  return bucket;
}

/**
 * 获取存储提供者实例。
 *
 * CAT-10 安全语义：
 * - 未显式指定 `providerType` 时默认读取 `env.STORAGE_PROVIDER || 'r2'`；
 * - 显式指定非 R2 `providerType`（如镜像写入 `'s3'`/`'telegram'`、回收站镜像清理）时，
 *   默认 `allowFallback = false`（fail-closed）：未知或未配置时返回 `null`，
 *   彻底杜绝未配置镜像静默回退到 R2 写入并永久泄漏 R2 孤儿对象！
 * - 仅在调用方明确传入 `{ allowFallback: true }` 时回退到默认 R2。
 *
 * @param {Object} env - Cloudflare Workers 环境对象
 * @param {string|null} [providerType=null] - 指定提供者类型
 * @param {{ allowFallback?: boolean }} [options]
 * @returns {import('./base-provider.js').BaseStorageProvider | null}
 */
export function getStorageProvider(env = {}, providerType = null, options = {}) {
  const hasExplicitType = providerType !== null && providerType !== undefined && String(providerType).trim() !== '';
  const allowFallback =
    options?.allowFallback !== undefined ? Boolean(options.allowFallback) : !hasExplicitType;

  const type = String(
    hasExplicitType ? providerType : env?.STORAGE_PROVIDER || StorageProviderType.R2
  )
    .trim()
    .toLowerCase();

  const cacheBucket = getProviderCacheBucket(env);
  if (cacheBucket?.has(type)) {
    return cacheBucket.get(type);
  }

  const ProviderClass = providerRegistry[type];
  if (!ProviderClass) {
    console.warn(`Unknown storage provider: ${type}`);
    if (allowFallback && type !== StorageProviderType.R2) {
      return getStorageProvider(env, StorageProviderType.R2, { allowFallback: true });
    }
    return null;
  }

  const provider = new ProviderClass(env);

  if (!provider.isConfigured()) {
    console.warn(`Storage provider ${type} is not properly configured`);
    if (type !== StorageProviderType.R2) {
      if (allowFallback) {
        console.warn('Falling back to R2 storage');
        return getStorageProvider(env, StorageProviderType.R2, { allowFallback: true });
      }
      return null;
    }
  }

  cacheBucket?.set(type, provider);
  return provider;
}
