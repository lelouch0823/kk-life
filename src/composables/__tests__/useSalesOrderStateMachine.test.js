import { describe, it, expect, vi } from 'vitest';
import { useSalesOrderStateMachine } from '@/composables/sales/useSalesOrderStateMachine';

describe('useSalesOrderStateMachine', () => {
  it('transitions idle -> loading -> ready', async () => {
    const machine = useSalesOrderStateMachine({
      loadOrders: vi.fn().mockResolvedValue({ ok: true, data: [{ id: 'o-1' }] }),
      createOrder: vi.fn(),
      loadDetail: vi.fn(),
      comment: vi.fn(),
    });

    expect(machine.state.value).toBe('idle');
    const promise = machine.loadOrders();
    expect(machine.state.value).toBe('loading');
    await promise;
    expect(machine.state.value).toBe('ready');
  });

  it('transitions loading -> error and supports retry', async () => {
    const loadOrders = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: 'boom' })
      .mockResolvedValueOnce({ ok: true, data: [{ id: 'o-1' }] });

    const machine = useSalesOrderStateMachine({
      loadOrders,
      createOrder: vi.fn(),
      loadDetail: vi.fn(),
      comment: vi.fn(),
    });

    await machine.loadOrders();
    expect(machine.state.value).toBe('error');
    expect(machine.error.value).toBe('boom');

    await machine.retry('loadOrders');
    expect(machine.state.value).toBe('ready');
  });

  it('keeps the latest loadOrders state when earlier requests resolve late', async () => {
    let resolveFirst;
    let resolveSecond;
    const machine = useSalesOrderStateMachine({
      loadOrders: vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveFirst = resolve;
            })
        )
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveSecond = resolve;
            })
        ),
      createOrder: vi.fn(),
      loadDetail: vi.fn(),
      comment: vi.fn(),
    });

    const firstPending = machine.loadOrders({ search: 'old' });
    const secondPending = machine.loadOrders({ search: 'new' });

    resolveSecond({ ok: true, data: [{ id: 'o-new' }] });
    await secondPending;

    expect(machine.state.value).toBe('ready');
    expect(machine.error.value).toBe(null);

    resolveFirst({ ok: false, error: 'stale boom' });
    await firstPending;

    expect(machine.state.value).toBe('ready');
    expect(machine.error.value).toBe(null);
  });

  it('extracts { orders } wrapped payload into ready vs empty and catches thrown rejections safely', async () => {
    const loadOrders = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, data: { orders: [] } })
      .mockResolvedValueOnce({ ok: true, data: { orders: [{ id: 'o-2' }] } })
      .mockRejectedValueOnce(new Error('network dropped'));

    const machine = useSalesOrderStateMachine({
      loadOrders,
      createOrder: vi.fn(),
      loadDetail: vi.fn(),
      comment: vi.fn(),
    });

    await machine.loadOrders();
    expect(machine.state.value).toBe('empty');

    await machine.loadOrders();
    expect(machine.state.value).toBe('ready');

    const failRes = await machine.loadOrders();
    expect(failRes.ok).toBe(false);
    expect(machine.state.value).toBe('error');
    expect(machine.error.value).toBe('network dropped');
  });

  it('reuses idempotencyKey on 5xx retry, rotates on 4xx rejection, and isolates mutation state from list state', async () => {
    const keys = [];
    const createOrder = vi
      .fn()
      .mockImplementationOnce(async (_payload, ctx) => {
        keys.push(ctx.idempotencyKey);
        return { ok: false, status: 503, error: 'temporary outage' };
      })
      .mockImplementationOnce(async (_payload, ctx) => {
        keys.push(ctx.idempotencyKey);
        return { ok: false, status: 422, error: 'invalid field' };
      })
      .mockImplementationOnce(async (_payload, ctx) => {
        keys.push(ctx.idempotencyKey);
        return { ok: true, status: 201, data: { id: 'o-new' } };
      });

    const machine = useSalesOrderStateMachine({
      loadOrders: vi.fn().mockResolvedValue({ ok: true, data: { orders: [{ id: 'o-1' }] } }),
      createOrder,
      loadDetail: vi.fn(),
      comment: vi.fn(),
    });

    await machine.loadOrders();
    expect(machine.state.value).toBe('ready');

    // 第 1 次 503 失败：列表态保持 ready，仅 mutationState 进入 error
    await machine.createOrder({ name: 'Lamp', quantity: 1 });
    expect(machine.state.value).toBe('ready');
    expect(machine.mutationState.value).toBe('error');

    // 第 2 次相同载荷重试：复用同一个幂等键，返回 422 后立即轮换清除
    await machine.createOrder({ name: 'Lamp', quantity: 1 });
    expect(keys[1]).toBe(keys[0]);

    // 第 3 次提交：因 422 已重置，获得全新幂等键并成功
    await machine.createOrder({ name: 'Lamp', quantity: 1 });
    expect(keys[2]).not.toBe(keys[1]);
    expect(machine.mutationState.value).toBe('ready');
    expect(machine.isSubmitting.value).toBe(false);
  });

  it('preserves idempotencyKey on 408 and 429 retries while rotating on 400 and 422 rejections (C-2)', async () => {
    const keys = [];
    const createOrder = vi
      .fn()
      .mockImplementationOnce(async (_payload, ctx) => {
        keys.push(ctx.idempotencyKey);
        return { ok: false, status: 408, error: 'request timeout' };
      })
      .mockImplementationOnce(async (_payload, ctx) => {
        keys.push(ctx.idempotencyKey);
        const rateLimitErr = new Error('too many requests');
        rateLimitErr.status = 429;
        throw rateLimitErr;
      })
      .mockImplementationOnce(async (_payload, ctx) => {
        keys.push(ctx.idempotencyKey);
        return { ok: false, status: 400, error: 'bad request' };
      })
      .mockImplementationOnce(async (_payload, ctx) => {
        keys.push(ctx.idempotencyKey);
        return { ok: false, status: 422, error: 'unprocessable entity' };
      })
      .mockImplementationOnce(async (_payload, ctx) => {
        keys.push(ctx.idempotencyKey);
        return { ok: true, status: 201, data: { id: 'o-ok' } };
      });

    const machine = useSalesOrderStateMachine({
      loadOrders: vi.fn(),
      createOrder,
      loadDetail: vi.fn(),
      comment: vi.fn(),
    });

    const payload = { name: 'Silk Scarf', quantity: 2 };

    // 1. 408 超时 -> 不轮换幂等键
    await machine.createOrder(payload);
    // 2. 429 限流（抛错路径）-> 复用 408 时的同一幂等键，且不轮换
    await machine.createOrder(payload);
    expect(keys[1]).toBe(keys[0]);

    // 3. 400 业务校验拒绝 -> 复用 429 时的同一幂等键提交，收到 400 后立即轮换
    await machine.createOrder(payload);
    expect(keys[2]).toBe(keys[1]);

    // 4. 422 校验拒绝 -> 已轮换为新键；收到 422 后再次轮换
    await machine.createOrder(payload);
    expect(keys[3]).not.toBe(keys[2]);

    // 5. 最终提交成功 -> 再次获得新键
    await machine.createOrder(payload);
    expect(keys[4]).not.toBe(keys[3]);
    expect(machine.mutationState.value).toBe('ready');
  });

  it('isolates loadOrders and loadDetail channels so concurrent list refreshes never abort detail or pollute list error', async () => {
    let detailSignal;
    let resolveDetail;
    const loadOrders = vi
      .fn()
      .mockResolvedValue({ ok: true, data: { orders: [{ id: 'o-1' }] } });
    const loadDetail = vi
      .fn()
      .mockImplementationOnce((_payload, ctx) => {
        detailSignal = ctx.signal;
        return new Promise((resolve) => {
          resolveDetail = resolve;
        });
      })
      .mockResolvedValueOnce({ ok: false, status: 404, error: 'Order not found' });

    const machine = useSalesOrderStateMachine({
      loadOrders,
      createOrder: vi.fn(),
      loadDetail,
      comment: vi.fn(),
    });

    await machine.loadOrders();
    expect(machine.state.value).toBe('ready');

    const detailPending = machine.loadDetail({ id: 'o-1' });
    expect(machine.detailState.value).toBe('loading');

    // 后台并发刷新订单列表绝不 abort 正在加载的详情请求
    await machine.loadOrders();
    expect(detailSignal?.aborted).toBe(false);

    resolveDetail({ ok: true, data: { id: 'o-1' } });
    const detailOk = await detailPending;
    expect(detailOk.ok).toBe(true);
    expect(machine.detailState.value).toBe('ready');

    // 详情查询 404 仅写入 detailState/detailError，绝不污染列表 state/error
    await machine.loadDetail({ id: 'missing-order' });
    expect(machine.detailState.value).toBe('error');
    expect(machine.detailError.value).toBe('Order not found');
    expect(machine.state.value).toBe('ready');
    expect(machine.error.value).toBeNull();
  });
});
