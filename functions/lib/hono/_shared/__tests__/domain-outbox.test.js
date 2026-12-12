import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  publish: vi.fn(async (events) => events),
  countAvailableJobs: vi.fn(async () => 1),
  runOutboxPoller: vi.fn(async () => ({ claimed: 0, published: 0, failed: 0 })),
  scheduleCacheInvalidation: vi.fn(),
}));

vi.mock('../../../../services/DomainOutboxPublisher.js', () => ({
  DomainOutboxPublisher: vi.fn(() => ({
    publish: mocks.publish,
  })),
}));

vi.mock('../../../../services/DomainOutboxDispatchService.js', () => ({
  DomainOutboxDispatchService: vi.fn(() => ({
    countAvailableJobs: mocks.countAvailableJobs,
  })),
}));

vi.mock('../../../../api/cron/outbox.js', () => ({
  runOutboxPoller: mocks.runOutboxPoller,
}));

vi.mock('../route-helpers.js', async () => {
  const actual = await vi.importActual('../route-helpers.js');
  return {
    ...actual,
    scheduleCacheInvalidation: (...args) => mocks.scheduleCacheInvalidation(...args),
  };
});

import {
  isCacheOnlyDomainEvent,
  publishDomainEventsAndPoll,
  publishSingleDomainEventAndPoll,
} from '../domain-outbox.js';

function createContext() {
  return {
    env: { DB: { prepare: vi.fn(), batch: vi.fn() } },
    req: { url: 'https://kk.example.com/api/manage/folders' },
    executionCtx: {
      waitUntil: vi.fn((promise) => promise),
    },
  };
}

describe('domain outbox helper', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.countAvailableJobs.mockResolvedValue(1);
  });

  it('schedules the poller immediately for cache-only events', async () => {
    const c = createContext();

    await publishDomainEventsAndPoll(c, [
      {
        event_type: 'folder_updated',
        aggregate_type: 'folder',
        aggregate_id: 'folder-1',
        payload: { folder_id: 'folder-1' },
      },
    ]);

    expect(mocks.publish).toHaveBeenCalledTimes(1);
    expect(mocks.countAvailableJobs).not.toHaveBeenCalled();
    expect(c.executionCtx.waitUntil).toHaveBeenCalledTimes(1);
    expect(mocks.runOutboxPoller).toHaveBeenCalledTimes(1);
  });

  it('still schedules the poller immediately for order-domain events', async () => {
    const c = createContext();

    await publishDomainEventsAndPoll(c, [
      {
        event_type: 'order_created_by_admin',
        aggregate_type: 'order',
        aggregate_id: 'order-1',
        payload: { order_id: 'order-1' },
      },
    ]);

    expect(c.executionCtx.waitUntil).toHaveBeenCalledTimes(1);
    expect(mocks.runOutboxPoller).toHaveBeenCalledTimes(1);
  });

  it('still schedules the poller immediately for webhook-only events', async () => {
    const c = createContext();

    await publishDomainEventsAndPoll(c, [
      {
        event_type: 'file_uploaded',
        aggregate_type: 'file',
        aggregate_id: 'file-1',
        payload: { file_id: 'file-1' },
      },
    ]);

    expect(c.executionCtx.waitUntil).toHaveBeenCalledTimes(1);
    expect(mocks.countAvailableJobs).not.toHaveBeenCalled();
    expect(mocks.runOutboxPoller).toHaveBeenCalledTimes(1);
  });

  it('safely degrades when executionCtx getter throws instead of failing the request', async () => {
    const c = {
      env: { DB: { prepare: vi.fn(), batch: vi.fn() } },
      req: { url: 'https://kk.example.com/api/manage/salespersons' },
      get executionCtx() {
        throw new Error('This context has no ExecutionContext');
      },
    };

    const published = await publishDomainEventsAndPoll(c, [
      {
        event_type: 'salesperson_created',
        aggregate_type: 'salesperson',
        aggregate_id: 'sp-1',
        payload: { salesperson_id: 'sp-1' },
      },
    ]);

    expect(published).toHaveLength(1);
    expect(mocks.publish).toHaveBeenCalledTimes(1);
  });

  it('classifies pure cache-only domain events strictly via DomainEventCatalog', () => {
    expect(isCacheOnlyDomainEvent('salesperson_created')).toBe(true);
    expect(isCacheOnlyDomainEvent('customer_updated')).toBe(true);
    expect(isCacheOnlyDomainEvent('folder_updated')).toBe(true);
    expect(isCacheOnlyDomainEvent('order_created_by_admin')).toBe(false);
    expect(isCacheOnlyDomainEvent('file_uploaded')).toBe(false);
    expect(isCacheOnlyDomainEvent('product_created')).toBe(false);
    expect(isCacheOnlyDomainEvent('non_existent_event')).toBe(false);
  });

  it('degrades cache-only event publish failures uniformly and triggers fallback cache invalidation', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const c = createContext();
    mocks.publish.mockRejectedValueOnce(new Error('D1 daily row write limit'));

    const published = await publishSingleDomainEventAndPoll(
      c,
      {
        event_type: 'salesperson_updated',
        aggregate_type: 'salesperson',
        aggregate_id: 'sp-1',
        payload: { salesperson_id: 'sp-1' },
      },
      'salesperson-update:sp-1',
      {
        fallbackCacheUrls: () => ['https://kk.example.com/api/manage/salespersons/ranking'],
      }
    );

    expect(published).toEqual([]);
    // 辅助参数不得透传给 DomainOutboxPublisher.publish
    expect(mocks.publish).toHaveBeenCalledWith(
      [expect.objectContaining({ event_type: 'salesperson_updated' })],
      undefined
    );
    expect(mocks.scheduleCacheInvalidation).toHaveBeenCalledWith(c, [
      'https://kk.example.com/api/manage/salespersons/ranking',
    ]);
    expect(mocks.runOutboxPoller).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('rethrows publish failures for events with durable non-cache consumers or mixed batches', async () => {
    const c = createContext();
    mocks.publish.mockRejectedValueOnce(new Error('D1 write failed'));

    await expect(
      publishDomainEventsAndPoll(c, [
        {
          event_type: 'salesperson_updated',
          aggregate_type: 'salesperson',
          aggregate_id: 'sp-1',
          payload: { salesperson_id: 'sp-1' },
        },
        {
          event_type: 'file_uploaded',
          aggregate_type: 'file',
          aggregate_id: 'file-1',
          payload: { file_id: 'file-1' },
        },
      ])
    ).rejects.toThrow('D1 write failed');

    expect(mocks.scheduleCacheInvalidation).not.toHaveBeenCalled();
  });
});
