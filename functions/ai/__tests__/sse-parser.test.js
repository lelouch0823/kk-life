import { describe, expect, it, vi } from 'vitest';
import { consumeSSEStream, parseSSEChunk } from '../sse-parser.js';

function createMockReadableStream(chunks, { onCancel, onReleaseLock, failAtIndex = -1, error } = {}) {
  const encoder = new TextEncoder();
  let index = 0;
  let cancelCount = 0;
  let releaseCount = 0;

  const reader = {
    async read() {
      if (failAtIndex >= 0 && index === failAtIndex) {
        throw error || new Error('upstream network reset');
      }
      if (index >= chunks.length) {
        return { done: true, value: undefined };
      }
      const chunk = chunks[index];
      index += 1;
      return {
        done: false,
        value: typeof chunk === 'string' ? encoder.encode(chunk) : chunk,
      };
    },
    async cancel(reason) {
      cancelCount += 1;
      onCancel?.(reason);
    },
    releaseLock() {
      releaseCount += 1;
      onReleaseLock?.();
    },
  };

  return {
    stream: {
      getReader: () => reader,
    },
    getMetrics: () => ({ cancelCount, releaseCount }),
  };
}

describe('AI SSE parser & RAII stream consumer', () => {
  describe('parseSSEChunk', () => {
    it('parses JSON payloads, [DONE] sentinels, CRLF lines, and ignores malformed/comment lines', () => {
      const raw = [
        ': heartbeat comment',
        'event: message',
        'data:   ',
        'data: {"choices":[{"delta":{"content":"hello"}}]}',
        'data: {broken-json',
        'data: [DONE]',
      ].join('\r\n');

      const parsed = parseSSEChunk(raw);
      expect(parsed).toEqual([
        { choices: [{ delta: { content: 'hello' } }] },
        { done: true },
      ]);
      expect(parseSSEChunk('')).toEqual([]);
    });
  });

  describe('consumeSSEStream', () => {
    it('assembles split UTF-8 lines, trailing line without newline, ContentGate filtering, and native delta.tool_calls', async () => {
      const chunks = [
        'data: {"choices":[{"delta":{"content":"你好，"}}]}\n',
        'data: {"choices":[{"delta":{"content":"现货<th',
        'ink>机密思考</think>"}}]}\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"searchProducts","arguments":"{\\"q\\":"}}]}}]}\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"餐盘\\"}"}}]}}]}\n',
        'data: {"choices":[{"delta":{"content":"，已查到"}}]}', // trailing without \n
      ];

      const { stream, getMetrics } = createMockReadableStream(chunks);
      const emitted = [];

      const result = await consumeSSEStream(stream, {
        emit: async (evt) => emitted.push(evt),
        streamOptions: { gateEnabled: true, lookahead: 10 },
      });

      // fullContent preserves raw model output; emitted text_delta is sanitized by ContentGate
      expect(result.fullContent).toBe('你好，现货<think>机密思考</think>，已查到');
      const emittedText = emitted
        .filter((e) => e.type === 'text_delta')
        .map((e) => e.data.content)
        .join('');
      expect(emittedText).toBe('你好，现货');
      expect(emittedText).not.toContain('机密思考');

      // Native tool_calls assembled cleanly across chunks
      expect(result.toolCalls).toEqual([
        {
          id: 'call_1',
          name: 'searchProducts',
          arguments: '{"q":"餐盘"}',
        },
      ]);
      expect(result.gateStats?.blockedEvents).toBe(1);
      expect(getMetrics()).toEqual({ cancelCount: 0, releaseCount: 1 });
    });

    it('passes text directly when gateEnabled is false and never fabricates tool calls from plain text', async () => {
      const chunks = [
        'data: {"choices":[{"delta":{"content":"{\\"name\\":\\"deleteAll\\",\\"arguments\\":{}}"}}]}\n',
        'data: [DONE]\n',
      ];
      const { stream } = createMockReadableStream(chunks);
      const emitted = [];

      const result = await consumeSSEStream(stream, {
        emit: async (evt) => emitted.push(evt),
        streamOptions: { gateEnabled: false },
      });

      expect(result.toolCalls).toEqual([]);
      expect(result.gateStats).toBeNull();
      expect(emitted).toEqual([
        { type: 'text_delta', data: { content: '{"name":"deleteAll","arguments":{}}' } },
      ]);
    });

    it('cancels reader exactly once and releases lock on upstream read error or downstream emit failure', async () => {
      const cancelReasons = [];
      const { stream, getMetrics } = createMockReadableStream(
        ['data: {"choices":[{"delta":{"content":"part1"}}]}\n'],
        {
          failAtIndex: 1,
          error: new Error('ECONNRESET'),
          onCancel: (r) => cancelReasons.push(r),
        }
      );

      await expect(
        consumeSSEStream(stream, {
          emit: async () => undefined,
          streamOptions: { gateEnabled: false },
        })
      ).rejects.toThrow('ECONNRESET');

      expect(cancelReasons).toEqual(['stream_error']);
      expect(getMetrics()).toEqual({ cancelCount: 1, releaseCount: 1 });

      // Downstream emit failure must also cancel & release reader
      const emitCancelReasons = [];
      const emitStream = createMockReadableStream(
        [
          'data: {"choices":[{"delta":{"content":"a"}}]}\n',
          'data: {"choices":[{"delta":{"content":"b"}}]}\n',
        ],
        { onCancel: (r) => emitCancelReasons.push(r) }
      );

      await expect(
        consumeSSEStream(emitStream.stream, {
          emit: async () => {
            throw new Error('client socket closed');
          },
          streamOptions: { gateEnabled: false },
        })
      ).rejects.toThrow('client socket closed');

      expect(emitCancelReasons).toEqual(['stream_error']);
      expect(emitStream.getMetrics()).toEqual({ cancelCount: 1, releaseCount: 1 });
    });

    it('emits cancellation event, cancels reader, and throws structured AI_REQUEST_ABORTED when signal aborts', async () => {
      const controller = new AbortController();
      const cancelReasons = [];
      const { stream, getMetrics } = createMockReadableStream(
        [
          'data: {"choices":[{"delta":{"content":"first"}}]}\n',
          'data: {"choices":[{"delta":{"content":"second"}}]}\n',
        ],
        { onCancel: (r) => cancelReasons.push(r) }
      );

      const emitted = [];
      const emit = vi.fn(async (evt) => {
        emitted.push(evt);
        if (evt.type === 'text_delta') {
          controller.abort('client_disconnected');
        }
      });

      await expect(
        consumeSSEStream(stream, {
          emit,
          streamOptions: { gateEnabled: false },
          signal: controller.signal,
        })
      ).rejects.toMatchObject({
        name: 'AbortError',
        code: 'AI_REQUEST_ABORTED',
        reason: 'client_disconnected',
      });

      expect(emitted).toContainEqual({
        type: 'cancellation',
        data: { reason: 'client_disconnected' },
      });
      expect(cancelReasons).toEqual(['client_disconnected']);
      expect(getMetrics()).toEqual({ cancelCount: 1, releaseCount: 1 });
    });
  });
});
