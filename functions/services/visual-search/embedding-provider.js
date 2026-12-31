/**
 * 可插拔图像向量化适配器（ImageEmbeddingProvider）。
 *
 * 默认实现：Cloudflare Workers AI `@cf/google/embeddinggemma-2`（零外部密钥、支持 Matryoshka 512d/768d）。
 * 可插拔预留：`dashscope`（阿里云百炼 `tongyi-embedding-vision-plus`）与 `gemini`（`gemini-embedding-2`），
 * 所有外部出站均强制经 `assertSafeExternalUrl` + `buildSafeExternalFetchOptions` 并释放异常响应流。
 */

import { quantizeUnitVectorToInt8 } from '../../../shared/utils/visual-vector.js';
import { AppError } from '../../lib/hono/errors.js';
import {
  assertSafeExternalUrl,
  buildSafeExternalFetchOptions,
} from '../../lib/hono/_shared/url-security.js';

const EXTERNAL_EMBED_TIMEOUT_MS = 12_000;

/**
 * 分块将 Uint8Array 转为 Base64（避免大数组 apply 栈溢出）
 *
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function bytesToBase64(bytes) {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

/**
 * 兼容多种 Workers AI / REST Embedding 响应结构提取一维浮点数组
 */
function extractFloatVector(payload) {
  if (!payload) return null;
  if (Array.isArray(payload) && typeof payload[0] === 'number') return payload;
  if (Array.isArray(payload?.data)) {
    const first = payload.data[0];
    if (Array.isArray(first) && typeof first[0] === 'number') return first;
    if (Array.isArray(first?.embedding)) return first.embedding;
  }
  if (Array.isArray(payload?.embedding?.values)) return payload.embedding.values;
  if (Array.isArray(payload?.embedding)) return payload.embedding;
  if (Array.isArray(payload?.embeddings) && Array.isArray(payload.embeddings[0])) {
    return payload.embeddings[0];
  }
  if (Array.isArray(payload?.output?.embeddings) && Array.isArray(payload.output.embeddings[0]?.embedding)) {
    return payload.output.embeddings[0].embedding;
  }
  return null;
}

function finalizeEmbedding(rawFloatVec, expectedDim) {
  if (!rawFloatVec || rawFloatVec.length === 0) {
    throw new AppError('图像向量模型返回空向量', 502, 'VISUAL_EMBEDDING_EMPTY');
  }
  // 支持 Matryoshka 截断（模型返回更高维时取前 expectedDim 维再 L2 归一化）
  const sliced =
    rawFloatVec.length > expectedDim ? rawFloatVec.slice(0, expectedDim) : rawFloatVec;
  if (sliced.length !== expectedDim) {
    throw new AppError(
      `图像向量维度不匹配：期望 ${expectedDim}，实际 ${sliced.length}`,
      502,
      'VISUAL_EMBEDDING_DIM_MISMATCH'
    );
  }
  return quantizeUnitVectorToInt8(sliced);
}

/**
 * 创建图像向量化 Provider 实例
 *
 * @param {ReturnType<import('./config.js').resolveVisualSearchConfig>} config
 * @param {Record<string, any>} env
 */
export function createImageEmbeddingProvider(config, env = {}) {
  const providerName = config.provider;

  if (providerName === 'workers-ai') {
    return {
      name: 'workers-ai',
      modelId: config.modelId,
      dimensions: config.dimensions,
      isConfigured: () => Boolean(env?.AI && typeof env.AI.run === 'function'),
      async embedImage(imageBytes, mimeType) {
        if (!env?.AI || typeof env.AI.run !== 'function') {
          throw new AppError('Workers AI 绑定未就绪', 503, 'VISUAL_AI_BINDING_MISSING');
        }
        const dataUri = `data:${mimeType};base64,${bytesToBase64(imageBytes)}`;
        let timer = null;
        const timeoutPromise = new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(new AppError('视觉向量计算超时', 504, 'VISUAL_EMBEDDING_TIMEOUT'));
          }, EXTERNAL_EMBED_TIMEOUT_MS);
        });
        let response;
        try {
          response = await Promise.race([
            env.AI.run(config.modelId, {
              messages: [
                {
                  role: 'user',
                  content: [{ type: 'image', image: dataUri }],
                },
              ],
              dimensions: config.dimensions,
            }),
            timeoutPromise,
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
        return finalizeEmbedding(extractFloatVector(response), config.dimensions);
      },
    };
  }

  if (providerName === 'dashscope') {
    const endpoint = String(
      env?.VISUAL_EMBEDDING_API_URL ||
        'https://dashscope.aliyuncs.com/api/v1/services/embeddings/multimodal-embedding/multimodal-embedding'
    ).trim();
    const apiKey = String(env?.VISUAL_EMBEDDING_API_KEY || '').trim();
    return {
      name: 'dashscope',
      modelId: config.modelId,
      dimensions: config.dimensions,
      isConfigured: () => Boolean(apiKey),
      async embedImage(imageBytes, mimeType) {
        if (!apiKey) {
          throw new AppError('DashScope 视觉向量密钥未配置', 503, 'VISUAL_PROVIDER_NOT_CONFIGURED');
        }
        assertSafeExternalUrl(endpoint);
        const dataUri = `data:${mimeType};base64,${bytesToBase64(imageBytes)}`;
        const res = await fetch(
          endpoint,
          buildSafeExternalFetchOptions({
            method: 'POST',
            timeoutMs: EXTERNAL_EMBED_TIMEOUT_MS,
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({
              model: config.modelId,
              input: { contents: [{ image: dataUri }] },
              parameters: { dimension: config.dimensions },
            }),
          })
        );
        if (!res.ok) {
          await res.body?.cancel?.().catch(() => {});
          throw new AppError(`视觉向量接口异常 (${res.status})`, 502, 'VISUAL_PROVIDER_UPSTREAM_ERROR');
        }
        const payload = await res.json();
        return finalizeEmbedding(extractFloatVector(payload), config.dimensions);
      },
    };
  }

  if (providerName === 'gemini') {
    const apiKey = String(env?.VISUAL_EMBEDDING_API_KEY || '').trim();
    const baseUrl = String(
      env?.VISUAL_EMBEDDING_API_URL || 'https://generativelanguage.googleapis.com/v1beta'
    )
      .trim()
      .replace(/\/+$/, '');
    const endpoint = `${baseUrl}/models/${encodeURIComponent(config.modelId)}:embedContent`;
    return {
      name: 'gemini',
      modelId: config.modelId,
      dimensions: config.dimensions,
      isConfigured: () => Boolean(apiKey),
      async embedImage(imageBytes, mimeType) {
        if (!apiKey) {
          throw new AppError('Gemini 视觉向量密钥未配置', 503, 'VISUAL_PROVIDER_NOT_CONFIGURED');
        }
        assertSafeExternalUrl(endpoint);
        const res = await fetch(
          endpoint,
          buildSafeExternalFetchOptions({
            method: 'POST',
            timeoutMs: EXTERNAL_EMBED_TIMEOUT_MS,
            headers: {
              'Content-Type': 'application/json',
              'x-goog-api-key': apiKey,
            },
            body: JSON.stringify({
              content: {
                parts: [
                  {
                    inline_data: {
                      mime_type: mimeType,
                      data: bytesToBase64(imageBytes),
                    },
                  },
                ],
              },
              outputDimensionality: config.dimensions,
            }),
          })
        );
        if (!res.ok) {
          await res.body?.cancel?.().catch(() => {});
          throw new AppError(`视觉向量接口异常 (${res.status})`, 502, 'VISUAL_PROVIDER_UPSTREAM_ERROR');
        }
        const payload = await res.json();
        return finalizeEmbedding(extractFloatVector(payload), config.dimensions);
      },
    };
  }

  throw new AppError(`不支持的图像向量提供方: ${providerName}`, 500, 'VISUAL_PROVIDER_UNSUPPORTED');
}
