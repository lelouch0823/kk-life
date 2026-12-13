import { describe, expect, it, vi } from 'vitest';
import { NotificationRepository } from '../NotificationRepository.js';
import { createRealSqliteD1 } from '../../../test/helpers/real-sqlite-d1.js';

describe('NotificationRepository SOTA unread count & json_each store scoping (OUT-02)', () => {
  it('returns real unreadCount (> 0) for listForAdmin and listForSalesperson when unreadOnly=false', async () => {
    const db = createRealSqliteD1({ applyMigrations: true, foreignKeys: true });
    try {
      const now = 1740000000000;
      await db.batch([
        db
          .prepare(
            `INSERT INTO salespersons (id, name, store, password_hash, access_token, created_at, updated_at)
             VALUES ('sp-1', 'Alice', 'Store A', 'hash-1', 'tok-sp-1', ?, ?)`
          )
          .bind(now, now),
        db
          .prepare(
            `INSERT INTO notifications (id, type, title, content, receiver, is_read, created_at)
             VALUES ('n-admin-unread-1', 'system', 'U1', 'body', 'admin', 0, ?)`
          )
          .bind(now),
        db
          .prepare(
            `INSERT INTO notifications (id, type, title, content, receiver, is_read, created_at)
             VALUES ('n-admin-unread-2', 'system', 'U2', 'body', 'admin', 0, ?)`
          )
          .bind(now + 1),
        db
          .prepare(
            `INSERT INTO notifications (id, type, title, content, receiver, is_read, created_at)
             VALUES ('n-admin-read-1', 'system', 'R1', 'body', 'admin', 1, ?)`
          )
          .bind(now + 2),
        db
          .prepare(
            `INSERT INTO notifications (id, type, title, content, receiver, salesperson_id, is_read, created_at)
             VALUES ('n-sp-unread-1', 'order', 'SU1', 'body', 'sales', 'sp-1', 0, ?)`
          )
          .bind(now + 3),
        db
          .prepare(
            `INSERT INTO notifications (id, type, title, content, receiver, salesperson_id, is_read, created_at)
             VALUES ('n-sp-read-1', 'order', 'SR1', 'body', 'sales', 'sp-1', 1, ?)`
          )
          .bind(now + 4),
      ]);

      const repo = new NotificationRepository(db);

      // 默认 unreadOnly=false（前端 useNotifications.ts 默认参数）必须返回真实未读数
      const adminDefault = await repo.listForAdmin({ unreadOnly: false, limit: 20 });
      expect(adminDefault.list).toHaveLength(3);
      expect(adminDefault.unreadCount).toBe(2);

      const salesDefault = await repo.listForSalesperson('sp-1', { unreadOnly: false, limit: 20 });
      expect(salesDefault.list).toHaveLength(2);
      expect(salesDefault.unreadCount).toBe(1);
    } finally {
      db.close();
    }
  });

  it('supports > 80 storeIds via json_each(?) without truncating stores past index 80', async () => {
    const db = createRealSqliteD1({ applyMigrations: true, foreignKeys: true });
    try {
      const now = 1740000000000;
      const storeIds = Array.from({ length: 105 }, (_, i) => `store-${String(i + 1).padStart(3, '0')}`);

      await db.batch([
        db
          .prepare(
            `INSERT INTO salespersons (id, name, store, password_hash, access_token, created_at, updated_at)
             VALUES ('sp-105', 'Bob', 'Store 105', 'hash-105', 'tok-sp-105', ?, ?)`
          )
          .bind(now, now),
        db
          .prepare(
            `INSERT INTO stores (id, name, code, created_at, updated_at)
             VALUES ('store-105', 'Store 105', 'ST105', ?, ?)`
          )
          .bind(now, now),
        db
          .prepare(
            `INSERT INTO orders (id, order_no, salesperson_id, store_id, original_data, current_data, status, created_at, updated_at)
             VALUES ('ord-105', 'SO-105', 'sp-105', 'store-105', '{}', '{}', 'pending', ?, ?)`
          )
          .bind(now, now),
        db
          .prepare(
            `INSERT INTO notifications (id, type, title, content, receiver, order_id, is_read, created_at)
             VALUES ('n-store-105', 'order', 'Store 105 Order', 'body', 'admin', 'ord-105', 0, ?)`
          )
          .bind(now),
      ]);

      const repo = new NotificationRepository(db);
      const res = await repo.listForAdmin({ unreadOnly: false, limit: 20, storeIds });
      expect(res.list.map((n) => n.id)).toContain('n-store-105');
      expect(res.unreadCount).toBe(1);

      const poll = await repo.pollForAdmin({ storeIds });
      expect(poll.unreadCount).toBe(1);
      expect(poll.latestId).toBe('n-store-105');
    } finally {
      db.close();
    }
  });

  it('propagates unexpected D1 errors from unread count queries instead of returning 0 silently', async () => {
    const failingResult = {
      first: vi.fn(async () => {
        throw new Error('D1_INTERNAL_IO_ERROR');
      }),
      all: vi.fn(async () => {
        throw new Error('D1_INTERNAL_IO_ERROR');
      }),
    };
    const brokenDb = {
      prepare: vi.fn(() => ({
        ...failingResult,
        bind: vi.fn(() => failingResult),
      })),
    };
    const repo = new NotificationRepository(brokenDb);

    await expect(repo.countUnreadForAdmin()).rejects.toThrow('D1_INTERNAL_IO_ERROR');
    await expect(repo.countUnreadForSalesperson('sp-1')).rejects.toThrow('D1_INTERNAL_IO_ERROR');
  });
});
