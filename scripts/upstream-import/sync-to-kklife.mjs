#!/usr/bin/env node
/**
 * Stage 3: 将清洗归并目录与压缩后的商品图片幂等导入到 kk-life
 *
 * 安全红线：默认仅允许指向本地开发地址（localhost / 127.0.0.1）；
 * 若指向远端环境，必须经用户明确确认并显式传入 --confirm-remote。
 *
 * 用法：
 *   KK_ADMIN_TOKEN="..." node scripts/upstream-import/sync-to-kklife.mjs \
 *     --catalog ".upstream-import-out/merged-catalog.json" \
 *     --images-manifest ".upstream-import-out/compressed-images/image-manifest.json" \
 *     --base-url "http://127.0.0.1:8080" \
 *     [--batch-size 100] [--dry-run]
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i += 1) {
    const key = argv[i];
    if (!key.startsWith('--')) continue;
    const name = key.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) {
      args[name] = true;
    } else {
      args[name] = next;
      i += 1;
    }
  }
  return args;
}

function isLocalBaseUrl(rawUrl) {
  const parsed = new URL(rawUrl);
  return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
}

function buildDeterministicIdempotencyKey(prefix, payloadObj) {
  const digest = crypto
    .createHash('sha256')
    .update(JSON.stringify(payloadObj))
    .digest('hex')
    .slice(0, 32);
  return `${prefix}-${digest}`;
}

async function fetchWithRateLimitRetry(url, options, maxRetries = 3) {
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const resp = await fetch(url, options);
    if (resp.status !== 429 || attempt === maxRetries) {
      return resp;
    }
    const retryAfterSec = Math.max(
      1,
      Number.parseInt(resp.headers.get('Retry-After') || '5', 10) || 5
    );
    await resp.text().catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, retryAfterSec * 1000));
  }
  throw new Error(`Unreachable retry loop for ${url}`);
}

async function resolveAuthToken({ baseUrl, args }) {
  const directToken = String(args.token || process.env.KK_ADMIN_TOKEN || '').trim();
  if (directToken) return directToken;

  const username = String(args['admin-user'] || process.env.KK_ADMIN_USER || '').trim();
  const password = String(args['admin-pass'] || process.env.KK_ADMIN_PASS || '').trim();
  if (!username || !password) return '';

  const headers = {
    'Content-Type': 'application/json',
    ...(isLocalBaseUrl(baseUrl) ? { 'X-Test-Bypass-RateLimit': '1' } : {}),
  };
  const resp = await fetchWithRateLimitRetry(
    new URL('/api/v1/auth/token', baseUrl).toString(),
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ username, password }),
    }
  );
  const body = await resp.json().catch(() => ({}));
  if (!resp.ok || !body?.data?.token) {
    throw new Error(
      `Failed to obtain admin token (${resp.status}): ${JSON.stringify(body).slice(0, 300)}`
    );
  }
  return String(body.data.token);
}

async function uploadImageIfNeeded({ baseUrl, token, entry, uploadCache }) {
  if (uploadCache[entry.sha256]) {
    return { fileId: uploadCache[entry.sha256], cached: true };
  }

  const buffer = fs.readFileSync(entry.compressedPath);
  const blob = new Blob([buffer], { type: entry.mimeType || 'image/webp' });
  const form = new FormData();
  form.append('file', blob, entry.fileName);

  const uploadUrl = new URL('/api/manage/upload', baseUrl);
  uploadUrl.searchParams.set('context', 'product');
  uploadUrl.searchParams.set('contentHash', entry.sha256);

  const resp = await fetchWithRateLimitRetry(uploadUrl.toString(), {
    method: 'POST',
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(isLocalBaseUrl(baseUrl) ? { 'X-Test-Bypass-RateLimit': '1' } : {}),
    },
    body: form,
  });

  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`Upload failed (${resp.status}) for ${entry.fileName}: ${errText}`);
  }

  const body = await resp.json();
  const fileId = body?.data?.id || body?.data?.file?.id;
  if (!fileId) {
    throw new Error(`Upload response missing data.id for ${entry.fileName}`);
  }

  uploadCache[entry.sha256] = fileId;
  return { fileId, cached: false };
}

async function main() {
  const args = parseArgs(process.argv);
  const baseUrl = String(args['base-url'] || 'http://127.0.0.1:8080').trim();
  const dryRun = Boolean(args['dry-run']);

  if (!isLocalBaseUrl(baseUrl) && !args['confirm-remote'] && !dryRun) {
    console.error(
      `[SECURITY GUARD] Refusing to write to remote URL "${baseUrl}" without explicit --confirm-remote flag.`
    );
    process.exit(1);
  }

  const catalogPath = path.resolve(args.catalog || '.upstream-import-out/merged-catalog.json');
  const catalogData = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
  const manifestPath = args['images-manifest'] ? path.resolve(args['images-manifest']) : null;
  const manifest =
    manifestPath && fs.existsSync(manifestPath)
      ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')).entries || {}
      : {};

  const batchSize = Math.min(Math.max(Number.parseInt(String(args['batch-size'] || '100'), 10) || 100, 1), 500);
  const importMode = args['import-mode'] === 'replace' ? 'replace' : 'safe_merge';
  const items = catalogData.items || [];

  if (dryRun) {
    console.log(
      JSON.stringify(
        {
          dryRun: true,
          baseUrl,
          importMode,
          productsToImport: items.length,
          batches: Math.ceil(items.length / batchSize),
          manifestImagesAvailable: Object.keys(manifest).length,
        },
        null,
        2
      )
    );
    return;
  }

  const token = await resolveAuthToken({ baseUrl, args });
  const cachePath = path.join(path.dirname(catalogPath), 'upload-file-id-cache.json');
  const uploadCache = fs.existsSync(cachePath)
    ? JSON.parse(fs.readFileSync(cachePath, 'utf8'))
    : {};

  const uploadConcurrency = Math.min(
    Math.max(Number.parseInt(String(args['upload-concurrency'] || '8'), 10) || 8, 1),
    16
  );
  const uniqueEntriesByHash = new Map();
  for (const product of items) {
    for (const matchedImg of product.matchedImages || []) {
      const mEntry = manifest[matchedImg.relPath];
      if (mEntry?.sha256 && !uniqueEntriesByHash.has(mEntry.sha256)) {
        uniqueEntriesByHash.set(mEntry.sha256, mEntry);
      }
    }
  }

  const pendingUploads = [...uniqueEntriesByHash.values()].filter(
    (entry) => !uploadCache[entry.sha256]
  );
  if (pendingUploads.length > 0) {
    let cursor = 0;
    let completed = 0;
    const flushCache = () => {
      fs.writeFileSync(cachePath, JSON.stringify(uploadCache, null, 2), 'utf8');
    };
    const worker = async () => {
      while (cursor < pendingUploads.length) {
        const currentIdx = cursor;
        cursor += 1;
        const entry = pendingUploads[currentIdx];
        await uploadImageIfNeeded({
          baseUrl,
          token,
          entry,
          uploadCache,
        });
        completed += 1;
        if (completed % 40 === 0) {
          flushCache();
        }
        if (completed % 250 === 0 || completed === pendingUploads.length) {
          console.error(
            `[sync-to-kklife] uploaded ${completed}/${pendingUploads.length} new images`
          );
        }
      }
    };
    try {
      await Promise.all(
        Array.from({ length: Math.min(uploadConcurrency, pendingUploads.length) }, () => worker())
      );
    } finally {
      flushCache();
    }
  }

  const batchPayloads = [];
  for (const product of items) {
    const fileIds = [];
    const variantImages = [];

    const seenFileIds = new Set();
    for (const matchedImg of product.matchedImages || []) {
      const mEntry = manifest[matchedImg.relPath];
      const fileId = mEntry?.sha256 ? uploadCache[mEntry.sha256] : null;
      if (!fileId || seenFileIds.has(fileId)) continue;
      seenFileIds.add(fileId);
      fileIds.push(fileId);
      variantImages.push({
        image_id: fileId,
        is_primary: fileIds.length === 1 ? 1 : 0,
      });
    }

    batchPayloads.push({
      name: product.name,
      spu: product.spu,
      brand: product.brand || 'ASTIER DE VILLATTE',
      category: product.category || '生活方式',
      series: product.series || undefined,
      images: fileIds.length > 0 ? fileIds : undefined,
      variants: [
        {
          sku: product.spu,
          price: Number(product.price) || 0,
          cost_price: Number(product.cost_price) || 0,
          stock_quantity: 0,
          alert_threshold: 5,
          status: 'active',
          image_id: fileIds[0] || null,
          images: variantImages.length > 0 ? variantImages : undefined,
          supplier_sku: product.upstream_codes?.[0]?.supplier_code || null,
          upstream_codes: product.upstream_codes,
        },
      ],
    });
  }

  let totalCreated = 0;
  let totalUpdated = 0;
  let totalFailed = 0;
  const collectedErrors = [];

  for (let offset = 0; offset < batchPayloads.length; offset += batchSize) {
    const slice = batchPayloads.slice(offset, offset + batchSize);
    const bodyObj = {
      import_mode: importMode,
      items: slice,
    };
    const idempotencyKey = buildDeterministicIdempotencyKey('upstream-catalog', bodyObj);

    const resp = await fetchWithRateLimitRetry(
      new URL('/api/manage/products/batch', baseUrl).toString(),
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(isLocalBaseUrl(baseUrl) ? { 'X-Test-Bypass-RateLimit': '1' } : {}),
        },
        body: JSON.stringify(bodyObj),
      }
    );

    const body = await resp.json();
    if (!resp.ok || !body.success) {
      throw new Error(
        `Batch import failed at offset ${offset} (${resp.status}): ${JSON.stringify(body).slice(0, 500)}`
      );
    }

    totalCreated += Number(body.summary?.createdProducts || 0);
    totalUpdated += Number(body.summary?.updatedProducts || 0);
    totalFailed += Number(body.summary?.failedProducts || 0);
    if (Array.isArray(body.errors) && body.errors.length > 0) {
      collectedErrors.push(...body.errors.slice(0, 20));
    }
    console.error(
      `[sync-to-kklife] batch ${Math.min(offset + slice.length, batchPayloads.length)}/${batchPayloads.length} done (created=${totalCreated}, updated=${totalUpdated}, failed=${totalFailed})`
    );
  }

  console.log(
    JSON.stringify(
      {
        success: true,
        totalProductsSubmitted: batchPayloads.length,
        createdProducts: totalCreated,
        updatedProducts: totalUpdated,
        failedProducts: totalFailed,
        uploadedUniqueImages: Object.keys(uploadCache).length,
        sampleErrors: collectedErrors.slice(0, 10),
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error('[sync-to-kklife] failed:', err);
  process.exit(1);
});
