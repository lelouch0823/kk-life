import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  serviceCreateManagedOrder: vi.fn(),
  serviceArchiveFiles: vi.fn(),
  ensureOrderFolder: vi.fn(),
  moveFilesToFolder: vi.fn(),
  scheduleCacheInvalidation: vi.fn(),
  runOutboxPoller: vi.fn(async () => ({ claimed: 0 })),
}));

vi.mock('../../../../../../services/OrderCreationService.js', async () => {
  const actual = await vi.importActual('../../../../../../services/OrderCreationService.js');
  return {
    OrderCreationService: vi.fn(function OrderCreationServiceMock(db) {
      return {
        db,
        createManagedOrder: mocks.serviceCreateManagedOrder,
        archiveFiles: mocks.serviceArchiveFiles.mockImplementation((env, fileIds, orderNo) =>
          actual.OrderCreationService.prototype.archiveFiles.call({ db }, env, fileIds, orderNo)
        ),
      };
    }),
  };
});

vi.mock('../../../../../../api/utils/folder-utils.js', () => ({
  ensureOrderFolder: mocks.ensureOrderFolder,
  moveFilesToFolder: mocks.moveFilesToFolder,
}));

vi.mock('../../../../_shared/route-helpers.js', () => ({
  buildListCacheUrls: vi.fn(() => ['http://localhost/api/manage/orders']),
  scheduleCacheInvalidation: mocks.scheduleCacheInvalidation,
}));

vi.mock('../../_shared/cache-urls.js', () => ({
  getManageOrderCacheUrls: vi.fn(() => ['http://localhost/api/manage/orders']),
}));

vi.mock('../../../../../../services/DomainOutboxPublisher.js', () => ({
  DomainOutboxPublisher: vi.fn(() => ({
    publish: vi.fn(async () => []),
  })),
}));

vi.mock('../../../../../../api/cron/outbox.js', () => ({
  runOutboxPoller: mocks.runOutboxPoller,
}));

import {
  createManagedOrder,
  completeManagedOrderCreateSideEffects,
  publishOrderCreatedByAdmin,
} from '../create-order.js';

function createFilesQueryDb(fileRows = []) {
  return {
    prepare: vi.fn(() => ({
      bind: vi.fn(() => ({
        all: vi.fn(async () => ({ results: fileRows })),
      })),
    })),
  };
}

describe('createManagedOrder route side effects', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.serviceCreateManagedOrder.mockResolvedValue({
      id: 'order-1',
      orderNo: 'SO-1',
      salespersonId: 'sales-1',
      fileIds: ['file-1'],
    });
    mocks.ensureOrderFolder.mockResolvedValue('folder-order-1');
    mocks.moveFilesToFolder.mockResolvedValue(undefined);
    mocks.runOutboxPoller.mockResolvedValue({ claimed: 0 });
  });

  it('preserves fileIds in the internal result and delegates archiving to OrderCreationService.archiveFiles', async () => {
    const c = {
      env: { DB: createFilesQueryDb([{ id: 'file-1', folder_id: 'root' }]) },
      req: { url: 'http://localhost/api/manage/orders' },
      executionCtx: { waitUntil: vi.fn() },
      get: vi.fn(() => ({ id: 'admin-1', name: 'Admin' })),
    };

    const result = await createManagedOrder(
      c,
      { productName: 'Sample', salespersonId: 'sales-1' },
      { id: 'admin-1', name: 'Admin' },
      { skipOrderCreatedEvent: true }
    );

    expect(result).toEqual({
      id: 'order-1',
      orderNo: 'SO-1',
      salespersonId: 'sales-1',
      fileIds: ['file-1'],
    });
    expect(mocks.scheduleCacheInvalidation).toHaveBeenCalledWith(
      c,
      expect.arrayContaining(['http://localhost/api/manage/orders'])
    );
    expect(mocks.serviceArchiveFiles).toHaveBeenCalledWith(c.env, ['file-1'], 'SO-1');
    expect(mocks.moveFilesToFolder).toHaveBeenCalledWith(c.env, ['file-1'], 'folder-order-1');
  });

  it('only moves staging files (root/NULL) and keeps reused files with existing folder ownership in place', async () => {
    const c = {
      env: {
        DB: createFilesQueryDb([
          { id: 'file-staging-root', folder_id: 'root' },
          { id: 'file-staging-null', folder_id: null },
          { id: 'file-reused-product', folder_id: 'folder-products' },
        ]),
      },
      req: { url: 'http://localhost/api/manage/orders' },
      executionCtx: { waitUntil: vi.fn() },
    };

    await completeManagedOrderCreateSideEffects(c, {
      orderNo: 'SO-2',
      fileIds: ['file-staging-root', 'file-staging-null', 'file-reused-product'],
    });

    expect(mocks.ensureOrderFolder).toHaveBeenCalledWith(c.env, 'SO-2');
    expect(mocks.moveFilesToFolder).toHaveBeenCalledTimes(1);
    expect(mocks.moveFilesToFolder).toHaveBeenCalledWith(
      c.env,
      ['file-staging-root', 'file-staging-null'],
      'folder-order-1'
    );
  });

  it('safely guards waitUntil when executionCtx is unavailable and catches background outbox poller rejections', async () => {
    mocks.runOutboxPoller.mockRejectedValueOnce(new Error('poller boom'));
    const c = {
      env: { DB: {} },
      req: { url: 'http://localhost/api/manage/orders' },
      get executionCtx() {
        throw new Error('This context has no ExecutionContext');
      },
    };

    await expect(
      publishOrderCreatedByAdmin(c, {
        orderId: 'order-1',
        orderNo: 'SO-1',
        salespersonId: 'sales-1',
        actorName: 'Admin',
      })
    ).resolves.toBeUndefined();

    // Wait a microtask tick to ensure the rejected background poller promise is handled cleanly
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mocks.runOutboxPoller).toHaveBeenCalledTimes(1);
  });
});
