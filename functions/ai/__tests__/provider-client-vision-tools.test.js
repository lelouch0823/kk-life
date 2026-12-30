/**
 * M4 运行时动态裁剪回归：多模态对话在主模型 429/熔断切换至非 vision+tools 白名单备模时，
 * callAI / callAIStream 向备模出站请求自动剥离 tools 与 tool_choice（纯文本对话不受影响）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callAI, callAIStream } from '../provider-client.js';
import { resetModelHealthStatsForTests } from '../model-policy.js';

const ENV = {
  AI_API_KEY: 'test-key',
  AI_API_URL: 'https://api.test.com/v1',
  AI_MODELS: 'gpt-4o,deepseek-v3',
  AI_RETRY_ATTEMPTS: '0',
  AI_RETRY_MAX_RETRIES: '0',
  AI_RETRY_BASE_DELAY_MS: '0',
};

const TOOLS = [
  {
    type: 'function',
    function: { name: 'searchProducts', description: '搜商品', parameters: { type: 'object' } },
  },
];

const IMAGE_MESSAGES = [
  {
    role: 'user',
    content: [
      { type: 'text', text: '找同款' },
      { type: 'image_url', image_url: { url: 'https://cdn.example.com/p.png' } },
    ],
  },
];

function okJsonResponse() {
  return new Response(
    JSON.stringify({
      id: 'chatcmpl-1',
      choices: [
        { index: 0, message: { role: 'assistant', content: '好的' }, finish_reason: 'stop' },
      ],
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

function okSSEResponse() {
  const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: '好的' } }] })}\n\ndata: [DONE]\n\n`;
  return new Response(sse, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

function parseFetchBody(callArgs) {
  return JSON.parse(callArgs[1].body);
}

describe('M4: provider-client 多模态备模动态工具裁剪', () => {
  beforeEach(() => {
    resetModelHealthStatsForTests();
  });

  afterEach(() => {
    resetModelHealthStatsForTests();
    vi.unstubAllGlobals();
  });

  it('callAI 主模型 429 切到非白名单备模时剥离 tools/tool_choice', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('rate limit', { status: 429 }))
      .mockResolvedValueOnce(okJsonResponse());
    vi.stubGlobal('fetch', fetchMock);

    const result = await callAI(IMAGE_MESSAGES, TOOLS, ENV);
    expect(result.choices[0].message.content).toBe('好的');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const firstBody = parseFetchBody(fetchMock.mock.calls[0]);
    const secondBody = parseFetchBody(fetchMock.mock.calls[1]);
    expect(firstBody.model).toBe('gpt-4o');
    expect(firstBody.tools).toHaveLength(1);
    expect(firstBody.tool_choice).toBe('auto');

    expect(secondBody.model).toBe('deepseek-v3');
    expect(secondBody.tools).toBeUndefined();
    expect(secondBody.tool_choice).toBeUndefined();
  });

  it('callAIStream 主模型 429 切到非白名单备模时同样剥离 tools/tool_choice', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('rate limit', { status: 429 }))
      .mockResolvedValueOnce(okSSEResponse());
    vi.stubGlobal('fetch', fetchMock);

    const result = await callAIStream(IMAGE_MESSAGES, TOOLS, ENV);
    expect(result.model).toBe('deepseek-v3');
    if (result.body) await result.body.cancel().catch(() => {});

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const secondBody = parseFetchBody(fetchMock.mock.calls[1]);
    expect(secondBody.model).toBe('deepseek-v3');
    expect(secondBody.tools).toBeUndefined();
    expect(secondBody.tool_choice).toBeUndefined();
  });

  it('纯文本对话即使切换到非视觉备模也保留 tools（裁剪仅针对含图多模态轮次）', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('rate limit', { status: 429 }))
      .mockResolvedValueOnce(okJsonResponse());
    vi.stubGlobal('fetch', fetchMock);

    await callAI([{ role: 'user', content: '查一下商品' }], TOOLS, ENV);
    const secondBody = parseFetchBody(fetchMock.mock.calls[1]);
    expect(secondBody.model).toBe('deepseek-v3');
    expect(secondBody.tools).toHaveLength(1);
    expect(secondBody.tool_choice).toBe('auto');
  });

  it('主模型直接命中白名单多模态模型时正常携带 tools', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(okJsonResponse());
    vi.stubGlobal('fetch', fetchMock);

    await callAI(IMAGE_MESSAGES, TOOLS, ENV);
    const body = parseFetchBody(fetchMock.mock.calls[0]);
    expect(body.model).toBe('gpt-4o');
    expect(body.tools).toHaveLength(1);
  });
});
