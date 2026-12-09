import { describe, expect, it } from 'vitest';
import { maskSensitiveData } from '../data-masker.js';
import { serializeLogSafe } from '../log-safe-serializer.js';

describe('ai data masking and log serialization', () => {
  it('redacts sensitive fields from tool outputs', () => {
    const result = maskSensitiveData({
      customer: 'Alice',
      token: 'secret-token',
      nested: { apiKey: 'sk-123', keep: 'ok' },
    });

    expect(result.token).toBe('[REDACTED]');
    expect(result.nested.apiKey).toBe('[REDACTED]');
    expect(result.nested.keep).toBe('ok');
  });

  it('truncates oversized payloads for logs', () => {
    const result = serializeLogSafe({
      payload: { content: 'x'.repeat(200) },
      maxLength: 40,
    });

    expect(result.truncated).toBe(true);
    expect(String(result.serialized).length).toBeLessThanOrEqual(80);
  });

  it('handles circular references and masks inline secrets in strings', () => {
    const obj = {
      note: 'Authorization: Bearer secret_token_12345678 and sk-abc1234567890 and api_key=mysecret999',
    };
    obj.self = obj;

    const masked = maskSensitiveData(obj);
    expect(masked.self).toBe('[Circular]');
    expect(masked.note).not.toContain('secret_token_12345678');
    expect(masked.note).not.toContain('sk-abc1234567890');
    expect(masked.note).not.toContain('mysecret999');
    expect(masked.note).toContain('[REDACTED]');
  });

  it('safely serializes undefined, circular objects, and BigInt values', () => {
    expect(serializeLogSafe({ payload: undefined })).toEqual({
      serialized: 'undefined',
      truncated: false,
    });

    const circular = { count: 42n, token: 'secret-val' };
    circular.loop = circular;
    const out = serializeLogSafe({ payload: circular });
    expect(out.serialized).toContain('"count":"42"');
    expect(out.serialized).toContain('"[Circular]"');
    expect(out.serialized).toContain('"[REDACTED]"');
    expect(out.serialized).not.toContain('secret-val');
  });
});
