import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  runOutboxPoller: vi.fn(async () => ({ claimed: 0, published: 0, failed: 0 })),
}));

vi.mock('../../../../../api/cron/outbox.js', () => ({
  runOutboxPoller: mocks.runOutboxPoller,
}));

import { scheduleOutboxProcessing } from '../outbox-helpers.js';

describe('outbox-helpers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.runOutboxPoller.mockResolvedValue({ claimed: 0, published: 0, failed: 0 });
  });

  it('registers poller promise via executionCtx.waitUntil and catches poller rejections', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.runOutboxPoller.mockRejectedValueOnce(new Error('poller boom'));
    let capturedPromise = null;
    const c = {
      env: { DB: {} },
      req: { url: 'https://kk.example.com/api/manage/orders' },
      executionCtx: {
        waitUntil: vi.fn((promise) => {
          capturedPromise = promise;
        }),
      },
    };

    scheduleOutboxProcessing(c, 'order-update:1');

    expect(c.executionCtx.waitUntil).toHaveBeenCalledTimes(1);
    await expect(capturedPromise).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalledWith('[Outbox] Background poller failed:', 'poller boom');
    errorSpy.mockRestore();
  });

  it('safely ignores throwing executionCtx getters in non-Workers contexts', async () => {
    const c = {
      env: { DB: {} },
      req: { url: 'https://kk.example.com/api/manage/orders' },
      get executionCtx() {
        throw new Error('This context has no ExecutionContext');
      },
    };

    expect(() => scheduleOutboxProcessing(c, 'order-update:2')).not.toThrow();
    expect(mocks.runOutboxPoller).toHaveBeenCalledWith(
      expect.objectContaining({
        workerId: 'order-update:2',
      })
    );
  });
});
