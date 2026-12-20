import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { PaymentRepository } from '../PaymentRepository.js';
import { ConflictError } from '../../lib/hono/errors.js';

function wrapNodeSqliteAsD1(sqlite) {
  return {
    prepare(sql) {
      const stmt = sqlite.prepare(sql);
      const makeBound = (args = []) => ({
        bind: (...nextArgs) => makeBound(nextArgs),
        first: async () => stmt.get(...args) ?? null,
        all: async () => ({ results: stmt.all(...args) }),
        run: async () => {
          const info = stmt.run(...args);
          return { success: true, meta: { changes: Number(info.changes || 0) } };
        },
      });
      return makeBound();
    },
  };
}

function createStatement(result = {}) {
  const statement = {
    bind: vi.fn(() => statement),
    first: vi.fn(async () => result),
    all: vi.fn(async () => ({ results: [] })),
  };
  return statement;
}

describe('PaymentRepository receivable amounts', () => {
  it('creates payments with an active-order and remaining-balance guard in the insert statement', async () => {
    const run = vi.fn(async () => ({ meta: { changes: 1 } }));
    const statement = {
      bind: vi.fn(() => ({ run })),
    };
    const db = { prepare: vi.fn(() => statement) };
    const repo = new PaymentRepository(db);

    const payment = await repo.createIfWithinRemaining({
      orderId: 'order-1',
      amount: 80,
      method: 'bank',
      referenceNo: 'R-1',
      notes: 'partial',
      createdBy: 'admin-1',
    });

    const sql = db.prepare.mock.calls[0][0];
    expect(sql).toContain('INSERT INTO payments');
    expect(sql).toContain('SELECT');
    expect(sql).toContain('orders');
    expect(sql).toContain('archived_at IS NULL');
    expect(sql).toContain("status NOT IN ('void', 'rejected')");
    // B9：净额（ordered - cancelled）× 单价快照（unit_price 回退当前售价）
    expect(sql).toContain('COALESCE(ol.unit_price, pv.price, 0)');
    expect(sql).toContain('ol.cancelled_qty');
    // B10：浮点边界舍入到 2 位小数后再比较，杜绝 1 分级漂移误判
    expect(sql).toContain('HAVING ROUND(COALESCE(SUM(p.amount), 0) + ?, 2) <= ROUND(order_amounts.total_amount, 2)');
    expect(sql).toContain('order_amounts.total_amount');
    expect(statement.bind).toHaveBeenCalledWith(
      expect.any(String),
      'order-1',
      80,
      'bank',
      'R-1',
      'partial',
      expect.any(Number),
      'admin-1',
      'order-1',
      80
    );
    expect(payment).toEqual(
      expect.objectContaining({
        orderId: 'order-1',
        amount: 80,
        method: 'bank',
        referenceNo: 'R-1',
        notes: 'partial',
        createdBy: 'admin-1',
      })
    );
  });

  it('returns null when the guarded payment insert writes no row', async () => {
    const run = vi.fn(async () => ({ meta: { changes: 0 } }));
    const db = {
      prepare: vi.fn(() => ({
        bind: vi.fn(() => ({ run })),
      })),
    };
    const repo = new PaymentRepository(db);

    await expect(
      repo.createIfWithinRemaining({
        orderId: 'order-1',
        amount: 120,
      })
    ).resolves.toBeNull();
  });

  it('calculates order amount from order lines and variant prices', async () => {
    const statement = createStatement({ total: 240 });
    const db = { prepare: vi.fn(() => statement) };
    const repo = new PaymentRepository(db);

    await expect(repo.getOrderAmount('order-1')).resolves.toBe(240);

    const sql = db.prepare.mock.calls[0][0];
    expect(sql).toContain('FROM order_lines');
    expect(sql).toContain('product_variants');
    expect(sql).toMatch(/ordered_qty[\s\S]*price/i);
    expect(sql).not.toContain('orders.quantity');
  });

  it('uses monetary totals instead of order quantity in receivables summary', async () => {
    const statement = createStatement({ order_count: 1, total_amount: 240, total_paid: 40 });
    const db = { prepare: vi.fn(() => statement) };
    const repo = new PaymentRepository(db);

    await repo.getReceivablesSummary();

    const sql = db.prepare.mock.calls[0][0];
    expect(db.prepare).toHaveBeenCalledTimes(1);
    expect(sql).toContain('filtered_orders');
    expect(sql).toContain('order_amounts');
    expect(sql).toContain('total_amount');
    expect(sql).toContain('count_0_30');
    expect(sql).toContain('o.archived_at IS NULL');
    expect(sql).not.toContain('SUM(o.quantity)');
  });

  it('uses monetary totals instead of order quantity for top debtors', async () => {
    const statement = createStatement();
    const db = { prepare: vi.fn(() => statement) };
    const repo = new PaymentRepository(db);

    await repo.getTopDebtors();

    const sql = db.prepare.mock.calls[0][0];
    expect(sql).toContain('order_amounts');
    expect(sql).toContain('total_amount');
    expect(sql).toContain('o.archived_at IS NULL');
    expect(sql).not.toContain('SUM(o.quantity)');
    expect(sql).not.toContain('total_quantity');
  });
});

describe('PaymentRepository delete net guard (审查 R1 / F1)', () => {
  it('deletes with a post-delete net amount guard in the statement', async () => {
    const run = vi.fn(async () => ({ meta: { changes: 1 } }));
    const statements = [];
    const db = {
      prepare: vi.fn((sql) => {
        const statement = { bind: vi.fn(() => ({ run })), first: vi.fn() };
        statements.push({ sql, statement });
        return statement;
      }),
    };
    const repo = new PaymentRepository(db);

    await expect(repo.delete('pay-1', 'order-1')).resolves.toBe(true);

    const { sql, statement } = statements[0];
    expect(sql).toContain('DELETE FROM payments WHERE id = ? AND order_id = ?');
    expect(sql).toContain('o.archived_at IS NULL');
    // R1 + P1-7：删除后剩余净额 0 <= ROUND(..., 2) <= ROUND(order_net_amount, 2) 双边守卫
    expect(sql).toContain('ROUND(');
    expect(sql).toContain('p2.order_id = ?');
    expect(sql).toContain('p2.id != ?');
    expect(sql).toContain('>= 0');
    expect(sql).toContain('<= ROUND(');
    expect(statement.bind).toHaveBeenCalledWith(
      'pay-1',
      'order-1',
      'order-1',
      'order-1',
      'pay-1',
      'order-1',
      'pay-1',
      'order-1'
    );
  });

  it('throws 409 when the row exists but deleting it would make the net amount negative', async () => {
    const run = vi.fn(async () => ({ meta: { changes: 0 } }));
    const db = {
      prepare: vi.fn((sql) => {
        if (sql.startsWith('SELECT') && sql.includes('FROM payments WHERE id = ?')) {
          return {
            bind: vi.fn(() => ({
              first: vi.fn(async () => ({ id: 'pay-1', order_id: 'order-1', amount: 100 })),
            })),
          };
        }
        if (sql.startsWith('SELECT archived_at FROM orders')) {
          return { bind: vi.fn(() => ({ first: vi.fn(async () => ({ archived_at: null })) })) };
        }
        return { bind: vi.fn(() => ({ run })) };
      }),
    };
    const repo = new PaymentRepository(db);

    await expect(repo.delete('pay-1', 'order-1')).rejects.toThrow(ConflictError);
    await expect(repo.delete('pay-1', 'order-1')).rejects.toThrow(/净已付为负/);
  });

  it('throws 409 when deleting a refund would push net paid above order net amount', async () => {
    const run = vi.fn(async () => ({ meta: { changes: 0 } }));
    const db = {
      prepare: vi.fn((sql) => {
        if (sql.startsWith('SELECT') && sql.includes('FROM payments WHERE id = ?')) {
          return {
            bind: vi.fn(() => ({
              first: vi.fn(async () => ({ id: 'ref-1', order_id: 'order-1', amount: -40 })),
            })),
          };
        }
        if (sql.startsWith('SELECT archived_at FROM orders')) {
          return { bind: vi.fn(() => ({ first: vi.fn(async () => ({ archived_at: null })) })) };
        }
        return { bind: vi.fn(() => ({ run })) };
      }),
    };
    const repo = new PaymentRepository(db);

    await expect(repo.delete('ref-1', 'order-1')).rejects.toThrow(ConflictError);
    await expect(repo.delete('ref-1', 'order-1')).rejects.toThrow(/超过订单净应收/);
  });

  it('returns false when the row does not exist (route maps to 404)', async () => {
    const run = vi.fn(async () => ({ meta: { changes: 0 } }));
    const db = {
      prepare: vi.fn((sql) => {
        if (sql.startsWith('SELECT') && sql.includes('FROM payments WHERE id = ?')) {
          return { bind: vi.fn(() => ({ first: vi.fn(async () => null) })) };
        }
        return { bind: vi.fn(() => ({ run })) };
      }),
    };
    const repo = new PaymentRepository(db);

    await expect(repo.delete('pay-missing', 'order-1')).resolves.toBe(false);
  });
});

describe('PaymentRepository reference_no unique conflict mapping (审查 R1 / F11)', () => {
  function buildUniqueViolationDb(violationMessage) {
    const uniqueError = new Error(
      violationMessage || 'UNIQUE constraint failed: payments.order_id, payments.reference_no'
    );
    return {
      prepare: vi.fn(() => ({
        bind: vi.fn(() => ({
          run: vi.fn(async () => {
            throw uniqueError;
          }),
        })),
      })),
    };
  }

  it('maps payment insert unique violation to 409 ConflictError', async () => {
    const repo = new PaymentRepository(buildUniqueViolationDb());

    await expect(
      repo.createIfWithinRemaining({ orderId: 'order-1', amount: 10, referenceNo: 'R-1' })
    ).rejects.toThrow(ConflictError);
    await expect(
      repo.createIfWithinRemaining({ orderId: 'order-1', amount: 10, referenceNo: 'R-1' })
    ).rejects.toThrow(/参考号已存在/);
  });

  it('maps refund insert unique violation to 409 ConflictError', async () => {
    const repo = new PaymentRepository(buildUniqueViolationDb());

    await expect(
      repo.createRefundIfWithinPaid({ orderId: 'order-1', amount: 10, referenceNo: 'R-1' })
    ).rejects.toThrow(ConflictError);
  });

  it('rethrows non-reference unique violations unchanged', async () => {
    const repo = new PaymentRepository(
      buildUniqueViolationDb('UNIQUE constraint failed: payments.id')
    );

    await expect(
      repo.createIfWithinRemaining({ orderId: 'order-1', amount: 10 })
    ).rejects.toThrow(/payments\.id/);
  });
});

describe('PaymentRepository.getTopDebtors real SQLite verification (H-09)', () => {
  it('includes zero-payment debtors and ranks multi-order debtors accurately without column alias shadowing', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`
      CREATE TABLE customers (id TEXT PRIMARY KEY, name TEXT, company TEXT);
      CREATE TABLE product_variants (id TEXT PRIMARY KEY, price REAL);
      CREATE TABLE orders (id TEXT PRIMARY KEY, customer_id TEXT, status TEXT, archived_at INTEGER);
      CREATE TABLE order_lines (
        id TEXT PRIMARY KEY,
        order_id TEXT,
        variant_id TEXT,
        ordered_qty INTEGER,
        cancelled_qty INTEGER DEFAULT 0,
        unit_price REAL
      );
      CREATE TABLE payments (id TEXT PRIMARY KEY, order_id TEXT, amount REAL);
      CREATE TABLE order_returns (
        id TEXT PRIMARY KEY,
        order_id TEXT,
        order_line_id TEXT,
        quantity INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'restocked'
      );

      INSERT INTO customers VALUES
        ('cust_zero_paid', '零付款大客户', 'Zero Co'),
        ('cust_multi', '多单部分付款客户', 'Multi Co'),
        ('cust_settled', '已结清客户', 'Settled Co');

      INSERT INTO orders VALUES
        ('ord_z1', 'cust_zero_paid', 'confirmed', NULL),
        ('ord_m1', 'cust_multi', 'confirmed', NULL),
        ('ord_m2', 'cust_multi', 'confirmed', NULL),
        ('ord_s1', 'cust_settled', 'fulfilled', NULL),
        ('ord_archived', 'cust_settled', 'confirmed', 1700000000000);

      INSERT INTO order_lines VALUES
        ('ol_z1', 'ord_z1', NULL, 2, 0, 600),
        ('ol_m1', 'ord_m1', NULL, 1, 0, 500),
        ('ol_m2', 'ord_m2', NULL, 2, 0, 450),
        ('ol_s1', 'ord_s1', NULL, 1, 0, 300),
        ('ol_arch', 'ord_archived', NULL, 1, 0, 9999);

      INSERT INTO payments VALUES
        ('pay_m1', 'ord_m1', 500),
        ('pay_m2', 'ord_m2', 100),
        ('pay_s1', 'ord_s1', 300);
    `);

    const repo = new PaymentRepository(wrapNodeSqliteAsD1(sqlite));
    const debtors = await repo.getTopDebtors(10);

    expect(debtors).toEqual([
      {
        customerId: 'cust_zero_paid',
        customerName: '零付款大客户',
        customerCompany: 'Zero Co',
        orderCount: 1,
        totalAmount: 1200,
        totalPaid: 0,
        outstanding: 1200,
      },
      {
        customerId: 'cust_multi',
        customerName: '多单部分付款客户',
        customerCompany: 'Multi Co',
        orderCount: 2,
        totalAmount: 1400,
        totalPaid: 600,
        outstanding: 800,
      },
    ]);
    sqlite.close();
  });
});
