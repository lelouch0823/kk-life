import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BadRequestError } from '../../lib/hono/errors.js';
import { OrderLineFulfillmentService } from '../OrderLineFulfillmentService/index.js';

function createDbHarness({
  orderLineRow = {
    order_id: 'order-1',
    order_no: 'SO-1',
    salesperson_id: 'sales-1',
    order_status: 'shipping',
    line_id: 'line-1',
    product_id: 'prod-1',
    variant_id: 'var-1',
    ordered_qty: 8,
    procured_qty: 8,
    received_qty: 8,
    reserved_qty: 1,
    shipped_qty: 2,
    cancelled_qty: 0,
    display_status: 'ready',
  },
  inventoryBalanceRow = {
    variant_id: 'var-1',
    on_hand: 10,
    reserved: 1,
    available: 9,
  },
  returnedQuantityRow = {
    returned_qty: 0,
  },
  orderReturnSummaryRow = {
    shipped_qty: 2,
    returned_qty: 0,
  },
  otherActiveAllocationsQty = 0,
  activeAllocations = [],
  orderLineReservationRow = null,
} = {}) {
  const calls = {
    batchedStatements: [],
    inventoryMutations: [],
    allocationCreates: [],
    allocationReleases: [],
    outboxEvents: [],
    outboxConsumerMatrix: [],
  };

  const db = {
    prepare: vi.fn((sql) => {
      const statement = {
        sql,
        params: [],
        bind: vi.fn(function bindStatement(...params) {
          statement.params = params;
          return statement;
        }),
        first: vi.fn(async () => null),
        all: vi.fn(async () => ({ results: [] })),
        run: vi.fn(async () => ({ meta: { changes: 1 } })),
      };

      if (sql.includes('FROM orders o') && sql.includes('JOIN order_lines ol')) {
        statement.first = vi.fn(async () => orderLineRow);
      }

      if (sql.includes('FROM inventory_balances')) {
        statement.first = vi.fn(async () => inventoryBalanceRow);
      }

      if (sql.includes('FROM order_line_allocations') && sql.includes('order_line_id != ?')) {
        statement.first = vi.fn(async () => ({ allocated_qty: otherActiveAllocationsQty }));
      }

      if (sql.includes('FROM order_line_reservations')) {
        statement.first = vi.fn(async () => orderLineReservationRow);
      }

      if (sql.includes('FROM order_returns') && sql.includes('WHERE order_line_id = ?')) {
        statement.first = vi.fn(async () => returnedQuantityRow);
      }

      if (
        sql.includes('FROM order_lines ol') &&
        sql.includes('LEFT JOIN (') &&
        sql.includes('order_returns')
      ) {
        statement.first = vi.fn(async () => orderReturnSummaryRow);
      }

      return statement;
    }),
    batch: vi.fn(async (statements = []) => {
      calls.batchedStatements.push(...statements);
      return statements.map(() => ({ meta: { changes: 1 } }));
    }),
  };

  const allocationRepo = {
    createInsertStatement: vi.fn((payload) => {
      calls.allocationCreates.push(payload);
      return db
        .prepare(
          'INSERT INTO order_line_allocations (id, order_line_id, variant_id, inventory_event_id, allocated_qty, released_qty, status, allocated_at, released_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .bind(
          payload.id || 'alloc-insert-1',
          payload.order_line_id,
          payload.variant_id,
          payload.inventory_event_id || null,
          payload.allocated_qty,
          payload.released_qty || 0,
          payload.status || 'active',
          payload.allocated_at,
          payload.released_at || null,
          payload.created_at,
          payload.updated_at
        );
    }),
    listActiveByOrderLine: vi.fn(async () => activeAllocations),
    listActiveByOrder: vi.fn(async () => activeAllocations),
    buildReleaseStatement: vi.fn((allocation, quantity, options = {}) => {
      calls.allocationReleases.push({
        allocationId: allocation.id,
        quantity,
        options,
      });
      return db
        .prepare(
          'UPDATE order_line_allocations SET released_qty = ?, released_at = ?, status = ?, updated_at = ? WHERE id = ?'
        )
        .bind(
          (allocation.released_qty || 0) + quantity,
          options.released_at || null,
          options.status || 'released',
          options.updated_at || options.released_at || null,
          allocation.id
        );
    }),
  };

  const inventoryService = {
    buildMutationStatements: vi.fn(async (payload) => {
      calls.inventoryMutations.push(payload);
      return {
        inventoryEventId: 'ship-event-1',
        statements: [
          db
            .prepare(
              'UPDATE product_variants SET stock_quantity = MAX(0, stock_quantity + ?), updated_at = ? WHERE id = ?'
            )
            .bind(payload.quantityDelta, 1710000000000, payload.variantId),
          db
            .prepare(
              'INSERT INTO inventory_balances (variant_id, on_hand, reserved, available, updated_at) VALUES (?, ?, 0, ?, ?) ON CONFLICT(variant_id) DO UPDATE SET on_hand = MAX(0, inventory_balances.on_hand + ?), available = MAX(0, MAX(0, inventory_balances.on_hand + ?) - inventory_balances.reserved), updated_at = excluded.updated_at'
            )
            .bind(
              payload.variantId,
              0,
              0,
              1710000000000,
              payload.quantityDelta,
              payload.quantityDelta
            ),
          db
            .prepare(
              'INSERT INTO inventory_ledger (id, variant_id, event_type, quantity_delta, reference_type, reference_id, occurred_at, metadata, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
            )
            .bind(
              'ledger-ship-1',
              payload.variantId,
              payload.type,
              payload.quantityDelta,
              payload.referenceType,
              payload.referenceId,
              1710000000000,
              JSON.stringify(payload.metadata || {}),
              1710000000000
            ),
          db
            .prepare(
              'INSERT INTO inventory_events (id, variant_id, order_line_id, purchase_receipt_id, event_type, quantity_delta, source_type, source_id, metadata, occurred_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
            )
            .bind(
              'ship-event-1',
              payload.variantId,
              payload.orderLineId,
              null,
              payload.type,
              payload.quantityDelta,
              payload.referenceType,
              payload.referenceId,
              JSON.stringify(payload.metadata || {}),
              1710000000000,
              1710000000000
            ),
        ],
      };
    }),
  };

  const domainOutboxRepo = {
    buildInsertStatements: vi.fn((events, resolveConsumers) => {
      calls.outboxEvents.push(...events);

      return events.flatMap((event, index) => {
        const consumers = resolveConsumers(event);
        calls.outboxConsumerMatrix.push({
          eventType: event.event_type,
          consumers: [...consumers],
        });

        return [
          db
            .prepare(
              'INSERT INTO domain_outbox (id, command_id, sequence_in_command, event_type, event_version, aggregate_type, aggregate_id, correlation_id, causation_id, idempotency_key, payload_json, occurred_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
            )
            .bind(
              event.id,
              event.command_id,
              event.sequence_in_command,
              event.event_type,
              event.event_version,
              event.aggregate_type,
              event.aggregate_id,
              event.correlation_id,
              event.causation_id,
              event.idempotency_key,
              event.payload_json,
              event.occurred_at,
              1710000000000
            ),
          db
            .prepare(
              'INSERT INTO outbox_consumer_jobs (id, consumer_name, event_id, status, attempt_count, available_at, leased_by, leased_until, last_error, processed_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
            )
            .bind(
              `job-${index}`,
              consumers[0] || 'cache',
              event.id,
              'pending',
              0,
              1710000000000,
              null,
              null,
              null,
              null,
              1710000000000,
              1710000000000
            ),
        ];
      });
    }),
  };

  const variantDemandProjectionRefreshService = {
    refreshByVariantIds: vi.fn(async () => []),
  };

  return {
    db,
    calls,
    allocationRepo,
    inventoryService,
    domainOutboxRepo,
    variantDemandProjectionRefreshService,
  };
}

describe('OrderLineFulfillmentService', () => {
  let harness;
  let service;

  beforeEach(() => {
    vi.restoreAllMocks();
    harness = createDbHarness();
    service = new OrderLineFulfillmentService(harness.db, {
      allocationRepo: harness.allocationRepo,
      inventoryService: harness.inventoryService,
      domainOutboxRepo: harness.domainOutboxRepo,
      variantDemandProjectionRefreshService: harness.variantDemandProjectionRefreshService,
      now: () => 1710000000000,
      uuid: vi.fn(() => crypto.randomUUID()),
    });
  });

  it('loads order lines only from active orders', async () => {
    await service.requireOrderLine('order-1', 'line-1');

    const sql = harness.db.prepare.mock.calls.find(([statement]) =>
      String(statement).includes('JOIN order_lines ol')
    )?.[0];
    expect(sql).toContain('o.archived_at IS NULL');
  });

  it('reserves line quantity against on-hand stock and records active allocations', async () => {
    harness = createDbHarness({
      orderLineRow: {
        order_id: 'order-1',
        order_no: 'SO-1',
        salesperson_id: 'sales-1',
        order_status: 'shipping',
        line_id: 'line-1',
        product_id: 'prod-1',
        variant_id: 'var-1',
        ordered_qty: 8,
        procured_qty: 8,
        received_qty: 8,
        reserved_qty: 1,
        shipped_qty: 2,
        cancelled_qty: 0,
        display_status: 'ready',
      },
      inventoryBalanceRow: {
        variant_id: 'var-1',
        on_hand: 8,
        reserved: 8,
        available: 0,
      },
    });
    service = new OrderLineFulfillmentService(harness.db, {
      allocationRepo: harness.allocationRepo,
      inventoryService: harness.inventoryService,
      domainOutboxRepo: harness.domainOutboxRepo,
      now: () => 1710000000000,
      uuid: vi.fn(() => crypto.randomUUID()),
    });

    const result = await service.reserveLine(
      'order-1',
      'line-1',
      { quantity: 4 },
      { actorName: 'Admin' }
    );

    expect(result).toEqual(
      expect.objectContaining({
        order_id: 'order-1',
        order_line_id: 'line-1',
        action: 'reserve',
        quantity: 4,
      })
    );
    // R6（F6）：allocation 插入改为 batch 内仲裁的 INSERT..SELECT（不再走
    // createInsertStatement）——断言仲裁谓词与绑定参数在位
    expect(harness.allocationRepo.createInsertStatement).not.toHaveBeenCalled();
    const allocationInsert = harness.calls.batchedStatements.find((statement) =>
      String(statement.sql).includes('INSERT INTO order_line_allocations')
    );
    expect(allocationInsert).toBeTruthy();
    expect(allocationInsert.sql).toContain("a.status = 'active'");
    expect(allocationInsert.sql).not.toContain('a.order_line_id != ?');
    expect(allocationInsert.sql).not.toContain('a2.');
    expect(allocationInsert.sql).toContain('COALESCE(ib.on_hand, 0)');
    // 绑定顺序：id, lineId, variantId, quantity, ts, ts, ts, 谓词参数...
    expect(allocationInsert.params).toContain('line-1');
    expect(allocationInsert.params).toContain('var-1');
    expect(allocationInsert.params).toContain(4);
    const sqlBatch = harness.calls.batchedStatements.map((statement) => statement.sql).join('\n');
    expect(sqlBatch).toContain('UPDATE order_lines');
    expect(sqlBatch).not.toContain('INSERT INTO inventory_balances');
    expect(sqlBatch).not.toContain('INSERT INTO inventory_ledger');
    expect(sqlBatch).not.toContain('INSERT INTO inventory_events');
    expect(sqlBatch).toContain('INSERT INTO order_line_allocations');
    expect(sqlBatch).toContain('INSERT INTO domain_outbox');
    expect(
      harness.variantDemandProjectionRefreshService.refreshByVariantIds
    ).not.toHaveBeenCalled();
    expect(harness.calls.outboxConsumerMatrix).toEqual([
      {
        eventType: 'order_line_fulfillment_updated',
        consumers: ['cache'],
      },
    ]);
  });

  it('releases only the reserved portion and marks allocation rows released', async () => {
    harness = createDbHarness({
      orderLineRow: {
        order_id: 'order-1',
        order_no: 'SO-1',
        salesperson_id: 'sales-1',
        order_status: 'shipping',
        line_id: 'line-1',
        product_id: 'prod-1',
        variant_id: 'var-1',
        ordered_qty: 8,
        procured_qty: 8,
        received_qty: 8,
        reserved_qty: 5,
        shipped_qty: 1,
        cancelled_qty: 0,
        display_status: 'ready',
      },
      inventoryBalanceRow: {
        variant_id: 'var-1',
        on_hand: 10,
        reserved: 5,
        available: 5,
      },
      activeAllocations: [
        { id: 'alloc-1', allocated_qty: 3, released_qty: 0, status: 'active' },
        { id: 'alloc-2', allocated_qty: 4, released_qty: 2, status: 'active' },
      ],
    });
    service = new OrderLineFulfillmentService(harness.db, {
      allocationRepo: harness.allocationRepo,
      inventoryService: harness.inventoryService,
      domainOutboxRepo: harness.domainOutboxRepo,
      variantDemandProjectionRefreshService: harness.variantDemandProjectionRefreshService,
      now: () => 1710000000000,
    });

    const result = await service.releaseLine(
      'order-1',
      'line-1',
      { quantity: 4 },
      { actorName: 'Admin' }
    );

    expect(result).toEqual(
      expect.objectContaining({
        action: 'release',
        quantity: 4,
      })
    );
    expect(harness.allocationRepo.listActiveByOrderLine).toHaveBeenCalledWith('line-1');
    expect(harness.calls.allocationReleases).toEqual([
      expect.objectContaining({ allocationId: 'alloc-1', quantity: 3 }),
      expect.objectContaining({ allocationId: 'alloc-2', quantity: 1 }),
    ]);
    expect(harness.calls.inventoryMutations).toEqual([]);
    expect(
      harness.variantDemandProjectionRefreshService.refreshByVariantIds
    ).not.toHaveBeenCalled();
  });

  it('ships a line quantity, deducts stock, and emits one cache invalidation event through outbox', async () => {
    harness = createDbHarness({
      orderLineRow: {
        order_id: 'order-1',
        order_no: 'SO-1',
        salesperson_id: 'sales-1',
        order_status: 'shipping',
        line_id: 'line-1',
        product_id: 'prod-1',
        variant_id: 'var-1',
        ordered_qty: 8,
        procured_qty: 8,
        received_qty: 8,
        reserved_qty: 2,
        shipped_qty: 1,
        cancelled_qty: 0,
        display_status: 'ready',
      },
      inventoryBalanceRow: {
        variant_id: 'var-1',
        on_hand: 8,
        reserved: 2,
        available: 6,
      },
      activeAllocations: [{ id: 'alloc-1', allocated_qty: 2, released_qty: 0, status: 'active' }],
    });
    service = new OrderLineFulfillmentService(harness.db, {
      allocationRepo: harness.allocationRepo,
      inventoryService: harness.inventoryService,
      domainOutboxRepo: harness.domainOutboxRepo,
      variantDemandProjectionRefreshService: harness.variantDemandProjectionRefreshService,
      now: () => 1710000000000,
    });

    const result = await service.shipLine(
      'order-1',
      'line-1',
      { quantity: 3 },
      { actorName: 'Admin' }
    );

    expect(result).toEqual(
      expect.objectContaining({
        action: 'ship',
        quantity: 3,
      })
    );
    expect(
      harness.calls.batchedStatements.some(
        (statement) =>
          statement.sql.includes('UPDATE inventory_balances') &&
          statement.sql.includes('COALESCE(on_hand, 0) - ?') &&
          statement.sql.includes('MAX(COALESCE(reserved, 0) - ?, 0)')
      )
    ).toBe(true);
    expect(
      harness.calls.batchedStatements.some(
        (statement) =>
          statement.sql.includes('INSERT INTO inventory_ledger') &&
          statement.params.includes('order_shipment') &&
          statement.params.includes(-3)
      )
    ).toBe(true);
    expect(
      harness.calls.batchedStatements.some(
        (statement) =>
          statement.sql.includes('INSERT INTO order_shipments') &&
          statement.params.includes('shipped') &&
          statement.params.includes(3) &&
          statement.params.includes('Admin')
      )
    ).toBe(true);
    expect(harness.calls.outboxEvents).toHaveLength(1);
    expect(harness.calls.outboxEvents[0].event_type).toBe('order_line_fulfillment_updated');
    expect(harness.calls.outboxConsumerMatrix[0].consumers).toEqual(['cache']);
    expect(harness.variantDemandProjectionRefreshService.refreshByVariantIds).toHaveBeenCalledWith([
      'var-1',
    ]);
  });

  it('trusts the in-batch previous-write assertion when local D1 reports stale batch changes', async () => {
    harness = createDbHarness({
      orderLineRow: {
        order_id: 'order-1',
        order_no: 'SO-1',
        salesperson_id: 'sales-1',
        order_status: 'shipping',
        line_id: 'line-1',
        product_id: 'prod-1',
        variant_id: 'var-1',
        ordered_qty: 4,
        procured_qty: 4,
        received_qty: 4,
        reserved_qty: 0,
        shipped_qty: 0,
        cancelled_qty: 0,
        display_status: 'ready',
      },
      inventoryBalanceRow: {
        variant_id: 'var-1',
        on_hand: 4,
        reserved: 0,
        available: 4,
      },
    });
    harness.db.batch = vi.fn(async (statements = []) => {
      harness.calls.batchedStatements.push(...statements);
      return statements.map((_, index) => ({ meta: { changes: index === 0 ? 0 : 1 } }));
    });
    service = new OrderLineFulfillmentService(harness.db, {
      allocationRepo: harness.allocationRepo,
      inventoryService: harness.inventoryService,
      domainOutboxRepo: harness.domainOutboxRepo,
      variantDemandProjectionRefreshService: harness.variantDemandProjectionRefreshService,
      now: () => 1710000000000,
    });

    await expect(
      service.shipLine('order-1', 'line-1', { quantity: 1 }, { actorName: 'Admin' })
    ).resolves.toEqual(
      expect.objectContaining({
        action: 'ship',
        quantity: 1,
      })
    );
    expect(harness.calls.batchedStatements[1].sql).toContain('json_extract');
  });

  it('ships unreserved available stock without releasing reserved inventory', async () => {
    harness = createDbHarness({
      orderLineRow: {
        order_id: 'order-1',
        order_no: 'SO-1',
        salesperson_id: 'sales-1',
        order_status: 'shipping',
        line_id: 'line-1',
        product_id: 'prod-1',
        variant_id: 'var-1',
        ordered_qty: 5,
        procured_qty: 5,
        received_qty: 5,
        reserved_qty: 0,
        shipped_qty: 0,
        cancelled_qty: 0,
        display_status: 'ready',
      },
      inventoryBalanceRow: {
        variant_id: 'var-1',
        on_hand: 5,
        reserved: 0,
        available: 5,
      },
      activeAllocations: [],
    });
    service = new OrderLineFulfillmentService(harness.db, {
      allocationRepo: harness.allocationRepo,
      inventoryService: harness.inventoryService,
      domainOutboxRepo: harness.domainOutboxRepo,
      variantDemandProjectionRefreshService: harness.variantDemandProjectionRefreshService,
      now: () => 1710000000000,
    });

    const result = await service.shipLine(
      'order-1',
      'line-1',
      { quantity: 2 },
      { actorName: 'Admin' }
    );

    expect(result).toEqual(
      expect.objectContaining({
        action: 'ship',
        quantity: 2,
      })
    );
    const sqlBatch = harness.calls.batchedStatements.map((statement) => statement.sql).join('\n');
    expect(sqlBatch).toContain('INSERT INTO inventory_ledger');
    expect(sqlBatch).toContain('INSERT INTO inventory_events');
    expect(
      harness.calls.batchedStatements.some(
        (statement) =>
          statement.sql.includes('INSERT INTO inventory_ledger') &&
          statement.params.includes('inventory_released')
      )
    ).toBe(false);
    expect(harness.calls.allocationReleases).toEqual([]);
    expect(
      harness.calls.batchedStatements.some(
        (statement) =>
          statement.sql.includes('INSERT INTO inventory_ledger') &&
          statement.params.includes('order_shipment') &&
          statement.params.includes(-2)
      )
    ).toBe(true);
    expect(harness.variantDemandProjectionRefreshService.refreshByVariantIds).toHaveBeenCalledWith([
      'var-1',
    ]);
  });

  it('unships a previously shipped line quantity, restores stock, and recomputes line state', async () => {
    harness = createDbHarness({
      orderLineRow: {
        order_id: 'order-1',
        order_no: 'SO-1',
        salesperson_id: 'sales-1',
        order_status: 'shipping',
        line_id: 'line-1',
        product_id: 'prod-1',
        variant_id: 'var-1',
        ordered_qty: 8,
        procured_qty: 8,
        received_qty: 8,
        reserved_qty: 0,
        shipped_qty: 5,
        cancelled_qty: 0,
        display_status: 'partially_shipped',
      },
      inventoryBalanceRow: {
        variant_id: 'var-1',
        on_hand: 5,
        reserved: 0,
        available: 5,
      },
    });
    service = new OrderLineFulfillmentService(harness.db, {
      allocationRepo: harness.allocationRepo,
      inventoryService: harness.inventoryService,
      domainOutboxRepo: harness.domainOutboxRepo,
      variantDemandProjectionRefreshService: harness.variantDemandProjectionRefreshService,
      now: () => 1710000000000,
    });

    const result = await service.unshipLine(
      'order-1',
      'line-1',
      { quantity: 2 },
      { actorName: 'Admin' }
    );

    expect(result).toEqual(
      expect.objectContaining({
        action: 'unship',
        quantity: 2,
        inventory: expect.objectContaining({
          on_hand: 7,
          reserved: 2,
          available: 5,
        }),
      })
    );
    expect(
      harness.calls.batchedStatements.some(
        (statement) =>
          statement.sql.includes('INSERT INTO inventory_ledger') &&
          statement.params.includes('order_unshipment') &&
          statement.params.includes(2)
      )
    ).toBe(true);
    expect(
      harness.calls.batchedStatements.some(
        (statement) =>
          statement.sql.includes('INSERT INTO order_shipments') &&
          statement.params.includes('unshipped') &&
          statement.params.includes(2) &&
          statement.params.includes('Admin')
      )
    ).toBe(true);
    expect(harness.calls.outboxEvents).toHaveLength(1);
    expect(harness.calls.outboxEvents[0].event_type).toBe('order_line_fulfillment_updated');
    expect(harness.variantDemandProjectionRefreshService.refreshByVariantIds).toHaveBeenCalledWith([
      'var-1',
    ]);
  });

  it('rejects unshipping when the parent order is already delivered', async () => {
    harness = createDbHarness({
      orderLineRow: {
        order_id: 'order-1',
        order_no: 'SO-1',
        salesperson_id: 'sales-1',
        order_status: 'delivered',
        line_id: 'line-1',
        product_id: 'prod-1',
        variant_id: 'var-1',
        ordered_qty: 2,
        procured_qty: 2,
        received_qty: 2,
        reserved_qty: 0,
        shipped_qty: 2,
        cancelled_qty: 0,
        display_status: 'completed',
      },
    });
    service = new OrderLineFulfillmentService(harness.db, {
      allocationRepo: harness.allocationRepo,
      inventoryService: harness.inventoryService,
      domainOutboxRepo: harness.domainOutboxRepo,
      now: () => 1710000000000,
    });

    await expect(
      service.unshipLine('order-1', 'line-1', { quantity: 1 }, { actorName: 'Admin' })
    ).rejects.toThrow(/delivered order/i);

    expect(harness.calls.inventoryMutations).toHaveLength(0);
    expect(harness.db.batch).not.toHaveBeenCalled();
  });

  it('rejects unshipping fulfilled orders even while delivery_status is still in_transit (ORD-06)', async () => {
    harness = createDbHarness({
      orderLineRow: {
        order_id: 'order-1',
        order_no: 'SO-1',
        salesperson_id: 'sales-1',
        order_status: 'fulfilled',
        delivery_status: 'in_transit',
        line_id: 'line-1',
        product_id: 'prod-1',
        variant_id: 'var-1',
        ordered_qty: 2,
        procured_qty: 2,
        received_qty: 2,
        reserved_qty: 0,
        shipped_qty: 2,
        cancelled_qty: 0,
        display_status: 'completed',
      },
      inventoryBalanceRow: {
        variant_id: 'var-1',
        on_hand: 0,
        reserved: 0,
        available: 0,
      },
    });
    service = new OrderLineFulfillmentService(harness.db, {
      allocationRepo: harness.allocationRepo,
      inventoryService: harness.inventoryService,
      domainOutboxRepo: harness.domainOutboxRepo,
      now: () => 1710000000000,
    });

    await expect(
      service.unshipLine('order-1', 'line-1', { quantity: 1 }, { actorName: 'Admin' })
    ).rejects.toThrow(/fulfilled or delivered order/i);

    expect(harness.db.batch).not.toHaveBeenCalled();
  });

  it('also rejects unshipping when legacy delivered input was normalized to fulfilled in storage', async () => {
    harness = createDbHarness({
      orderLineRow: {
        order_id: 'order-1',
        order_no: 'SO-1',
        salesperson_id: 'sales-1',
        order_status: 'fulfilled',
        delivery_status: 'delivered',
        line_id: 'line-1',
        product_id: 'prod-1',
        variant_id: 'var-1',
        ordered_qty: 2,
        procured_qty: 2,
        received_qty: 2,
        reserved_qty: 0,
        shipped_qty: 2,
        cancelled_qty: 0,
        display_status: 'completed',
      },
    });
    service = new OrderLineFulfillmentService(harness.db, {
      allocationRepo: harness.allocationRepo,
      inventoryService: harness.inventoryService,
      domainOutboxRepo: harness.domainOutboxRepo,
      now: () => 1710000000000,
    });

    await expect(
      service.unshipLine('order-1', 'line-1', { quantity: 1 }, { actorName: 'Admin' })
    ).rejects.toThrow(/delivered order/i);

    expect(harness.calls.inventoryMutations).toHaveLength(0);
    expect(harness.db.batch).not.toHaveBeenCalled();
  });

  it('returns delivered line quantity into stock, records structured reason metadata, and marks partially returned orders correctly', async () => {
    harness = createDbHarness({
      orderLineRow: {
        order_id: 'order-1',
        order_no: 'SO-1',
        salesperson_id: 'sales-1',
        order_status: 'fulfilled',
        delivery_status: 'delivered',
        line_id: 'line-1',
        product_id: 'prod-1',
        variant_id: 'var-1',
        ordered_qty: 2,
        procured_qty: 2,
        received_qty: 2,
        reserved_qty: 0,
        shipped_qty: 2,
        cancelled_qty: 0,
        display_status: 'completed',
      },
      inventoryBalanceRow: {
        variant_id: 'var-1',
        on_hand: 0,
        reserved: 0,
        available: 0,
      },
      returnedQuantityRow: {
        returned_qty: 0,
      },
      orderReturnSummaryRow: {
        shipped_qty: 2,
        returned_qty: 0,
      },
    });
    service = new OrderLineFulfillmentService(harness.db, {
      allocationRepo: harness.allocationRepo,
      inventoryService: harness.inventoryService,
      domainOutboxRepo: harness.domainOutboxRepo,
      now: () => 1710000000000,
    });

    const result = await service.returnLine(
      'order-1',
      'line-1',
      { quantity: 1, reason: 'damage', note: 'box crushed on arrival' },
      { actorName: 'Admin' }
    );

    expect(result).toEqual(
      expect.objectContaining({
        action: 'return',
        quantity: 1,
      })
    );
    expect(harness.inventoryService.buildMutationStatements).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'order_return_restock',
        variantId: 'var-1',
        quantityDelta: 1,
        orderId: 'order-1',
        orderLineId: 'line-1',
      })
    );
    expect(
      harness.calls.batchedStatements.some(
        (statement) =>
          statement.sql.includes('UPDATE orders') &&
          statement.sql.includes('SET delivery_status = CASE') &&
          statement.sql.includes("'partially_returned'") &&
          statement.sql.includes("'returned'")
      )
    ).toBe(true);
    expect(
      harness.calls.batchedStatements.some(
        (statement) =>
          statement.sql.includes('INSERT INTO order_returns') &&
          statement.params.includes('damage') &&
          statement.params.includes('box crushed on arrival')
      )
    ).toBe(true);
  });

  it('rejects returns before delivery is confirmed', async () => {
    await expect(
      service.returnLine(
        'order-1',
        'line-1',
        { quantity: 1, reason: 'damage' },
        { actorName: 'Admin' }
      )
    ).rejects.toThrow(/delivery-confirmed order/i);
  });

  it('marks fully returned orders as returned after the last shipped quantity is restocked', async () => {
    harness = createDbHarness({
      orderLineRow: {
        order_id: 'order-1',
        order_no: 'SO-1',
        salesperson_id: 'sales-1',
        order_status: 'fulfilled',
        delivery_status: 'partially_returned',
        line_id: 'line-1',
        product_id: 'prod-1',
        variant_id: 'var-1',
        ordered_qty: 2,
        procured_qty: 2,
        received_qty: 2,
        reserved_qty: 0,
        shipped_qty: 2,
        cancelled_qty: 0,
        display_status: 'completed',
      },
      returnedQuantityRow: {
        returned_qty: 1,
      },
      orderReturnSummaryRow: {
        shipped_qty: 2,
        returned_qty: 1,
      },
    });
    service = new OrderLineFulfillmentService(harness.db, {
      allocationRepo: harness.allocationRepo,
      inventoryService: harness.inventoryService,
      domainOutboxRepo: harness.domainOutboxRepo,
      now: () => 1710000000000,
    });

    await service.returnLine(
      'order-1',
      'line-1',
      { quantity: 1, reason: 'wrong_item', note: 'second unit also returned' },
      { actorName: 'Admin' }
    );

    expect(
      harness.calls.batchedStatements.some(
        (statement) =>
          statement.sql.includes('UPDATE orders') &&
          statement.sql.includes('SET delivery_status = CASE') &&
          statement.sql.includes("'returned'")
      )
    ).toBe(true);
  });

  it('runs reserve, ship, and return source guards before their side effects', async () => {
    await service.reserveLine('order-1', 'line-1', { quantity: 1 }, { actorName: 'Admin' });
    let statements = harness.calls.batchedStatements;
    expect(statements[0].sql).toContain('UPDATE order_lines');
    expect(statements[0].sql).toContain('AND reserved_qty = ?');
    expect(statements[1].sql).toContain('json_extract');
    expect(
      statements.findIndex((statement) =>
        statement.sql.includes('INSERT INTO order_line_allocations')
      )
    ).toBeGreaterThan(1);
    expect(
      statements.findIndex((statement) => statement.sql.includes('INSERT INTO domain_outbox'))
    ).toBeGreaterThan(1);

    harness = createDbHarness();
    service = new OrderLineFulfillmentService(harness.db, {
      allocationRepo: harness.allocationRepo,
      inventoryService: harness.inventoryService,
      domainOutboxRepo: harness.domainOutboxRepo,
      now: () => 1710000000000,
    });
    await service.shipLine('order-1', 'line-1', { quantity: 1 }, { actorName: 'Admin' });
    statements = harness.calls.batchedStatements;
    expect(statements[0].sql).toContain('UPDATE order_lines');
    expect(statements[0].sql).toContain('AND shipped_qty = ?');
    expect(statements[0].sql).toContain('AND reserved_qty = ?');
    expect(statements[1].sql).toContain('json_extract');
    expect(
      statements.findIndex((statement) => statement.sql.includes('INSERT INTO inventory_ledger'))
    ).toBeGreaterThan(1);
    expect(
      statements.findIndex((statement) => statement.sql.includes('INSERT INTO domain_outbox'))
    ).toBeGreaterThan(1);

    harness = createDbHarness({
      orderLineRow: {
        order_id: 'order-1',
        order_no: 'SO-1',
        salesperson_id: 'sales-1',
        order_status: 'fulfilled',
        delivery_status: 'delivered',
        line_id: 'line-1',
        product_id: 'prod-1',
        variant_id: 'var-1',
        ordered_qty: 2,
        procured_qty: 2,
        received_qty: 2,
        reserved_qty: 0,
        shipped_qty: 2,
        cancelled_qty: 0,
        display_status: 'completed',
      },
      orderReturnSummaryRow: {
        shipped_qty: 2,
        returned_qty: 0,
      },
    });
    service = new OrderLineFulfillmentService(harness.db, {
      allocationRepo: harness.allocationRepo,
      inventoryService: harness.inventoryService,
      domainOutboxRepo: harness.domainOutboxRepo,
      now: () => 1710000000000,
    });
    await service.returnLine(
      'order-1',
      'line-1',
      { quantity: 1, reason: 'wrong_item' },
      { actorName: 'Admin' }
    );
    statements = harness.calls.batchedStatements;
    expect(statements[0].sql).toContain('INSERT INTO order_returns');
    expect(statements[0].sql).toContain('archived_at IS NULL');
    expect(statements[1].sql).toContain('json_extract');
    expect(statements[2].sql).toContain('UPDATE orders');
    expect(statements[2].sql).toContain('SET delivery_status = CASE');
    expect(statements[3].sql).toContain('json_extract');
    expect(
      statements.findIndex((statement) => statement.sql.includes('INSERT INTO inventory_ledger'))
    ).toBeGreaterThan(3);
  });

  it('guards line projection writes against archived parent orders before side effects', async () => {
    await service.shipLine('order-1', 'line-1', { quantity: 1 }, { actorName: 'Admin' });

    const statements = harness.calls.batchedStatements;
    expect(statements[0].sql).toContain('UPDATE order_lines');
    expect(statements[0].sql).toContain('archived_at IS NULL');
    expect(statements[1].sql).toContain('json_extract');
    expect(
      statements.findIndex((statement) => statement.sql.includes('INSERT INTO inventory_ledger'))
    ).toBeGreaterThan(1);
  });

  it('rejects shipping unreserved quantity when all physical stock is hard-allocated to other order lines', async () => {
    harness = createDbHarness({
      orderLineRow: {
        order_id: 'order-1',
        order_no: 'SO-1',
        salesperson_id: 'sales-1',
        order_status: 'shipping',
        line_id: 'line-1',
        product_id: 'prod-1',
        variant_id: 'var-1',
        ordered_qty: 2,
        procured_qty: 2,
        received_qty: 2,
        reserved_qty: 0,
        shipped_qty: 0,
        cancelled_qty: 0,
        display_status: 'ready',
      },
      inventoryBalanceRow: {
        variant_id: 'var-1',
        on_hand: 10,
        reserved: 10,
        available: 0,
      },
      otherActiveAllocationsQty: 10,
    });
    service = new OrderLineFulfillmentService(harness.db, {
      allocationRepo: harness.allocationRepo,
      inventoryService: harness.inventoryService,
      domainOutboxRepo: harness.domainOutboxRepo,
      now: () => 1710000000000,
    });

    await expect(
      service.shipLine('order-1', 'line-1', { quantity: 1 }, { actorName: 'Admin' })
    ).rejects.toThrow(/available stock/i);

    expect(harness.db.batch).not.toHaveBeenCalled();
  });

  it('only releases line allocations consumed by the shipped quantity and respects other hard allocations', async () => {
    harness = createDbHarness({
      orderLineRow: {
        order_id: 'order-1',
        order_no: 'SO-1',
        salesperson_id: 'sales-1',
        order_status: 'shipping',
        line_id: 'line-1',
        product_id: 'prod-1',
        variant_id: 'var-1',
        ordered_qty: 4,
        procured_qty: 4,
        received_qty: 4,
        reserved_qty: 2,
        shipped_qty: 0,
        cancelled_qty: 0,
        display_status: 'ready',
      },
      inventoryBalanceRow: {
        variant_id: 'var-1',
        on_hand: 10,
        reserved: 10,
        available: 0,
      },
      otherActiveAllocationsQty: 8,
      activeAllocations: [{ id: 'alloc-1', allocated_qty: 2, released_qty: 0, status: 'active' }],
      orderLineReservationRow: {
        order_line_id: 'line-1',
        order_id: 'order-1',
        variant_id: 'var-1',
        held_qty: 2,
        version: 1,
      },
    });
    service = new OrderLineFulfillmentService(harness.db, {
      allocationRepo: harness.allocationRepo,
      inventoryService: harness.inventoryService,
      domainOutboxRepo: harness.domainOutboxRepo,
      now: () => 1710000000000,
    });

    await expect(
      service.shipLine('order-1', 'line-1', { quantity: 3 }, { actorName: 'Admin' })
    ).rejects.toThrow(/available stock/i);

    expect(harness.db.batch).not.toHaveBeenCalled();

    const shipResult = await service.shipLine(
      'order-1',
      'line-1',
      { quantity: 2 },
      { actorName: 'Admin' }
    );

    expect(shipResult.inventory).toEqual({
      variant_id: 'var-1',
      on_hand: 8,
      reserved: 8,
      available: 0,
    });
    expect(harness.calls.allocationReleases).toEqual([
      expect.objectContaining({ allocationId: 'alloc-1', quantity: 2 }),
    ]);
    const releaseLedger = harness.calls.batchedStatements.find(
      (statement) =>
        statement.sql.includes('INSERT INTO inventory_ledger') &&
        statement.params.includes('inventory_released')
    );
    expect(releaseLedger).toBeUndefined();
  });

  it('rejects returns without a valid reason code', async () => {
    await expect(
      service.returnLine('order-1', 'line-1', { quantity: 1, reason: '' }, { actorName: 'Admin' })
    ).rejects.toThrow(/valid return reason/i);

    await expect(
      service.returnLine(
        'order-1',
        'line-1',
        { quantity: 1, reason: 'bad_code' },
        { actorName: 'Admin' }
      )
    ).rejects.toThrow(/valid return reason/i);
  });

  it('rejects line commands that exceed remaining, reserved, or available quantities', async () => {
    await expect(
      service.reserveLine('order-1', 'line-1', { quantity: 10 }, { actorName: 'Admin' })
    ).rejects.toBeInstanceOf(BadRequestError);

    harness = createDbHarness({
      orderLineRow: {
        order_id: 'order-1',
        order_no: 'SO-1',
        salesperson_id: 'sales-1',
        order_status: 'shipping',
        line_id: 'line-1',
        product_id: 'prod-1',
        variant_id: 'var-1',
        ordered_qty: 8,
        procured_qty: 8,
        received_qty: 8,
        reserved_qty: 2,
        shipped_qty: 1,
        cancelled_qty: 0,
        display_status: 'ready',
      },
      inventoryBalanceRow: {
        variant_id: 'var-1',
        on_hand: 8,
        reserved: 2,
        available: 6,
      },
      activeAllocations: [{ id: 'alloc-1', allocated_qty: 2, released_qty: 0, status: 'active' }],
    });
    service = new OrderLineFulfillmentService(harness.db, {
      allocationRepo: harness.allocationRepo,
      inventoryService: harness.inventoryService,
      domainOutboxRepo: harness.domainOutboxRepo,
      now: () => 1710000000000,
    });

    await expect(
      service.releaseLine('order-1', 'line-1', { quantity: 3 }, { actorName: 'Admin' })
    ).rejects.toBeInstanceOf(BadRequestError);

    await expect(
      service.shipLine('order-1', 'line-1', { quantity: 8 }, { actorName: 'Admin' })
    ).rejects.toBeInstanceOf(BadRequestError);

    harness = createDbHarness();
    service = new OrderLineFulfillmentService(harness.db, {
      allocationRepo: harness.allocationRepo,
      inventoryService: harness.inventoryService,
      domainOutboxRepo: harness.domainOutboxRepo,
      now: () => 1710000000000,
    });

    await expect(
      service.unshipLine('order-1', 'line-1', { quantity: 3 }, { actorName: 'Admin' })
    ).rejects.toBeInstanceOf(BadRequestError);
  });

  describe('SQLite-backed P0/P1 concurrency & formula regressions', () => {
    async function createSqliteD1() {
      const { DatabaseSync } = await import('node:sqlite');
      const sqlite = new DatabaseSync(':memory:');
      sqlite.exec(`
        CREATE TABLE orders (
          id TEXT PRIMARY KEY,
          order_no TEXT NOT NULL,
          salesperson_id TEXT,
          status TEXT NOT NULL,
          delivery_status TEXT DEFAULT 'pending',
          delivered_at INTEGER,
          archived_at INTEGER,
          updated_at INTEGER
        );
        CREATE TABLE order_lines (
          id TEXT PRIMARY KEY,
          order_id TEXT NOT NULL,
          product_id TEXT,
          variant_id TEXT,
          ordered_qty INTEGER NOT NULL DEFAULT 0,
          procured_qty INTEGER NOT NULL DEFAULT 0,
          received_qty INTEGER NOT NULL DEFAULT 0,
          reserved_qty INTEGER NOT NULL DEFAULT 0,
          shipped_qty INTEGER NOT NULL DEFAULT 0,
          cancelled_qty INTEGER NOT NULL DEFAULT 0,
          display_status TEXT NOT NULL DEFAULT 'open',
          updated_at INTEGER
        );
        CREATE TABLE inventory_balances (
          variant_id TEXT PRIMARY KEY,
          on_hand INTEGER NOT NULL DEFAULT 0,
          reserved INTEGER NOT NULL DEFAULT 0,
          available INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER
        );
        CREATE TABLE order_line_allocations (
          id TEXT PRIMARY KEY,
          order_line_id TEXT NOT NULL,
          variant_id TEXT NOT NULL,
          inventory_event_id TEXT,
          allocated_qty INTEGER NOT NULL DEFAULT 0,
          released_qty INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'active',
          allocated_at INTEGER,
          released_at INTEGER,
          created_at INTEGER,
          updated_at INTEGER
        );
        CREATE TABLE order_returns (
          id TEXT PRIMARY KEY,
          order_id TEXT NOT NULL,
          order_line_id TEXT NOT NULL,
          variant_id TEXT,
          quantity INTEGER NOT NULL,
          status TEXT NOT NULL DEFAULT 'restocked',
          reason TEXT,
          note TEXT,
          created_by TEXT,
          created_at INTEGER,
          updated_at INTEGER
        );
        CREATE TABLE order_shipments (
          id TEXT PRIMARY KEY,
          order_id TEXT NOT NULL,
          order_line_id TEXT NOT NULL,
          variant_id TEXT,
          action_type TEXT NOT NULL,
          quantity INTEGER NOT NULL,
          actor_name TEXT,
          note TEXT,
          created_at INTEGER
        );
        CREATE TABLE product_variants (
          id TEXT PRIMARY KEY,
          stock_quantity INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER
        );
        CREATE TABLE inventory_ledger (
          id TEXT PRIMARY KEY,
          variant_id TEXT NOT NULL,
          event_type TEXT NOT NULL,
          quantity_delta INTEGER NOT NULL,
          reference_type TEXT,
          reference_id TEXT,
          occurred_at INTEGER,
          metadata TEXT,
          created_at INTEGER
        );
        CREATE TABLE inventory_events (
          id TEXT PRIMARY KEY,
          variant_id TEXT NOT NULL,
          order_line_id TEXT,
          purchase_receipt_id TEXT,
          event_type TEXT NOT NULL,
          quantity_delta INTEGER NOT NULL,
          source_type TEXT,
          source_id TEXT,
          metadata TEXT,
          occurred_at INTEGER,
          created_at INTEGER
        );
        CREATE TABLE domain_outbox (
          id TEXT PRIMARY KEY,
          command_id TEXT,
          sequence_in_command INTEGER,
          event_type TEXT,
          event_version INTEGER,
          aggregate_type TEXT,
          aggregate_id TEXT,
          correlation_id TEXT,
          causation_id TEXT,
          idempotency_key TEXT,
          payload_json TEXT,
          occurred_at INTEGER,
          created_at INTEGER
        );
        CREATE TABLE outbox_consumer_jobs (
          id TEXT PRIMARY KEY,
          consumer_name TEXT,
          event_id TEXT,
          status TEXT,
          attempt_count INTEGER,
          available_at INTEGER,
          leased_by TEXT,
          leased_until INTEGER,
          last_error TEXT,
          processed_at INTEGER,
          created_at INTEGER,
          updated_at INTEGER
        );
      `);

      const db = {
        prepare(sql) {
          const stmt = {
            sql,
            params: [],
            bind(...params) {
              stmt.params = params;
              return stmt;
            },
            async first() {
              const row = sqlite.prepare(sql).get(...stmt.params);
              return row ?? null;
            },
            async all() {
              const results = sqlite.prepare(sql).all(...stmt.params);
              return { results };
            },
            async run() {
              const info = sqlite.prepare(sql).run(...stmt.params);
              return { meta: { changes: Number(info.changes || 0) } };
            },
          };
          return stmt;
        },
        async batch(statements = []) {
          sqlite.exec('BEGIN IMMEDIATE');
          try {
            const results = [];
            for (const s of statements) {
              const trimmed = s.sql.trim().toUpperCase();
              if (trimmed.startsWith('SELECT')) {
                const rows = sqlite.prepare(s.sql).all(...s.params);
                results.push({ results: rows, meta: { changes: 0 } });
              } else {
                const info = sqlite.prepare(s.sql).run(...s.params);
                results.push({ meta: { changes: Number(info.changes || 0) } });
              }
            }
            sqlite.exec('COMMIT');
            return results;
          } catch (err) {
            try {
              sqlite.exec('ROLLBACK');
            } catch {
              // ignore rollback error
            }
            throw err;
          }
        },
      };
      return { sqlite, db };
    }

    it('P0: prevents repeated reserveLine calls on the same line from overselling available stock', async () => {
      const { sqlite, db } = await createSqliteD1();
      sqlite.exec(`
        INSERT INTO orders (id, order_no, status, delivery_status, archived_at, updated_at)
        VALUES ('o-1', 'SO-1', 'confirmed', 'pending', NULL, 1000);
        INSERT INTO order_lines (id, order_id, product_id, variant_id, ordered_qty, procured_qty, received_qty, reserved_qty, shipped_qty, cancelled_qty, display_status, updated_at)
        VALUES ('l-1', 'o-1', 'p-1', 'v-1', 100, 0, 0, 0, 0, 0, 'open', 1000);
        INSERT INTO inventory_balances (variant_id, on_hand, reserved, available, updated_at)
        VALUES ('v-1', 5, 0, 5, 1000);
      `);

      const realService = new OrderLineFulfillmentService(db, {
        now: () => 2000,
        productProjectionRefreshService: { refreshByVariantIds: vi.fn(async () => {}) },
        variantDemandProjectionRefreshService: { refreshByVariantIds: vi.fn(async () => {}) },
      });

      await realService.reserveLine('o-1', 'l-1', { quantity: 5 }, { actorName: 'Admin' });
      const afterFirst = sqlite
        .prepare("SELECT SUM(allocated_qty - released_qty) AS total FROM order_line_allocations WHERE variant_id = 'v-1' AND status = 'active'")
        .get();
      expect(afterFirst.total).toBe(5);

      await expect(
        realService.reserveLine('o-1', 'l-1', { quantity: 5 }, { actorName: 'Admin' })
      ).rejects.toMatchObject({ statusCode: 409 });

      const afterSecond = sqlite
        .prepare("SELECT SUM(allocated_qty - released_qty) AS total FROM order_line_allocations WHERE variant_id = 'v-1' AND status = 'active'")
        .get();
      const lineAfter = sqlite.prepare("SELECT reserved_qty FROM order_lines WHERE id = 'l-1'").get();
      expect(afterSecond.total).toBe(5);
      expect(lineAfter.reserved_qty).toBe(5);
      sqlite.close();
    });

    it('P0/P1-3: falls back to product_variants.stock_quantity and initializes inventory_balances when balance row is absent, while rejecting over-physical reserve', async () => {
      const { sqlite, db } = await createSqliteD1();
      sqlite.exec(`
        INSERT INTO product_variants (id, stock_quantity, updated_at)
        VALUES ('v-no-bal', 4, 1000);
        INSERT INTO orders (id, order_no, status, delivery_status, archived_at, updated_at)
        VALUES ('o-2', 'SO-2', 'confirmed', 'pending', NULL, 1000);
        INSERT INTO order_lines (id, order_id, product_id, variant_id, ordered_qty, procured_qty, received_qty, reserved_qty, shipped_qty, cancelled_qty, display_status, updated_at)
        VALUES ('l-2', 'o-2', 'p-1', 'v-no-bal', 5, 5, 4, 0, 0, 0, 'ready', 1000);
      `);

      const realService = new OrderLineFulfillmentService(db, {
        now: () => 2000,
        productProjectionRefreshService: { refreshByVariantIds: vi.fn(async () => {}) },
        variantDemandProjectionRefreshService: { refreshByVariantIds: vi.fn(async () => {}) },
      });

      await realService.reserveLine('o-2', 'l-2', { quantity: 3 }, { actorName: 'Admin' });
      await realService.reserveLine('o-2', 'l-2', { quantity: 1 }, { actorName: 'Admin' });
      const lineAfter = sqlite.prepare("SELECT reserved_qty FROM order_lines WHERE id = 'l-2'").get();
      expect(lineAfter.reserved_qty).toBe(4);
      const balAfter = sqlite.prepare("SELECT on_hand FROM inventory_balances WHERE variant_id = 'v-no-bal'").get();
      expect(balAfter.on_hand).toBe(4);
      // 超过真实物理库存（4）即使 ordered_qty=5 也必须拒绝
      await expect(
        realService.reserveLine('o-2', 'l-2', { quantity: 1 }, { actorName: 'Admin' })
      ).rejects.toMatchObject({ statusCode: 409 });
      sqlite.close();
    });

    it('P0: cancelReturn rolls delivery_status back to delivered and blocks concurrent double stock deduction', async () => {
      const { sqlite, db } = await createSqliteD1();
      sqlite.exec(`
        INSERT INTO orders (id, order_no, status, delivery_status, delivered_at, archived_at, updated_at)
        VALUES ('o-3', 'SO-3', 'fulfilled', 'returned', 950, NULL, 1000);
        INSERT INTO order_lines (id, order_id, product_id, variant_id, ordered_qty, procured_qty, received_qty, reserved_qty, shipped_qty, cancelled_qty, display_status, updated_at)
        VALUES ('l-3', 'o-3', 'p-1', 'v-3', 2, 2, 2, 0, 2, 0, 'completed', 1000);
        INSERT INTO product_variants (id, stock_quantity, updated_at) VALUES ('v-3', 10, 1000);
        INSERT INTO inventory_balances (variant_id, on_hand, reserved, available, updated_at)
        VALUES ('v-3', 10, 0, 10, 1000);
        INSERT INTO order_returns (id, order_id, order_line_id, variant_id, quantity, status, reason, note, created_by, created_at, updated_at)
        VALUES ('ret-1', 'o-3', 'l-3', 'v-3', 2, 'restocked', 'damage', '', 'Admin', 1000, 1000);
      `);

      const stockDeductionSpy = vi.fn(async ({ variantId, quantityDelta }) => ({
        statements: [
          db
            .prepare('UPDATE inventory_balances SET on_hand = on_hand + ? WHERE variant_id = ?')
            .bind(quantityDelta, variantId),
        ],
      }));

      const realService = new OrderLineFulfillmentService(db, {
        now: () => 2000,
        inventoryService: { buildMutationStatements: stockDeductionSpy },
        productProjectionRefreshService: { refreshByVariantIds: vi.fn(async () => {}) },
        variantDemandProjectionRefreshService: { refreshByVariantIds: vi.fn(async () => {}) },
      });

      // Capture pre-check snapshot for a concurrent second cancelReturn by running two overlapping calls
      const firstResult = await realService.cancelReturn('o-3', 'l-3', 'ret-1', { actorName: 'Admin' });
      expect(firstResult.action).toBe('return_cancel');

      const orderAfter = sqlite.prepare("SELECT delivery_status FROM orders WHERE id = 'o-3'").get();
      const balAfter = sqlite.prepare("SELECT on_hand FROM inventory_balances WHERE variant_id = 'v-3'").get();
      const retAfter = sqlite.prepare("SELECT status FROM order_returns WHERE id = 'ret-1'").get();
      expect(orderAfter.delivery_status).toBe('delivered');
      expect(balAfter.on_hand).toBe(8);
      expect(retAfter.status).toBe('cancelled');

      // Simulate a stale concurrent batch that had already passed pre-check while return was still 'restocked'
      const staleService = new OrderLineFulfillmentService(
        {
          prepare: (sql) => {
            if (sql.includes('FROM order_returns') && sql.includes('WHERE id = ?')) {
              return {
                bind: () => ({
                  first: async () => ({
                    id: 'ret-1',
                    order_id: 'o-3',
                    order_line_id: 'l-3',
                    variant_id: 'v-3',
                    quantity: 2,
                    status: 'restocked',
                  }),
                }),
              };
            }
            if (sql.includes('FROM orders o') && sql.includes('JOIN order_lines ol')) {
              return {
                bind: () => ({
                  first: async () => ({
                    order_id: 'o-3',
                    order_no: 'SO-3',
                    salesperson_id: null,
                    order_status: 'fulfilled',
                    delivery_status: 'delivered',
                    line_id: 'l-3',
                    product_id: 'p-1',
                    variant_id: 'v-3',
                    ordered_qty: 2,
                    procured_qty: 2,
                    received_qty: 2,
                    reserved_qty: 0,
                    shipped_qty: 2,
                    cancelled_qty: 0,
                    display_status: 'completed',
                  }),
                }),
              };
            }
            return db.prepare(sql);
          },
          batch: (stmts) => db.batch(stmts),
        },
        {
          now: () => 3000,
          inventoryService: { buildMutationStatements: stockDeductionSpy },
          productProjectionRefreshService: { refreshByVariantIds: vi.fn(async () => {}) },
          variantDemandProjectionRefreshService: { refreshByVariantIds: vi.fn(async () => {}) },
        }
      );

      await expect(
        staleService.cancelReturn('o-3', 'l-3', 'ret-1', { actorName: 'Admin' })
      ).rejects.toMatchObject({ statusCode: 409 });

      const balFinal = sqlite.prepare("SELECT on_hand FROM inventory_balances WHERE variant_id = 'v-3'").get();
      expect(balFinal.on_hand).toBe(8);
      sqlite.close();
    });

    it('P1: returnLine enforces line return cap atomically inside batch even under concurrent partially_returned state', async () => {
      const { sqlite, db } = await createSqliteD1();
      sqlite.exec(`
        INSERT INTO orders (id, order_no, status, delivery_status, archived_at, updated_at)
        VALUES ('o-4', 'SO-4', 'fulfilled', 'partially_returned', NULL, 1000);
        INSERT INTO order_lines (id, order_id, product_id, variant_id, ordered_qty, procured_qty, received_qty, reserved_qty, shipped_qty, cancelled_qty, display_status, updated_at)
        VALUES ('l-4', 'o-4', 'p-1', 'v-4', 4, 4, 4, 0, 4, 0, 'completed', 1000);
        INSERT INTO inventory_balances (variant_id, on_hand, reserved, available, updated_at)
        VALUES ('v-4', 0, 0, 0, 1000);
        INSERT INTO order_returns (id, order_id, order_line_id, variant_id, quantity, status, reason, note, created_by, created_at, updated_at)
        VALUES ('ret-init', 'o-4', 'l-4', 'v-4', 1, 'restocked', 'damage', '', 'Admin', 900, 900);
      `);

      const restockSpy = vi.fn(async ({ variantId, quantityDelta }) => ({
        statements: [
          db
            .prepare('UPDATE inventory_balances SET on_hand = on_hand + ? WHERE variant_id = ?')
            .bind(quantityDelta, variantId),
        ],
      }));

      // Request A returns 2 (total returned becomes 3 < 4, delivery_status remains 'partially_returned')
      const serviceA = new OrderLineFulfillmentService(db, {
        now: () => 2000,
        inventoryService: { buildMutationStatements: restockSpy },
        productProjectionRefreshService: { refreshByVariantIds: vi.fn(async () => {}) },
        variantDemandProjectionRefreshService: { refreshByVariantIds: vi.fn(async () => {}) },
      });
      await serviceA.returnLine('o-4', 'l-4', { quantity: 2, reason: 'damage' }, { actorName: 'Admin' });

      // Request B read stale returned_qty=1 before Request A committed; delivery_status is still 'partially_returned'
      const serviceB = new OrderLineFulfillmentService(
        {
          prepare: (sql) => {
            if (
              sql.trim().startsWith('SELECT') &&
              sql.includes('FROM order_returns') &&
              sql.includes('WHERE order_line_id = ?')
            ) {
              return { bind: () => ({ first: async () => ({ returned_qty: 1 }) }) };
            }
            if (sql.trim().startsWith('SELECT') && sql.includes('FROM order_lines ol') && sql.includes('LEFT JOIN (')) {
              return { bind: () => ({ first: async () => ({ shipped_qty: 4, returned_qty: 1 }) }) };
            }
            return db.prepare(sql);
          },
          batch: (stmts) => db.batch(stmts),
        },
        {
          now: () => 2001,
          inventoryService: { buildMutationStatements: restockSpy },
          productProjectionRefreshService: { refreshByVariantIds: vi.fn(async () => {}) },
          variantDemandProjectionRefreshService: { refreshByVariantIds: vi.fn(async () => {}) },
        }
      );

      // 3 + 2 > 4 => atomic INSERT..SELECT guard rejects with 409 and rolls back restock
      await expect(
        serviceB.returnLine('o-4', 'l-4', { quantity: 2, reason: 'damage' }, { actorName: 'Admin' })
      ).rejects.toMatchObject({ statusCode: 409 });

      const bal = sqlite.prepare("SELECT on_hand FROM inventory_balances WHERE variant_id = 'v-4'").get();
      const totalRet = sqlite
        .prepare("SELECT SUM(quantity) AS qty FROM order_returns WHERE order_line_id = 'l-4' AND status != 'cancelled'")
        .get();
      expect(bal.on_hand).toBe(2);
      expect(totalRet.qty).toBe(3);
      sqlite.close();
    });

    it('P1: guardActiveOrder blocks shipping on void/rejected orders while releaseLineAllocationsForTerminal still releases terminal allocations', async () => {
      const { sqlite, db } = await createSqliteD1();
      sqlite.exec(`
        INSERT INTO orders (id, order_no, status, delivery_status, archived_at, updated_at)
        VALUES ('o-5', 'SO-5', 'void', 'pending', NULL, 1000);
        INSERT INTO order_lines (id, order_id, product_id, variant_id, ordered_qty, procured_qty, received_qty, reserved_qty, shipped_qty, cancelled_qty, display_status, updated_at)
        VALUES ('l-5', 'o-5', 'p-1', 'v-5', 5, 5, 5, 2, 0, 0, 'ready', 1000);
        INSERT INTO inventory_balances (variant_id, on_hand, reserved, available, updated_at)
        VALUES ('v-5', 5, 0, 5, 1000);
        INSERT INTO order_line_allocations (id, order_line_id, variant_id, allocated_qty, released_qty, status, allocated_at, created_at, updated_at)
        VALUES ('alloc-5', 'l-5', 'v-5', 2, 0, 'active', 900, 900, 900);
      `);

      const realService = new OrderLineFulfillmentService(db, {
        now: () => 2000,
        inventoryService: { buildMutationStatements: vi.fn(async () => ({ statements: [] })) },
        productProjectionRefreshService: { refreshByVariantIds: vi.fn(async () => {}) },
        variantDemandProjectionRefreshService: { refreshByVariantIds: vi.fn(async () => {}) },
      });

      // shipLine against a void order must fail fast with 400 (and SQL guard rejects concurrent transitions with 409)
      await expect(
        realService.shipLine('o-5', 'l-5', { quantity: 1 }, { actorName: 'Admin' })
      ).rejects.toMatchObject({ statusCode: 400 });

      // Terminal cleanup must still release allocations on void orders
      const released = await realService.releaseAllLineReservations('o-5', { actorName: 'Admin' });
      expect(released).toHaveLength(1);
      expect(released[0].released).toBe(true);
      const allocAfter = sqlite.prepare("SELECT status, released_qty FROM order_line_allocations WHERE id = 'alloc-5'").get();
      expect(allocAfter.status).toBe('released');
      expect(allocAfter.released_qty).toBe(2);
      sqlite.close();
    });
  });
});
