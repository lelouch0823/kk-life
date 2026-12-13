import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { executeAIRequest } from '../request-executor.js';

// Mock dependencies
vi.mock('../model-policy.js', () => ({
  parseModels: vi.fn((modelsEnv) => {
    if (!modelsEnv) return [];
    return String(modelsEnv)
      .split(',')
      .map((m) => m.trim())
      .filter(Boolean);
  }),
  resolveModelOrder: vi.fn((models) => models),
  isModelAvailable: vi.fn(() => true),
  getNextAvailableModelIndex: vi.fn((models, currentIndex) => {
    if (currentIndex + 1 < models.length) return currentIndex + 1;
    return -1;
  }),
  markModelRateLimited: vi.fn(),
  recordModelHealth: vi.fn(),
  parseHealthWindow: vi.fn(() => 20),
}));

describe('request-executor', () => {
  const createMockEnv = (overrides = {}) => ({
    AI_API_KEY: 'test-key',
    AI_API_URL: 'https://api.test.com/v1',
    AI_MODELS: 'model-a,model-b',
    AI_MODEL: 'model-a',
    AI_RETRY_ATTEMPTS: '2',
    AI_RETRY_BASE_DELAY_MS: '10', // Small for tests
    AI_RETRY_JITTER_MS: '0',
    ...overrides,
  });

  const createOkResponse = (data = {}) =>
    new Response(JSON.stringify(data), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });

  const createErrorResponse = (status = 503) => new Response('Service Unavailable', { status });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('abort propagation', () => {
    it('passes the request signal into requestFn', async () => {
      const controller = new AbortController();
      let capturedSignal = null;

      await executeAIRequest({
        env: createMockEnv(),
        modelIndex: 0,
        signal: controller.signal,
        requestFn: vi.fn(async ({ signal }) => {
          capturedSignal = signal;
          return createOkResponse({ choices: [] });
        }),
      });

      expect(capturedSignal).toBe(controller.signal);
    });

    it('throws immediately if signal is already aborted', async () => {
      const controller = new AbortController();
      controller.abort('client_disconnect');

      const requestFn = vi.fn();

      await expect(
        executeAIRequest({
          env: createMockEnv(),
          modelIndex: 0,
          signal: controller.signal,
          requestFn,
        })
      ).rejects.toThrow(/aborted/);

      expect(requestFn).not.toHaveBeenCalled();
    });
  });

  describe('abort during retry', () => {
    it('stops retrying when the signal aborts during backoff', async () => {
      const controller = new AbortController();

      let attemptCount = 0;
      const requestFn = vi.fn(async () => {
        attemptCount += 1;
        // Abort on first failure, retry should not happen
        if (attemptCount === 1) {
          setTimeout(() => controller.abort('client_disconnect'), 5);
          throw new Error('Network error (503)');
        }
        throw new Error('Should not reach here');
      });

      const env = createMockEnv({
        AI_RETRY_ATTEMPTS: '3',
        AI_RETRY_BASE_DELAY_MS: '100', // Will be interrupted
      });

      await expect(
        executeAIRequest({
          env,
          modelIndex: 0,
          signal: controller.signal,
          requestFn,
        })
      ).rejects.toThrow(/aborted/);

      expect(attemptCount).toBe(1);
    });
  });

  describe('abort before model switch', () => {
    it('stops model switch recursion when signal aborts', async () => {
      const controller = new AbortController();
      controller.abort('client_disconnect');

      const { isModelAvailable, getNextAvailableModelIndex } = await import('../model-policy.js');
      isModelAvailable.mockReturnValueOnce(false).mockReturnValue(true);
      getNextAvailableModelIndex.mockReturnValue(1);

      const requestFn = vi.fn();

      await expect(
        executeAIRequest({
          env: createMockEnv(),
          modelIndex: 0,
          signal: controller.signal,
          requestFn,
        })
      ).rejects.toThrow(/aborted/);

      // Should not even try to fetch since signal is aborted
      expect(requestFn).not.toHaveBeenCalled();
    });
  });

  describe('retry behavior', () => {
    it('successful retry records retry count', async () => {
      let attempts = 0;
      const requestFn = vi.fn(async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error('Network error (503)');
        }
        return createOkResponse({ choices: [] });
      });

      const result = await executeAIRequest({
        env: createMockEnv({
          AI_RETRY_ATTEMPTS: '2',
          AI_RETRY_BASE_DELAY_MS: '10',
        }),
        modelIndex: 0,
        requestFn,
      });

      expect(result.retryCount).toBe(1);
      expect(attempts).toBe(2);
    });

    it('does not retry 429 on the same model before switching', async () => {
      const requestFn = vi
        .fn()
        .mockResolvedValueOnce(createErrorResponse(429))
        .mockResolvedValueOnce(createOkResponse({ choices: [] }));

      const result = await executeAIRequest({
        env: createMockEnv({
          AI_RETRY_ATTEMPTS: '3',
          AI_RETRY_BASE_DELAY_MS: '10',
        }),
        modelIndex: 0,
        requestFn,
      });

      expect(requestFn).toHaveBeenCalledTimes(2);
      expect(requestFn.mock.calls[0][0].model).toBe('model-a');
      expect(requestFn.mock.calls[1][0].model).toBe('model-b');
      expect(result.model).toBe('model-b');
    });

    it('keeps 429 backoff retries when no fallback model is available', async () => {
      const { getNextAvailableModelIndex } = await import('../model-policy.js');
      getNextAvailableModelIndex.mockReturnValue(-1);

      const requestFn = vi
        .fn()
        .mockResolvedValueOnce(createErrorResponse(429))
        .mockResolvedValueOnce(createOkResponse({ choices: [] }));

      const result = await executeAIRequest({
        env: createMockEnv({
          AI_MODELS: 'model-a',
          AI_RETRY_ATTEMPTS: '1',
          AI_RETRY_BASE_DELAY_MS: '1',
        }),
        modelIndex: 0,
        requestFn,
      });

      expect(requestFn).toHaveBeenCalledTimes(2);
      expect(requestFn.mock.calls[0][0].model).toBe('model-a');
      expect(requestFn.mock.calls[1][0].model).toBe('model-a');
      expect(result.model).toBe('model-a');
      expect(result.retryCount).toBe(1);
    });

    it('marks the current model rate limited when a same-model 429 retry later succeeds', async () => {
      const { getNextAvailableModelIndex, markModelRateLimited } =
        await import('../model-policy.js');
      getNextAvailableModelIndex.mockReturnValue(-1);

      const requestFn = vi
        .fn()
        .mockResolvedValueOnce(createErrorResponse(429))
        .mockResolvedValueOnce(createOkResponse({ choices: [] }));

      const result = await executeAIRequest({
        env: createMockEnv({
          AI_MODELS: 'model-a',
          AI_RETRY_ATTEMPTS: '1',
          AI_RETRY_BASE_DELAY_MS: '1',
        }),
        modelIndex: 0,
        requestFn,
      });

      expect(result.model).toBe('model-a');
      expect(result.retryCount).toBe(1);
      expect(markModelRateLimited).toHaveBeenCalledWith('model-a');
      expect(markModelRateLimited).toHaveBeenCalledTimes(1);
    });
  });

  describe('result metadata', () => {
    it('returns normalized metadata including model, switched, rateLimit, retryCount', async () => {
      const requestFn = vi.fn(async () =>
        createOkResponse({ choices: [{ message: { content: 'ok' } }] })
      );

      const result = await executeAIRequest({
        env: createMockEnv({ AI_MODELS: 'model-a' }),
        modelIndex: 0,
        requestFn,
      });

      expect(result.model).toBe('model-a');
      expect(result.switched).toBe(false);
      expect(result.retryCount).toBe(0);
      expect(result.rateLimit).toBeDefined();
    });

    it('preserves the existing configuration missing message contract', async () => {
      await expect(
        executeAIRequest({
          env: createMockEnv({ AI_API_KEY: '', AI_API_URL: '', AI_MODELS: '' }),
          modelIndex: 0,
          requestFn: vi.fn(),
        })
      ).rejects.toThrow('AI 配置缺失');
    });

    it('blocks private/loopback AI_API_URL before invoking requestFn (SSRF guard)', async () => {
      const requestFn = vi.fn();
      await expect(
        executeAIRequest({
          env: createMockEnv({ AI_API_URL: 'http://127.0.0.1:8080/v1' }),
          modelIndex: 0,
          requestFn,
        })
      ).rejects.toThrow(/内网/);
      expect(requestFn).not.toHaveBeenCalled();
    });

    it('cancels response body before retries/switches, keeps 200 low-quota response while cooling down next turn, and blocks 3xx redirects', async () => {
      const cancelRetryBody = vi.fn().mockResolvedValue(undefined);
      const retryRes = {
        ok: false,
        status: 503,
        headers: new Headers(),
        body: { cancel: cancelRetryBody },
        text: vi.fn().mockResolvedValue('secret internal upstream trace sk-leak12345'),
      };
      const cancel429Body = vi.fn().mockResolvedValue(undefined);
      const rateLimitRes = {
        ok: false,
        status: 429,
        headers: new Headers({ 'modelscope-ratelimit-model-requests-remaining': '0' }),
        body: { cancel: cancel429Body },
      };
      const lowQuotaOkRes = {
        ok: true,
        status: 200,
        headers: new Headers({ 'modelscope-ratelimit-model-requests-remaining': '1' }),
        body: { cancel: vi.fn() },
        json: vi.fn().mockResolvedValue({ choices: [{ message: { content: 'ok-from-b' } }] }),
      };

      const requestFn = vi
        .fn()
        .mockResolvedValueOnce(retryRes)
        .mockResolvedValueOnce(rateLimitRes)
        .mockResolvedValueOnce(lowQuotaOkRes);

      const res = await executeAIRequest({
        env: createMockEnv({
          AI_RETRY_ATTEMPTS: undefined,
          AI_RETRY_MAX_RETRIES: '1',
          AI_RETRY_BASE_DELAY_MS: '1',
          AI_RETRY_ENABLE_JITTER: 'false',
        }),
        modelIndex: 0,
        requestFn,
      });

      expect(res.model).toBe('model-b');
      expect(cancelRetryBody).toHaveBeenCalledTimes(1);
      expect(cancel429Body).toHaveBeenCalledTimes(1);
      // 200 OK 低余量响应严禁被丢弃，但需标记冷却供下一次请求生效
      expect(lowQuotaOkRes.body.cancel).not.toHaveBeenCalled();
      expect(res.rateLimit.modelRemaining).toBe(1);

      // 3xx redirect blocked
      const cancelRedirectBody = vi.fn().mockResolvedValue(undefined);
      await expect(
        executeAIRequest({
          env: createMockEnv({ AI_RETRY_MAX_RETRIES: '0', AI_RETRY_ATTEMPTS: undefined }),
          modelIndex: 0,
          requestFn: vi.fn().mockResolvedValue({
            ok: false,
            status: 302,
            headers: new Headers({ location: 'http://169.254.169.254/latest' }),
            body: { cancel: cancelRedirectBody },
          }),
        })
      ).rejects.toThrow(/redirect blocked/i);
      expect(cancelRedirectBody).toHaveBeenCalledTimes(1);

      // Non-OK upstream error does NOT leak raw errorBody in thrown Error.message
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      await expect(
        executeAIRequest({
          env: createMockEnv({ AI_RETRY_MAX_RETRIES: '0', AI_RETRY_ATTEMPTS: undefined }),
          modelIndex: 0,
          requestFn: vi.fn().mockResolvedValue({
            ok: false,
            status: 500,
            headers: new Headers(),
            text: vi.fn().mockResolvedValue('INTERNAL_SECRET_UPSTREAM_BODY_XYZ'),
          }),
        })
      ).rejects.toSatisfy(
        (err) =>
          err.message.includes('AI API error (500)') &&
          !err.message.includes('INTERNAL_SECRET_UPSTREAM_BODY_XYZ')
      );
      errSpy.mockRestore();
    });
  });
});
