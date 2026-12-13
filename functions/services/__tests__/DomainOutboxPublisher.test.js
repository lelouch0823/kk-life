import { describe, expect, it, vi } from 'vitest';

import { DomainOutboxPublisher, publishAndSchedulePoll } from '../DomainOutboxPublisher.js';

describe('DomainOutboxPublisher', () => {
  it('chunks large outbox publish batches into D1-safe sizes', async () => {
    const batchCalls = [];
    const uuid = vi.fn();
    let sequence = 0;
    uuid.mockImplementation(() => `uuid-${++sequence}`);

    const db = {
      prepare: vi.fn((sql) => {
        const statement = {
          sql,
          bind: vi.fn((...params) => {
            statement.params = params;
            return statement;
          }),
        };
        return statement;
      }),
      batch: vi.fn(async (statements = []) => {
        batchCalls.push(statements);
        return statements.map(() => ({ meta: { changes: 1 } }));
      }),
    };
    const publisher = new DomainOutboxPublisher(db, {
      uuid,
      now: () => 1710000000000,
    });

    const events = Array.from({ length: 205 }, (_, index) => ({
      event_type: 'purchase_order_status_changed',
      aggregate_type: 'purchase_order',
      aggregate_id: `po-${index + 1}`,
      payload: {
        purchase_order_id: `po-${index + 1}`,
        status: 'ordered',
      },
    }));

    const published = await publisher.publish(events);

    expect(published).toHaveLength(205);
    expect(db.batch).toHaveBeenCalledTimes(5);
    expect(Math.max(...batchCalls.map((statements) => statements.length))).toBeLessThanOrEqual(100);
  });

  it('rolls back previously inserted outbox events when a later publish chunk fails', async () => {
    const batchCalls = [];
    const uuid = vi.fn();
    let sequence = 0;
    uuid.mockImplementation(() => `uuid-${++sequence}`);

    const db = {
      prepare: vi.fn((sql) => {
        const statement = {
          sql,
          bind: vi.fn((...params) => {
            statement.params = params;
            return statement;
          }),
        };
        return statement;
      }),
      batch: vi.fn(async (statements = []) => {
        batchCalls.push(statements);
        if (batchCalls.length === 2) {
          throw new Error('second chunk failed');
        }
        return statements.map(() => ({ meta: { changes: 1 } }));
      }),
    };
    const publisher = new DomainOutboxPublisher(db, {
      uuid,
      now: () => 1710000000000,
    });

    const events = Array.from({ length: 60 }, (_, index) => ({
      event_type: 'purchase_order_created',
      aggregate_type: 'purchase_order',
      aggregate_id: `po-${index + 1}`,
      payload: {
        purchase_order_id: `po-${index + 1}`,
      },
    }));

    await expect(publisher.publish(events)).rejects.toThrow('second chunk failed');

    // 2 publish chunks + 1 rollback batch
    expect(db.batch).toHaveBeenCalledTimes(3);
    const rollbackStatements = batchCalls[2];
    // Rollback creates 2 statements per event (DELETE from outbox_consumer_jobs + DELETE from domain_outbox)
    expect(rollbackStatements).toHaveLength(100);
    // All rollback statements should be DELETE operations
    expect(
      rollbackStatements.every(
        (statement) =>
          statement.sql.includes('DELETE FROM domain_outbox') ||
          statement.sql.includes('DELETE FROM outbox_consumer_jobs')
      )
    ).toBe(true);
    // First pair of rollback statements targets uuid-2 with guarded pending/NOT EXISTS checks
    expect(rollbackStatements[0].sql).toContain("AND status = 'pending'");
    expect(rollbackStatements[0].params).toEqual(['uuid-2']);
    expect(rollbackStatements[1].sql).toContain('NOT EXISTS');
    expect(rollbackStatements[1].params).toEqual(['uuid-2', 'uuid-2']);
    // Last pair targets uuid-51
    expect(rollbackStatements[98].params).toEqual(['uuid-51']);
    expect(rollbackStatements[99].params).toEqual(['uuid-51', 'uuid-51']);
  });

  it('includes sequence_in_command in default idempotency_key to prevent same-command same-aggregate collisions', async () => {
    const uuid = vi.fn();
    let seq = 0;
    uuid.mockImplementation(() => `uuid-${++seq}`);
    const db = {
      prepare: vi.fn((sql) => {
        const statement = {
          sql,
          bind: vi.fn((...params) => {
            statement.params = params;
            return statement;
          }),
        };
        return statement;
      }),
      batch: vi.fn(async (statements = []) => statements.map(() => ({ meta: { changes: 1 } }))),
    };
    const publisher = new DomainOutboxPublisher(db, {
      uuid,
      now: () => 1710000000000,
    });

    const published = await publisher.publish(
      [
        {
          event_type: 'order_line_fulfillment_updated',
          aggregate_type: 'order',
          aggregate_id: 'order-1',
          payload: { order_line_id: 'line-1' },
        },
        {
          event_type: 'order_line_fulfillment_updated',
          aggregate_type: 'order',
          aggregate_id: 'order-1',
          payload: { order_line_id: 'line-2' },
        },
        {
          event_type: 'order_line_fulfillment_updated',
          aggregate_type: 'order',
          aggregate_id: 'order-1',
          idempotency_key: 'custom-explicit-key',
          payload: { order_line_id: 'line-3' },
        },
      ],
      { commandId: 'cmd-multi' }
    );

    expect(published[0].idempotency_key).toBe('cmd-multi:order_line_fulfillment_updated:order-1:1');
    expect(published[1].idempotency_key).toBe('cmd-multi:order_line_fulfillment_updated:order-1:2');
    expect(published[0].idempotency_key).not.toBe(published[1].idempotency_key);
    expect(published[2].idempotency_key).toBe('custom-explicit-key');
  });

  it('publishAndSchedulePoll tolerates throwing executionCtx getters in non-Workers environments', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const db = {
      prepare: vi.fn((sql) => {
        const statement = {
          sql,
          bind: vi.fn((...params) => {
            statement.params = params;
            return statement;
          }),
        };
        return statement;
      }),
      batch: vi.fn(async (statements = []) => statements.map(() => ({ meta: { changes: 1 } }))),
    };
    const c = {
      env: { DB: db },
      req: { url: 'https://kk.example.com/api/manage/orders' },
      get executionCtx() {
        throw new Error('This context has no ExecutionContext');
      },
    };

    try {
      const published = await publishAndSchedulePoll(c, {
        events: [
          {
            event_type: 'customer_created',
            aggregate_type: 'customer',
            aggregate_id: 'cust-1',
            payload: { customer_id: 'cust-1' },
          },
        ],
        commandId: 'cmd-safe-waituntil',
      });

      expect(published).toHaveLength(1);
    } finally {
      errorSpy.mockRestore();
    }
  });
});
