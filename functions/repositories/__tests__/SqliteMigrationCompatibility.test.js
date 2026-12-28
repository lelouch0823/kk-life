import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function readMigration(name) {
  return readFileSync(path.resolve(process.cwd(), `migrations/${name}`), 'utf8');
}

describe('sqlite migration compatibility', () => {
  it('uses a disambiguating WHERE clause before UPSERT in 0073 order payload sidecar backfill', () => {
    const sql = readMigration('0073_order_payload_sidecar.sql');

    expect(sql).toContain('FROM orders');
    expect(sql).toContain('ON CONFLICT(order_id) DO UPDATE SET');
    expect(sql).toMatch(
      /FROM orders\s+WHERE\s+(?:1|true)\s+ON CONFLICT\(order_id\)\s+DO UPDATE SET/i
    );
  });

  it('backfills order_files from main image or first bound line image only for orders without uploaded files', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE orders (
        id TEXT PRIMARY KEY,
        main_image_id TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE order_lines (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL,
        snapshot_image TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE order_files (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL,
        file_id TEXT NOT NULL,
        section TEXT DEFAULT 'product',
        sort_order INTEGER DEFAULT 0,
        added_at INTEGER NOT NULL,
        UNIQUE(order_id, file_id)
      );
      INSERT INTO orders VALUES
        ('ord-bound', 'img-main', 100),
        ('ord-main-only', 'img-legacy', 200),
        ('ord-line-only', NULL, 250),
        ('ord-uploaded', 'img-uploaded', 300);
      INSERT INTO order_lines VALUES
        ('line-1', 'ord-bound', 'img-main', 10),
        ('line-2', 'ord-bound', 'img-second', 20),
        ('line-3', 'ord-line-only', 'img-line-only', 25),
        ('line-4', 'ord-uploaded', 'img-line-uploaded', 30);
      INSERT INTO order_files VALUES
        ('of-1', 'ord-uploaded', 'img-uploaded', 'product', 0, 300);
    `);

    db.exec(readMigration('0131_backfill_order_files_from_bound_images.sql'));

    const rows = db
      .prepare(
        'SELECT order_id, file_id, sort_order FROM order_files ORDER BY order_id, sort_order, file_id'
      )
      .all()
      .map((row) => ({ ...row }));

    expect(rows).toEqual([
      { order_id: 'ord-bound', file_id: 'img-main', sort_order: 0 },
      { order_id: 'ord-line-only', file_id: 'img-line-only', sort_order: 0 },
      { order_id: 'ord-main-only', file_id: 'img-legacy', sort_order: 0 },
      { order_id: 'ord-uploaded', file_id: 'img-uploaded', sort_order: 0 },
    ]);
    db.close();
  });
});
