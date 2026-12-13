/**
 * @fileoverview S3 兼容存储提供者
 * @module storage/providers/s3
 *
 * 支持 Amazon S3 及兼容服务：MinIO、阿里云 OSS、腾讯 COS 等
 */

import { BaseStorageProvider } from '../base-provider.js';
import { getFileUrl } from '../_shared/utils.js';
import { safeExternalFetch, cancelResponseBodySafely } from '../../lib/net/safe-fetch.js';
import { sanitizeUpstreamStorageResponse } from '../_shared/response-security.js';

const MAX_IN_MEMORY_HASH_BYTES = 16 * 1024 * 1024;

function mergeAbortSignalWithTimeout(callerSignal, timeoutMs) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!callerSignal) return timeoutSignal;
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([callerSignal, timeoutSignal]);
  }
  return callerSignal;
}

/**
 * RFC 3986 URI 编码（AWS SigV4 规范路径按 `/` 分段编码，兼容特殊字符与路径风格 `/${bucket}/${key}`）。
 */
export function encodeSigV4CanonicalUri(pathname) {
  const normalized = pathname && pathname.startsWith('/') ? pathname : `/${pathname || ''}`;
  return normalized
    .split('/')
    .map((segment) => {
      let decoded = segment;
      try {
        decoded = decodeURIComponent(segment);
      } catch {
        decoded = segment;
      }
      return encodeURIComponent(decoded).replace(
        /[!'()*]/g,
        (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
      );
    })
    .join('/');
}

/**
 * S3 兼容存储提供者
 */
export class S3StorageProvider extends BaseStorageProvider {
  constructor(env) {
    super(env);
    this.name = 's3';
  }

  /**
   * 检查 S3 配置是否完整
   * @returns {boolean}
   */
  isConfigured() {
    return !!(
      this.env.S3_ENDPOINT &&
      this.env.S3_BUCKET &&
      this.env.S3_ACCESS_KEY_ID &&
      this.env.S3_SECRET_ACCESS_KEY
    );
  }

  /**
   * 上传文件到 S3
   * @param {File|Blob} file
   * @param {Object} options
   * @returns {Promise<import('../base-provider.js').UploadResult>}
   */
  async upload(file, options = {}) {
    if (!this.isConfigured()) {
      return { success: false, error: 'S3 not configured' };
    }

    const fileName = options.fileName || file.name || 'file';
    const fileId = this.generateFileId(fileName);
    const contentType = file.type || options.contentType || 'application/octet-stream';

    // 文件大小限制保护（100MB）
    const MAX_FILE_SIZE = 100 * 1024 * 1024;
    if (file.size > MAX_FILE_SIZE) {
      return { success: false, error: `File size ${file.size} exceeds maximum ${MAX_FILE_SIZE}` };
    }

    try {
      const url = this._buildUrl(fileId);
      const parsedUrl = new URL(url);
      const canonicalUri = encodeSigV4CanonicalUri(parsedUrl.pathname);
      const method = 'PUT';

      // 大于 16MB 时使用流式 UNSIGNED-PAYLOAD 上传，避免 100MB arrayBuffer() 在 Workers 128MB 内存限制下 OOM
      const useStreamingUpload =
        Number(file.size || 0) > MAX_IN_MEMORY_HASH_BYTES && typeof file.stream === 'function';
      let uploadBody;
      let contentLength;
      let payloadHash;

      if (useStreamingUpload) {
        uploadBody = file.stream();
        contentLength = Number(file.size);
        payloadHash = 'UNSIGNED-PAYLOAD';
      } else {
        const arrayBuffer = await file.arrayBuffer();
        uploadBody = arrayBuffer;
        contentLength = arrayBuffer.byteLength;
        payloadHash = await this._sha256Hex(arrayBuffer);
      }

      const headers = await this._signRequest(
        method,
        canonicalUri,
        {
          'Content-Type': contentType,
          'Content-Length': String(contentLength),
          'x-amz-content-sha256': payloadHash,
        },
        useStreamingUpload ? null : uploadBody,
        { host: parsedUrl.host }
      );

      const response = await safeExternalFetch(url, {
        method,
        headers,
        body: uploadBody,
        timeoutMs: 60000,
        rejectRedirect: true,
      });

      if (!response.ok) {
        const errorText = await response.text().catch(() => '');
        console.error('S3 upload error:', errorText);
        return { success: false, error: `S3 upload failed: ${response.status}` };
      }

      await cancelResponseBodySafely(response);

      return {
        success: true,
        fileId: fileId,
        url: getFileUrl(fileId),
        metadata: {
          storageProvider: this.name,
          storageId: fileId,
          fileName: fileName,
          fileSize: file.size,
          contentType: contentType,
        },
      };
    } catch (error) {
      console.error('S3 upload error:', error);
      return { success: false, error: `S3 upload failed: ${error.message}` };
    }
  }

  /**
   * 从 S3 获取文件
   * @param {string} fileId
   * @param {Request} [request]
   * @returns {Promise<Response>}
   */
  async getFile(fileId, request, signal = null) {
    if (!this.isConfigured()) {
      return new Response('S3 not configured', { status: 500 });
    }

    try {
      const url = this._buildUrl(fileId);
      const parsedUrl = new URL(url);
      const canonicalUri = encodeSigV4CanonicalUri(parsedUrl.pathname);
      const method = 'GET';

      // 传递 Range/条件请求 headers
      const passthroughHeaders = {};
      if (request) {
        for (const h of [
          'Range',
          'If-None-Match',
          'If-Modified-Since',
          'If-Match',
          'If-Unmodified-Since',
        ]) {
          const val = request.headers.get(h);
          if (val) passthroughHeaders[h] = val;
        }
      }

      const headers = await this._signRequest(
        method,
        canonicalUri,
        {
          'x-amz-content-sha256': 'UNSIGNED-PAYLOAD',
          ...passthroughHeaders,
        },
        null,
        { host: parsedUrl.host }
      );

      const response = await safeExternalFetch(url, {
        method,
        headers,
        timeoutMs: 30000,
        rejectRedirect: true,
        signal: mergeAbortSignalWithTimeout(signal, 30000),
      });

      // 304 Not Modified 合法透传（不再被 !response.ok 误转为 500）
      if (response.status === 304) {
        await cancelResponseBodySafely(response);
        return sanitizeUpstreamStorageResponse(response);
      }

      if (!response.ok) {
        await cancelResponseBodySafely(response);
        if (response.status === 404) {
          return new Response('File not found', { status: 404 });
        }
        return new Response('Failed to retrieve file', { status: 500 });
      }

      return sanitizeUpstreamStorageResponse(response);
    } catch (error) {
      console.error('S3 get file error:', error);
      return new Response('Failed to retrieve file', { status: 500 });
    }
  }

  /**
   * 从 S3 删除文件
   * @param {string} fileId
   * @returns {Promise<boolean>}
   */
  async deleteFile(fileId) {
    if (!this.isConfigured()) {
      return false;
    }

    try {
      const url = this._buildUrl(fileId);
      const parsedUrl = new URL(url);
      const canonicalUri = encodeSigV4CanonicalUri(parsedUrl.pathname);
      const method = 'DELETE';

      const headers = await this._signRequest(
        method,
        canonicalUri,
        {
          'x-amz-content-sha256': 'UNSIGNED-PAYLOAD',
        },
        null,
        { host: parsedUrl.host }
      );

      const response = await safeExternalFetch(url, {
        method,
        headers,
        timeoutMs: 15000,
        rejectRedirect: true,
      });
      const ok = response.ok || response.status === 404;
      await cancelResponseBodySafely(response);
      return ok;
    } catch (error) {
      console.error('S3 delete error:', error);
      return false;
    }
  }

  /**
   * 构建 S3 URL
   * @private
   */
  _buildUrl(key) {
    const endpoint = this.env.S3_ENDPOINT.replace(/\/$/, '');
    const bucket = this.env.S3_BUCKET;

    // 支持路径风格和虚拟主机风格
    if (endpoint.includes(bucket)) {
      return `${endpoint}/${key}`;
    }
    return `${endpoint}/${bucket}/${key}`;
  }

  /**
   * AWS Signature Version 4 签名
   * @private
   */
  async _signRequest(method, canonicalUri, additionalHeaders = {}, body = null, options = {}) {
    const region = this.env.S3_REGION || 'auto';
    const service = 's3';
    const accessKeyId = this.env.S3_ACCESS_KEY_ID;
    const secretAccessKey = this.env.S3_SECRET_ACCESS_KEY;

    const now = options.now instanceof Date ? options.now : new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);

    // 构建主机名（优先使用最终请求 URL 的 host）
    const host = options.host || new URL(this.env.S3_ENDPOINT).host;

    // 规范请求头
    const headers = {
      Host: host,
      'x-amz-date': amzDate,
      ...additionalHeaders,
    };

    const signedHeaders = Object.keys(headers)
      .map((k) => k.toLowerCase())
      .sort()
      .join(';');

    const canonicalHeaders =
      Object.keys(headers)
        .map((k) => `${k.toLowerCase()}:${headers[k].trim()}`)
        .sort()
        .join('\n') + '\n';

    // 负载哈希
    const payloadHash =
      headers['x-amz-content-sha256'] || (body ? await this._sha256Hex(body) : 'UNSIGNED-PAYLOAD');

    // 规范请求
    const canonicalRequest = [
      method,
      canonicalUri,
      '', // 查询字符串
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n');

    const canonicalRequestHash = await this._sha256Hex(canonicalRequest);

    // 待签字符串
    const algorithm = 'AWS4-HMAC-SHA256';
    const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
    const stringToSign = [algorithm, amzDate, credentialScope, canonicalRequestHash].join('\n');

    // 签名密钥
    const kDate = await this._hmac(`AWS4${secretAccessKey}`, dateStamp);
    const kRegion = await this._hmac(kDate, region);
    const kService = await this._hmac(kRegion, service);
    const kSigning = await this._hmac(kService, 'aws4_request');

    // 计算签名
    const signature = await this._hmacHex(kSigning, stringToSign);

    // 授权头
    const authorization = `${algorithm} Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    return {
      ...headers,
      Authorization: authorization,
    };
  }

  /**
   * HMAC-SHA256
   * @private
   */
  async _hmac(key, data) {
    const encoder = new TextEncoder();
    const keyData = typeof key === 'string' ? encoder.encode(key) : key;
    const dataData = encoder.encode(data);

    const cryptoKey = await crypto.subtle.importKey(
      'raw',
      keyData,
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );

    return new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, dataData));
  }

  /**
   * HMAC-SHA256 (返回十六进制)
   * @private
   */
  async _hmacHex(key, data) {
    const result = await this._hmac(key, data);
    return Array.from(result)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }

  /**
   * SHA-256 哈希 (返回十六进制)
   * @private
   */
  async _sha256Hex(data) {
    const encoder = new TextEncoder();
    const dataBuffer = typeof data === 'string' ? encoder.encode(data) : data;
    const hashBuffer = await crypto.subtle.digest('SHA-256', dataBuffer);
    return Array.from(new Uint8Array(hashBuffer))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
}
