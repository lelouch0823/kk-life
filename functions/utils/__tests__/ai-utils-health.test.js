import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  callAI,
  callAIAuto,
  getModelHealthSnapshot,
  resetModelHealthStatsForTests,
} from '../ai-utils.js';
import { isModelAvailable, markModelRateLimited } from '../../ai/model-policy.js';

const createJsonResponse = ({ ok = true, status = 200, payload = {}, headers = {} } = {}) => ({
  ok,
  status,
  headers: new Headers(headers),
  json: vi.fn().mockResolvedValue(payload),
  text: vi.fn().mockResolvedValue(JSON.stringify(payload)),
});

describe('ai-utils dynamic fallback and health stats', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    resetModelHealthStatsForTests();
  });

  it('keeps manual primary model when dynamic fallback is enabled', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      createJsonResponse({
        payload: {
          choices: [{ message: { role: 'assistant', content: 'ok' } }],
        },
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    await callAI([{ role: 'user', content: 'ping' }], [], {
      AI_API_URL: 'https://api.example.com/v1',
      AI_API_KEY: 'sk-test',
      AI_MODELS: 'primary-model, fallback-model',
      AI_DYNAMIC_FALLBACK_ENABLED: 'true',
      AI_MODEL_HEALTH_WINDOW: '20',
    });

    const req = fetchMock.mock.calls[0];
    const body = JSON.parse(req[1].body);
    expect(body.model).toBe('primary-model');
  });

  it('fails over on 5xx and reorders fallback candidates by health when dynamic fallback is enabled', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        createJsonResponse({ ok: false, status: 500, payload: { error: 'fail-a' } })
      )
      .mockResolvedValueOnce(
        createJsonResponse({
          payload: { choices: [{ message: { role: 'assistant', content: 'ok-failover' } }] },
        })
      )
      .mockResolvedValueOnce(
        createJsonResponse({
          payload: { choices: [{ message: { role: 'assistant', content: 'ok-second' } }] },
        })
      );
    vi.stubGlobal('fetch', fetchMock);

    const env = {
      AI_API_URL: 'https://api.example.com/v1',
      AI_API_KEY: 'sk-test',
      AI_MODELS: 'primary-model, slow-a, stable-b',
      AI_DYNAMIC_FALLBACK_ENABLED: 'true',
      AI_MODEL_HEALTH_WINDOW: '20',
      AI_RETRY_MAX_RETRIES: '0',
    };

    // 首次请求从 index=1 (slow-a) 起遇到 500 自动切换至 stable-b 成功
    const firstRes = await callAI([{ role: 'user', content: 'first' }], [], env, 1);
    expect(firstRes._meta.model).toBe('stable-b');
    expect(firstRes._meta.switched).toBe(true);

    // 后续请求按健康度优先排序，直接首选 stable-b
    await callAI([{ role: 'user', content: 'second' }], [], env, 1);
    const thirdRequestBody = JSON.parse(fetchMock.mock.calls[2][1].body);
    expect(thirdRequestBody.model).toBe('stable-b');

    const snapshot = getModelHealthSnapshot({ models: ['slow-a', 'stable-b'], windowSize: 20 });
    const slow = snapshot.models.find((m) => m.model === 'slow-a');
    const stable = snapshot.models.find((m) => m.model === 'stable-b');
    expect(slow.failureRate).toBeGreaterThan(stable.failureRate);
  });

  it('retries transient provider failures before succeeding', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        createJsonResponse({ ok: false, status: 503, payload: { error: 'overloaded' } })
      )
      .mockResolvedValueOnce(
        createJsonResponse({
          payload: {
            choices: [{ message: { role: 'assistant', content: 'ok-after-retry' } }],
          },
        })
      );
    vi.stubGlobal('fetch', fetchMock);

    const result = await callAI([{ role: 'user', content: 'retry please' }], [], {
      AI_API_URL: 'https://api.example.com/v1',
      AI_API_KEY: 'sk-test',
      AI_MODELS: 'primary-model',
      AI_RETRY_ATTEMPTS: '1',
      AI_RETRY_BASE_DELAY_MS: '1',
      AI_RETRY_JITTER_MS: '0',
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.choices[0].message.content).toBe('ok-after-retry');
  });
});

describe('ai-utils abort signal propagation', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    resetModelHealthStatsForTests();
  });

  it('propagates AI_REQUEST_SIGNAL and enforces manual redirect + timeout in callAI', async () => {
    const controller = new AbortController();
    let capturedOptions = null;

    const fetchMock = vi.fn().mockImplementation(async (_url, options) => {
      capturedOptions = options;
      return createJsonResponse({
        payload: { choices: [{ message: { role: 'assistant', content: 'ok' } }] },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    await callAI([{ role: 'user', content: 'ping' }], [], {
      AI_API_URL: 'https://api.example.com/v1',
      AI_API_KEY: 'sk-test',
      AI_MODELS: 'primary-model',
      AI_REQUEST_SIGNAL: controller.signal,
    });

    expect(capturedOptions?.redirect).toBe('manual');
    expect(capturedOptions?.signal).toBeInstanceOf(AbortSignal);
    expect(capturedOptions?.signal?.aborted).toBe(false);
    controller.abort('client_disconnect');
    expect(capturedOptions?.signal?.aborted).toBe(true);
  });

  it('throws immediately when signal is already aborted in callAI', async () => {
    const controller = new AbortController();
    controller.abort('client_disconnect');

    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      callAI([{ role: 'user', content: 'ping' }], [], {
        AI_API_URL: 'https://api.example.com/v1',
        AI_API_KEY: 'sk-test',
        AI_MODELS: 'primary-model',
        AI_REQUEST_SIGNAL: controller.signal,
      })
    ).rejects.toThrow(/aborted/);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not enter fallback mode in callAIAuto after abort', async () => {
    const controller = new AbortController();
    controller.abort('client_disconnect');

    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      callAIAuto({
        messages: [{ role: 'user', content: 'ping' }],
        env: {
          AI_API_URL: 'https://api.example.com/v1',
          AI_API_KEY: 'sk-test',
          AI_MODELS: 'primary-model',
          AI_REQUEST_SIGNAL: controller.signal,
        },
      })
    ).rejects.toThrow(/aborted/);

    // Should not attempt any fetch since signal is aborted
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('preserves AbortError semantics when callAIAuto is aborted mid-stream', async () => {
    const controller = new AbortController();
    const encoder = new TextEncoder();

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers(),
        body: new ReadableStream({
          async pull(streamController) {
            streamController.enqueue(
              encoder.encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n')
            );
            controller.abort('client_disconnect');
            streamController.close();
          },
        }),
      })
    );

    await expect(
      callAIAuto({
        messages: [{ role: 'user', content: 'ping' }],
        env: {
          AI_API_URL: 'https://api.example.com/v1',
          AI_API_KEY: 'sk-test',
          AI_MODELS: 'primary-model',
          AI_REQUEST_SIGNAL: controller.signal,
        },
      })
    ).rejects.toMatchObject({
      name: 'AbortError',
      code: 'AI_REQUEST_ABORTED',
      reason: 'client_disconnect',
    });
  });

  it('flushes trailing SSE buffer tool_calls without trailing newline in callAIAuto', async () => {
    const encoder = new TextEncoder();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers(),
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc_end","function":{"name":"getOrderStats","arguments":"{}"}}]}}]}'
              )
            );
            controller.close();
          },
        }),
      })
    );

    const res = await callAIAuto({
      messages: [{ role: 'user', content: 'stats' }],
      env: {
        AI_API_URL: 'https://api.example.com/v1',
        AI_API_KEY: 'sk-test',
        AI_MODELS: 'primary-model',
      },
    });

    expect(res.toolCalls).toEqual([{ id: 'tc_end', name: 'getOrderStats', arguments: '{}' }]);
  });

  it('blocks private AI_API_URL in callAI before invoking fetch (SSRF guard)', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      callAI([{ role: 'user', content: 'ping' }], [], {
        AI_API_URL: 'http://192.168.1.10:8080/v1',
        AI_API_KEY: 'sk-test',
        AI_MODELS: 'primary-model',
      })
    ).rejects.toThrow(/内网/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('bounds MODEL_COOLDOWNS map size and evicts oldest entries under churn', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (let i = 0; i < 120; i += 1) {
      markModelRateLimited(`model-churn-${i}`);
    }
    // 最早的模型已被硬上限（100）淘汰恢复可用，最新模型仍在冷却中
    expect(isModelAvailable('model-churn-0')).toBe(true);
    expect(isModelAvailable('model-churn-119')).toBe(false);
    warnSpy.mockRestore();
  });
});
