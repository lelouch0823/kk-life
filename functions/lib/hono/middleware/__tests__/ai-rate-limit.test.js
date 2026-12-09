import { describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import {
  createAIRateLimitMiddleware,
  estimateTokensFromBody,
} from '../ai-rate-limit.js';

describe('ai-rate-limit middleware', () => {
  it('returns 429 with AI quota headers when budget is denied', async () => {
    const app = new Hono();
    app.use(
      '*',
      createAIRateLimitMiddleware({
        createManager: () => ({
          checkAndConsume: vi.fn().mockResolvedValue({
            allowed: false,
            reason: 'rpm_exceeded',
            remaining: { requests: 0, tokens: 50 },
          }),
        }),
        resolveConfig: async () => ({
          enabled: true,
          requestsPerMinute: 3,
          tokensPerDay: 100,
          imageRequestsPerMinute: 1,
        }),
      })
    );
    app.post('/ai', (c) => c.json({ ok: true }));

    const res = await app.request(
      'http://localhost/ai',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'hello' }] }),
      },
      {
        AI_KV: { get: vi.fn(), put: vi.fn() },
        executionCtx: { waitUntil: vi.fn() },
      }
    );

    expect(res.status).toBe(429);
    expect(res.headers.get('X-AI-RateLimit-Requests-Limit')).toBe('3');
    expect(res.headers.get('X-AI-RateLimit-Requests-Remaining')).toBe('0');
    expect(res.headers.get('X-AI-RateLimit-Tokens-Limit')).toBe('100');
    expect(res.headers.get('X-AI-RateLimit-Tokens-Remaining')).toBe('50');
  });

  it('ignores x-test-ai-quota-deny header in production environment', async () => {
    const app = new Hono();
    app.use(
      '*',
      createAIRateLimitMiddleware({
        createManager: () => ({
          checkAndConsume: vi.fn().mockResolvedValue({
            allowed: true,
            reason: 'ok',
            remaining: { requests: 59, tokens: 99000 },
          }),
        }),
        resolveConfig: async () => ({
          enabled: true,
          requestsPerMinute: 60,
          tokensPerDay: 100000,
          imageRequestsPerMinute: 20,
        }),
      })
    );
    app.post('/ai', (c) => c.json({ ok: true }));

    const res = await app.request(
      'http://localhost/ai',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-test-ai-quota-deny': 'test_reason',
        },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'hello' }] }),
      },
      {
        ENVIRONMENT: 'production',
        AI_KV: { get: vi.fn(), put: vi.fn() },
        executionCtx: { waitUntil: vi.fn() },
      }
    );

    // production 环境下忽略测试 header，请求正常通过
    expect(res.status).toBe(200);
  });

  it('ignores x-test-ai-quota-deny when ENVIRONMENT is preview or unset', async () => {
    const app = new Hono();
    app.use(
      '*',
      createAIRateLimitMiddleware({
        createManager: () => ({
          checkAndConsume: vi.fn().mockResolvedValue({
            allowed: true,
            reason: 'ok',
            remaining: { requests: 59, tokens: 99000 },
          }),
        }),
        resolveConfig: async () => ({
          enabled: true,
          requestsPerMinute: 60,
          tokensPerDay: 100000,
          imageRequestsPerMinute: 20,
        }),
      })
    );
    app.post('/ai', (c) => c.json({ ok: true }));

    for (const env of [{}, { ENVIRONMENT: 'preview' }]) {
      const res = await app.request(
        'http://localhost/ai',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-test-ai-quota-deny': 'rpm_exceeded',
          },
          body: JSON.stringify({ messages: [{ role: 'user', content: 'hello' }] }),
        },
        {
          ...env,
          AI_KV: { get: vi.fn(), put: vi.fn() },
        }
      );
      expect(res.status).toBe(200);
    }
  });

  it('rejects oversized request bodies with 413 before parsing JSON', async () => {
    const app = new Hono();
    app.use(
      '*',
      createAIRateLimitMiddleware({
        maxBodyBytes: 1024,
        resolveConfig: async () => ({
          enabled: true,
          requestsPerMinute: 60,
          tokensPerDay: 100000,
          imageRequestsPerMinute: 20,
        }),
      })
    );
    app.post('/ai', (c) => c.json({ ok: true }));

    const res = await app.request(
      'http://localhost/ai',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': '5000000',
        },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'a'.repeat(2048) }] }),
      },
      { AI_KV: { get: vi.fn(), put: vi.fn() } }
    );

    expect(res.status).toBe(413);
    const payload = await res.json();
    expect(payload.code).toBe('payload_too_large');
  });

  it('estimates CJK, context, and /report baseline tokens accurately', () => {
    const asciiTokens = estimateTokensFromBody({ messages: [{ role: 'user', content: 'hello world' }] });
    const cjkTokens = estimateTokensFromBody({ messages: [{ role: 'user', content: '你好世界今天订单统计' }] });
    const withContext = estimateTokensFromBody({
      messages: [{ role: 'user', content: 'hi' }],
      context: { path: '/admin/orders', pageTitle: '订单管理列表' },
    });
    const reportTokens = estimateTokensFromBody({}, '/api/manage/ai/report');

    expect(cjkTokens).toBeGreaterThan(asciiTokens);
    expect(withContext).toBeGreaterThan(estimateTokensFromBody({ messages: [{ role: 'user', content: 'hi' }] }));
    expect(reportTokens).toBeGreaterThanOrEqual(1500);
  });
});
