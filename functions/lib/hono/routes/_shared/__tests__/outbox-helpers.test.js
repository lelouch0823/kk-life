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

  it('registers poller promise via executionCtx.waitUntil and catches poller rejections via safeWaitUntil', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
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
    expect(warnSpy).toHaveBeenCalledWith(
      '[waitUntil:outbox-route:order-update:1] background task failed:',
      'poller boom'
    );
    warnSpy.mockRestore();
  });

  it('safely ignores throwing executionCtx getters in non-Workers contexts', async () => {
    const c = {
      env: { DB: {} },
      req: { url: 'https://kk.example.com/api/manage/orders' },
      get executionCtx() {
        throw new Error('This context has no ExecutionContext');
      },
    };

    const pending = scheduleOutboxProcessing(c, 'order-update:2');
    await expect(pending).resolves.toBeUndefined();
    expect(mocks.runOutboxPoller).toHaveBeenCalledWith(
      expect.objectContaining({
        workerId: 'order-update:2',
        mode: 'request',
      })
    );
  });
});
