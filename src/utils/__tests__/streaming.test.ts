import { describe, it, expect } from 'vitest';
import { SSEParser } from '../streaming';

describe('SSEParser', () => {
  it('should parse simple SSE events', () => {
    const parser = new SSEParser();
    const chunk = 'data: {"text": "hello"}\n\n';
    const events = parser.feed(chunk);

    expect(events.length).toBe(1);
    expect(events[0].data).toEqual({ text: 'hello' });
    expect(events[0].type).toBe('message');
  });

  it('should parse basic string message event with explicit event header', () => {
    const parser = new SSEParser();
    const events = parser.feed('event: message\ndata: "hello"\n\n');

    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('message');
    expect(events[0].data).toBe('hello');
  });

  it('should parse JSON object payloads with explicit event types', () => {
    const parser = new SSEParser();
    const events = parser.feed('event: update\ndata: {"status":"ok"}\n\n');

    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('update');
    expect(events[0].data).toEqual({ status: 'ok' });
  });

  it('should handle fragmented chunks across feeds (split JSON)', () => {
    const parser = new SSEParser();
    expect(parser.feed('event: split\ndata: {"pa')).toEqual([]);
    const events = parser.feed('rt":1}\n\n');

    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('split');
    expect(events[0].data).toEqual({ part: 1 });
  });

  it('should handle multiple events in one chunk (sticky packets)', () => {
    const parser = new SSEParser();
    const chunk = 'event: a\ndata: 1\n\nevent: b\ndata: 2\n\n';
    const events = parser.feed(chunk);

    expect(events.length).toBe(2);
    expect(events[0].type).toBe('a');
    expect(events[0].data).toBe(1);
    expect(events[1].type).toBe('b');
    expect(events[1].data).toBe(2);
  });

  it('should parse non-JSON data as raw string wrapper', () => {
    const parser = new SSEParser();
    const events = parser.feed('data: raw text here\n\n');
    expect(events[0].data).toEqual({ raw: 'raw text here' });
  });

  it('should ignore empty events and SSE keep-alive comments', () => {
    const parser = new SSEParser();
    expect(parser.feed('\n\n')).toHaveLength(0);
    expect(parser.feed(': keep-alive\n\n')).toHaveLength(0);
  });

  it('should handle id and retry fields', () => {
    const parser = new SSEParser();
    const chunk = 'id: 123\nretry: 5000\ndata: hi\n\n';
    const events = parser.feed(chunk);
    expect(events[0].data).toEqual({ raw: 'hi' });
  });

  it('should reset buffer', () => {
    const parser = new SSEParser();
    parser.feed('data: fragment');
    expect(parser.buffer).toBe('data: fragment');
    parser.reset();
    expect(parser.buffer).toBe('');
  });

  it('should parse CRLF (\\r\\n\\r\\n) SSE events including cross-chunk boundaries', () => {
    const parser = new SSEParser();
    const events1 = parser.feed('event: text_delta\r\ndata: {"content":"hi"}\r\n\r\n');
    expect(events1).toEqual([{ type: 'text_delta', data: { content: 'hi' } }]);

    expect(parser.feed('event: done\r\ndata: {"ok":true}\r\n')).toEqual([]);
    const events2 = parser.feed('\r\n');
    expect(events2).toEqual([{ type: 'done', data: { ok: true } }]);
  });

  it('flushes buffered trailing event at EOF when no terminating blank line arrived', () => {
    const parser = new SSEParser();
    expect(parser.feed('event: text_delta\ndata: {"content":"tail"}')).toEqual([]);

    const flushed = parser.flush();
    expect(flushed).toEqual([{ type: 'text_delta', data: { content: 'tail' } }]);
    expect(parser.flush()).toEqual([]);
  });
});
