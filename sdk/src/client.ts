// 自动生成的基础 HTTP 客户端 - 请勿手动修改
// 由 scripts/generate-sdk.js 生成

/** 客户端配置 */
export interface ClientConfig {
  /** API 基础 URL (例如: https://api.example.com/api) */
  baseUrl: string;
  /** 认证 Token (JWT 或 API Key) */
  token?: string;
  /** API Key (用于 X-API-Key 头) */
  apiKey?: string;
  /** 自定义请求头 */
  headers?: Record<string, string>;
  /** 请求超时 (毫秒, 默认 30000) */
  timeout?: number;
}

/** API 错误 */
export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public response?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** 请求选项 */
export interface RequestOptions {
  body?: unknown;
  query?: Record<string, unknown>;
  headers?: Record<string, string>;
  /** 幂等键（用于 POST/PATCH/PUT 请求去重；未传时变更请求自动生成） */
  idempotencyKey?: string;
}

/** API 客户端接口 */
export interface ApiClient {
  request(method: string, path: string, options?: RequestOptions): Promise<unknown>;
}

const MUTATION_METHODS = new Set(['POST', 'PATCH', 'PUT']);

function createIdempotencyKey(): string {
  const uuid =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  return `idem-${uuid}`;
}

/** HTTP 客户端实现 */
export class HttpClient implements ApiClient {
  private baseUrl: string;
  private defaultHeaders: Record<string, string>;
  private timeout: number;

  constructor(config: ClientConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.timeout = config.timeout || 30000;

    this.defaultHeaders = {
      'Content-Type': 'application/json',
      ...config.headers,
    };

    if (config.token) {
      this.defaultHeaders['Authorization'] = `Bearer ${config.token}`;
    }
    if (config.apiKey) {
      this.defaultHeaders['X-API-Key'] = config.apiKey;
    }
  }

  async request(method: string, path: string, options: RequestOptions = {}): Promise<unknown> {
    const normalizedMethod = method.toUpperCase();
    const url = new URL(`${this.baseUrl}${path}`);

    if (options.query) {
      for (const [key, value] of Object.entries(options.query)) {
        if (value !== undefined && value !== null) {
          url.searchParams.set(key, String(value));
        }
      }
    }

    const headers = new Headers(this.defaultHeaders);
    if (options.headers) {
      for (const [key, value] of Object.entries(options.headers)) {
        headers.set(key, value);
      }
    }
    if (options.idempotencyKey) {
      headers.set('Idempotency-Key', options.idempotencyKey);
    } else if (MUTATION_METHODS.has(normalizedMethod) && !headers.has('Idempotency-Key')) {
      headers.set('Idempotency-Key', createIdempotencyKey());
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);

    try {
      const response = await fetch(url.toString(), {
        method: normalizedMethod,
        headers,
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      // 统一只消费一次响应体，避免 response.json() 失败后再调 response.text() 抛 TypeError
      const rawText = await response.text();
      const contentType = response.headers.get('content-type') || '';

      if (!response.ok) {
        let errorBody: unknown = rawText;
        if (rawText.trim()) {
          try {
            errorBody = JSON.parse(rawText);
          } catch {
            errorBody = rawText;
          }
        }
        throw new ApiError(
          `API 请求失败: ${response.status} ${response.statusText}`,
          response.status,
          errorBody,
        );
      }

      if (response.status === 204 || !rawText) {
        return undefined;
      }

      if (contentType.includes('application/json')) {
        return JSON.parse(rawText);
      }
      return rawText;
    } catch (error) {
      clearTimeout(timeoutId);
      if (error instanceof ApiError) throw error;
      if ((error instanceof DOMException || error instanceof Error) && error.name === 'AbortError') {
        throw new ApiError(`请求超时 (${this.timeout}ms)`, 408);
      }
      throw error;
    }
  }

  /** 更新认证 Token */
  setToken(token: string): void {
    this.defaultHeaders['Authorization'] = `Bearer ${token}`;
  }

  /** 更新 API Key */
  setApiKey(apiKey: string): void {
    this.defaultHeaders['X-API-Key'] = apiKey;
  }
}
