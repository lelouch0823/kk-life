import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useDomainCommand, isDefiniteClientRejection } from '@/composables/useDomainCommand';
import { AppError } from '@/utils/app-error';
import {
  useAppRefreshBus,
  resetAppRefreshBusForTests,
} from '@/composables/useAppRefreshBus';

describe('useDomainCommand', () => {
  beforeEach(() => {
    resetAppRefreshBusForTests();
  });

  it('prevents concurrent re-entry while pending and resets pending in finally', async () => {
    let resolveRun: ((v: string) => void) | null = null;
    const run = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveRun = resolve;
        })
    );

    const cmd = useDomainCommand<{ id: string }, string>({
      name: 'order.ship',
      run,
    });

    const first = cmd.execute({ id: 'o1' });
    expect(cmd.pending.value).toBe(true);

    const second = await cmd.execute({ id: 'o1' });
    expect(second.skipped).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);

    resolveRun?.('done');
    const firstResult = await first;
    expect(firstResult).toEqual({ ok: true, data: 'done' });
    expect(cmd.pending.value).toBe(false);
  });

  it('reuses Idempotency-Key on timeout/5xx unknown failure, rotates on definite 4xx rejection, and resets on success', async () => {
    let seq = 0;
    const keys: string[] = [];
    const run = vi
      .fn()
      .mockImplementationOnce(async ({ idempotencyKey }) => {
        keys.push(idempotencyKey);
        throw new AppError('Timeout', 0, { code: 'TIMEOUT' });
      })
      .mockImplementationOnce(async ({ idempotencyKey }) => {
        keys.push(idempotencyKey);
        throw new AppError('Bad Gateway', 502);
      })
      .mockImplementationOnce(async ({ idempotencyKey }) => {
        keys.push(idempotencyKey);
        throw new AppError('MOQ validation failed', 400);
      })
      .mockImplementationOnce(async ({ idempotencyKey }) => {
        keys.push(idempotencyKey);
        return { id: 'po-1' };
      })
      .mockImplementationOnce(async ({ idempotencyKey }) => {
        keys.push(idempotencyKey);
        return { id: 'po-2' };
      });

    const addToast = vi.fn();
    const cmd = useDomainCommand<{ qty: number }, { id: string }>({
      name: 'po.create',
      createKey: () => `k-${++seq}`,
      run,
      addToast,
      refreshDomains: 'purchaseOrders',
      successMessage: 'Created',
    });

    const r1 = await cmd.execute({ qty: 5 });
    expect(r1.ok).toBe(false);
    const r2 = await cmd.execute({ qty: 5 });
    expect(r2.ok).toBe(false);
    // TIMEOUT -> 502 both keep k-1
    expect(keys[0]).toBe('k-1');
    expect(keys[1]).toBe('k-1');

    // Definite 400 rejection uses k-1 then resets tracker so next retry rotates to k-2
    const r3 = await cmd.execute({ qty: 5 });
    expect(r3.ok).toBe(false);
    expect(keys[2]).toBe('k-1');
    expect(addToast).toHaveBeenCalledWith({ message: 'MOQ validation failed', type: 'error' });

    const r4 = await cmd.execute({ qty: 5 });
    expect(r4.ok).toBe(true);
    expect(keys[3]).toBe('k-2');

    // Success resets tracker so next call gets fresh k-3
    const r5 = await cmd.execute({ qty: 5 });
    expect(r5.ok).toBe(true);
    expect(keys[4]).toBe('k-3');
  });

  it('publishes domain refresh on success and captures entity updatedAt snapshot', async () => {
    const { getTopicVersion } = useAppRefreshBus();
    const beforeOrders = getTopicVersion('orders');
    const beforeInventory = getTopicVersion('inventory');

    const observed: Array<number | string | null> = [];
    const cmd = useDomainCommand<{ note: string }, boolean>({
      name: 'order.update',
      refreshDomains: 'orders',
      run: async ({ expectedUpdatedAt }) => {
        observed.push(expectedUpdatedAt);
        return true;
      },
    });

    cmd.captureSnapshot({ id: 'o1', updatedAt: 1700000000000 });
    const res = await cmd.execute({ note: 'ok' });

    expect(res.ok).toBe(true);
    expect(observed).toEqual([1700000000000]);
    expect(getTopicVersion('orders')).toBeGreaterThan(beforeOrders);
    expect(getTopicVersion('inventory')).toBeGreaterThan(beforeInventory);
  });

  it('classifies definite client rejections vs unknown outcomes accurately', () => {
    expect(isDefiniteClientRejection(new AppError('bad', 400))).toBe(true);
    expect(isDefiniteClientRejection(new AppError('conflict', 409))).toBe(true);
    expect(isDefiniteClientRejection(new AppError('timeout', 408))).toBe(false);
    expect(isDefiniteClientRejection(new AppError('rate limit', 429))).toBe(false);
    expect(isDefiniteClientRejection(new AppError('server', 503))).toBe(false);
    expect(isDefiniteClientRejection(new AppError('client timeout', 0, { code: 'TIMEOUT' }))).toBe(
      false
    );
    expect(isDefiniteClientRejection(new TypeError('Failed to fetch'))).toBe(false);
  });
});
