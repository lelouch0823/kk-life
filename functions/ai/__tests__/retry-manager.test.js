import { describe, expect, it } from 'vitest';
import { classifyAIError } from '../retry-manager.js';

describe('retry-manager', () => {
  it('classifies 429, 5xx, and network errors as retryable', () => {
    expect(classifyAIError(new Error('AI API error (429)'))).toEqual(
      expect.objectContaining({ retryable: true, status: 429, code: 'retryable' })
    );
    expect(classifyAIError(new Error('AI API error (503) [model:m]'))).toEqual(
      expect.objectContaining({ retryable: true, status: 503, code: 'retryable' })
    );
    expect(classifyAIError(new TypeError('fetch failed'))).toEqual(
      expect.objectContaining({ retryable: true, isNetworkError: true, code: 'retryable' })
    );
  });

  it('classifies validation-style 400 and 401 errors as non-retryable', () => {
    expect(classifyAIError(new Error('AI API error (400) [model:m]'))).toEqual(
      expect.objectContaining({ retryable: false, status: 400, code: 'non_retryable' })
    );
    expect(classifyAIError(Object.assign(new Error('Unauthorized'), { status: 401 }))).toEqual(
      expect.objectContaining({ retryable: false, status: 401, code: 'non_retryable' })
    );
  });
});
