// @vitest-environment node
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createRealSqliteD1 } from '../../../../test/helpers/real-sqlite-d1.js';
import { preorderVisualTriageOutboxEvent } from '../preorder-visual-triage-consumer.js';
import { PreorderVisualTriageService } from '../../PreorderVisualTriageService.js';

let db;

beforeAll(() => {
  db = createRealSqliteD1({ applyMigrations: true, foreignKeys: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => {
  db.close?.();
});

describe('preorderVisualTriageOutboxEvent consumer wrapper', () => {
  it('passes runtime context and event to processOutboxEvent (including result_id)', async () => {
    const spy = vi
      .spyOn(PreorderVisualTriageService.prototype, 'processOutboxEvent')
      .mockResolvedValueOnce({ skipped: false, processed: 1, updated: 1 });
    const event = {
      id: 'e1',
      payload_json: JSON.stringify({ orderId: 'o1', result_id: 'r1' }),
    };
    const res = await preorderVisualTriageOutboxEvent({ db, env: { DB: db }, event });
    expect(res.updated).toBe(1);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0].event).toEqual(event);
    expect(spy.mock.calls[0][0].env).toMatchObject({ DB: db });
  });

  it('resolves order from aggregate_id and runs a real SQLite degradation-to-ready pipeline when result_id is absent', async () => {
    const nowMs = Date.now();
    await db
      .prepare(
        "INSERT INTO stores (id, code, name, is_active, created_at, updated_at) VALUES ('st-cw', 'CW', '消费门店', 1, ?, ?)"
      )
      .bind(nowMs, nowMs)
      .run();
    await db
      .prepare(
        "INSERT INTO salespersons (id, name, password_hash, access_token, store_id, store, is_active, created_at, updated_at) VALUES ('sp-cw', '销售CW', 'h', 'tok-cw', 'st-cw', '消费门店', 1, ?, ?)"
      )
      .bind(nowMs, nowMs)
      .run();
    await db
      .prepare(
        "INSERT INTO files (id, name, size, mime_type, storage_key, created_at, is_deleted) VALUES ('file-cw', 'a.jpg', 10, 'image/jpeg', 'files/a-cw.jpg', ?, 0)"
      )
      .bind(nowMs)
      .run();
    await db
      .prepare(
        "INSERT INTO orders (id, order_no, salesperson_id, original_data, current_data, status, store_id, created_at, updated_at) VALUES ('ord-cw', 'NO-CW', 'sp-cw', '{}', '{}', 'pending', 'st-cw', ?, ?)"
      )
      .bind(nowMs, nowMs)
      .run();
    await db
      .prepare(
        "INSERT INTO order_lines (id, order_id, snapshot_name, ordered_qty, snapshot_image, display_status, created_at, updated_at) VALUES ('ol-cw', 'ord-cw', '无标行', 2, 'file-cw', 'unprocured', ?, ?)"
      )
      .bind(nowMs, nowMs)
      .run();
    await db
      .prepare(
        "INSERT INTO preorder_visual_triage_results (id, order_id, order_line_id, image_file_id, status, created_at, updated_at) VALUES ('tri-cw', 'ord-cw', 'ol-cw', 'file-cw', 'pending', ?, ?)"
      )
      .bind(nowMs, nowMs)
      .run();

    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
    const env = {
      DB: db,
      R2_BUCKET: {
        get: async (key) =>
          key === 'files/a-cw.jpg'
            ? { size: bytes.byteLength, arrayBuffer: async () => bytes.buffer }
            : null,
      },
    };
    const res = await preorderVisualTriageOutboxEvent({
      db,
      env,
      event: {
        id: 'evt-cw-real',
        aggregate_type: 'order',
        aggregate_id: 'ord-cw',
        payload_json: JSON.stringify({}),
      },
    });
    expect(res.skipped).toBe(false);
    const row = await db
      .prepare('SELECT status, recommended_action FROM preorder_visual_triage_results WHERE id = ?')
      .bind('tri-cw')
      .first();
    expect(row.status).toBe('ready');
    expect(row.recommended_action).toBe('new_sourcing');
  });

  it('propagates D1 persistence errors so Outbox can markFailed and retry', async () => {
    vi.spyOn(PreorderVisualTriageService.prototype, 'processOutboxEvent').mockRejectedValueOnce(
      new Error('D1 database is locked')
    );
    await expect(
      preorderVisualTriageOutboxEvent({
        db,
        env: { DB: db },
        event: { id: 'e-fail', aggregate_type: 'order', aggregate_id: 'ord-cw' },
      })
    ).rejects.toThrow('D1 database is locked');
  });
});
