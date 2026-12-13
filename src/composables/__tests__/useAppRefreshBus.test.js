import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  DOMAIN_DEPENDENCY_MATRIX,
  useAppRefreshBus,
  resetAppRefreshBusForTests,
} from '../useAppRefreshBus.js';

describe('useAppRefreshBus', () => {
  beforeEach(() => {
    resetAppRefreshBusForTests();
  });

  it('publishes refresh events to matching module subscribers', () => {
    const { publishRefresh, subscribeModule } = useAppRefreshBus();
    const handler = vi.fn();
    const stop = subscribeModule('orders', handler);

    publishRefresh({ module: 'orders', reason: 'ai_created', entityId: 'ord-1' });

    expect(handler).toHaveBeenCalledWith(
      expect.objectContaining({
        module: 'orders',
        reason: 'ai_created',
        entityId: 'ord-1',
      })
    );

    stop();
  });

  it('ignores non-matching module events', () => {
    const { publishRefresh, subscribeModule } = useAppRefreshBus();
    const handler = vi.fn();

    subscribeModule('customers', handler);
    publishRefresh({ module: 'orders', reason: 'notification' });

    expect(handler).not.toHaveBeenCalled();
  });

  it('publishDomainRefresh expands dependent topics, increments monotonic versions, and isolates subscriber errors', () => {
    const {
      publishDomainRefresh,
      subscribeRefresh,
      getTopicVersion,
    } = useAppRefreshBus();

    expect(DOMAIN_DEPENDENCY_MATRIX.orders).toContain('stats');

    const ordersHandler = vi.fn(() => {
      throw new Error('subscriber crashed');
    });
    const statsHandler = vi.fn();
    const stopOrders = subscribeRefresh('orders', ordersHandler);
    const stopStats = subscribeRefresh('stats', statsHandler);

    const beforeOrders = getTopicVersion('orders');
    const beforeStats = getTopicVersion('stats');

    publishDomainRefresh('orders', { reason: 'order_created', entityId: 'ord-99' });

    expect(ordersHandler).toHaveBeenCalledTimes(1);
    expect(statsHandler).toHaveBeenCalledTimes(1);
    expect(getTopicVersion('orders')).toBe(beforeOrders + 1);
    expect(getTopicVersion('stats')).toBe(beforeStats + 1);

    stopOrders();
    stopStats();
  });
});
