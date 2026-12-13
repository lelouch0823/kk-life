import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { StoreRepository } from '../StoreRepository.js';
import { FolderRepository } from '../FolderRepository.js';
import { CustomerRepository } from '../CustomerRepository.js';
import { ProductDimensionRepository } from '../ProductDimensionRepository.js';
import { OAuthRepository } from '../OAuthRepository.js';
import { UserRepository } from '../UserRepository.js';
import { updateStatus as updateOrderStatus } from '../order/mutations.js';

function createMigratedSqliteAdapter() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  const migrationsDir = path.resolve(process.cwd(), 'migrations');
  for (const file of fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()) {
    sqlite.exec(fs.readFileSync(path.join(migrationsDir, file), 'utf8'));
  }

  const makeStatement = (sql, boundArgs = []) => ({
    sql,
    boundArgs,
    bind(...args) {
      return makeStatement(sql, args);
    },
    async first() {
      const row = sqlite.prepare(sql).get(...boundArgs);
      return row === undefined ? null : { ...row };
    },
    async all() {
      return {
        results: sqlite
          .prepare(sql)
          .all(...boundArgs)
          .map((r) => ({ ...r })),
      };
    },
    async run() {
      const info = sqlite.prepare(sql).run(...boundArgs);
      return { success: true, meta: { changes: Number(info?.changes || 0) } };
    },
  });

  const db = {
    prepare: (sql) => makeStatement(sql),
    async batch(statements) {
      sqlite.exec('BEGIN');
      try {
        const results = [];
        for (const stmt of statements) {
          if (/^\s*SELECT\b/i.test(stmt.sql)) {
            const rows = sqlite.prepare(stmt.sql).all(...stmt.boundArgs);
            results.push({ success: true, results: rows, meta: { changes: 0 } });
          } else {
            const info = sqlite.prepare(stmt.sql).run(...stmt.boundArgs);
            results.push({ success: true, meta: { changes: Number(info?.changes || 0) } });
          }
        }
        sqlite.exec('COMMIT');
        return results;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
  };

  return { sqlite, db };
}

describe('db-schema audit hardening (0122 migration + repository contracts)', () => {
  it('0122 migration syncs salespersons.is_active on URA UPDATE, avoids duplicate store rename writes, and drops idx_ura_user_id', () => {
    const { sqlite } = createMigratedSqliteAdapter();

    // 1. 冗余索引 idx_ura_user_id 已移除
    const idxRow = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_ura_user_id'")
      .get();
    expect(idxRow).toBeUndefined();

    // 2. 初始化门店、用户、销售投影及角色授权
    sqlite.exec(`
      INSERT INTO stores (id, code, name, is_active, created_at, updated_at)
        VALUES ('st-1', 'ST1', 'Old Store', 1, 1000, 1000);
      INSERT INTO users (id, username, password_hash, name, role, is_active, primary_store_id, store, created_at, updated_at)
        VALUES ('u-1', 'sales1', 'hash', 'Sales One', 'sales', 1, 'st-1', 'Old Store', 1000, 1000),
               ('u-2', 'user2', 'hash', 'User Two', 'user', 1, 'st-1', 'Old Store', 1000, 1000);
      INSERT INTO salespersons (id, name, store, access_token, password_hash, is_active, user_id, store_id, created_at, updated_at)
        VALUES ('u-1', 'Sales One', 'Old Store', 'tok-1', 'hash', 1, 'u-1', 'st-1', 1000, 1000),
               ('u-2', 'User Two', 'Old Store', 'tok-2', 'hash', 0, 'u-2', 'st-1', 1000, 1000),
               ('sp-legacy', 'Legacy Sales', 'Old Store', 'tok-legacy', 'hash', 1, NULL, 'st-1', 1000, 1000);
      INSERT INTO user_role_assignments (id, user_id, role, scope_type, scope_id, created_at)
        VALUES ('ura-1', 'u-1', 'sales', 'store', 'st-1', 1000);
    `);

    // 3. UPDATE role sales -> manager 自动置 salespersons.is_active = 0
    sqlite.exec("UPDATE user_role_assignments SET role = 'manager' WHERE id = 'ura-1'");
    expect(
      sqlite.prepare("SELECT is_active FROM salespersons WHERE id = 'u-1'").get().is_active
    ).toBe(0);

    // 4. UPDATE role manager -> sales 自动恢复 salespersons.is_active = 1
    sqlite.exec("UPDATE user_role_assignments SET role = 'sales' WHERE id = 'ura-1'");
    expect(
      sqlite.prepare("SELECT is_active FROM salespersons WHERE id = 'u-1'").get().is_active
    ).toBe(1);

    // 5. UPDATE user_id 转移角色同时刷新原用户与新用户
    sqlite.exec("UPDATE user_role_assignments SET user_id = 'u-2' WHERE id = 'ura-1'");
    expect(
      sqlite.prepare("SELECT is_active FROM salespersons WHERE id = 'u-1'").get().is_active
    ).toBe(0);
    expect(
      sqlite.prepare("SELECT is_active FROM salespersons WHERE id = 'u-2'").get().is_active
    ).toBe(1);

    // 6. 门店改名同时同步绑定 user 与独立 legacy 销售员展示名
    sqlite.exec("UPDATE stores SET name = 'New Store', updated_at = 2000 WHERE id = 'st-1'");
    expect(sqlite.prepare("SELECT store FROM users WHERE id = 'u-1'").get().store).toBe('New Store');
    expect(sqlite.prepare("SELECT store FROM salespersons WHERE id = 'u-1'").get().store).toBe(
      'New Store'
    );
    expect(sqlite.prepare("SELECT store FROM salespersons WHERE id = 'sp-legacy'").get().store).toBe(
      'New Store'
    );
  });

  it('StoreRepository.list aggregates counts per page and StoreRepository.delete rolls back users.store atomically on concurrent FK failure', async () => {
    const { sqlite, db } = createMigratedSqliteAdapter();
    const storeRepo = new StoreRepository(db, { now: () => 5000 });

    const st1 = await storeRepo.create({ code: 'HZ01', name: '杭州店' });
    const st2 = await storeRepo.create({ code: 'SH01', name: '上海店' });

    sqlite.exec(`
      INSERT INTO users (id, username, password_hash, name, role, is_active, primary_store_id, store, created_at, updated_at)
        VALUES ('u-hz', 'hz1', 'h', 'HZ', 'sales', 1, '${st1.id}', '杭州店', 1000, 1000),
               ('u-sh', 'sh1', 'h', 'SH', 'sales', 1, '${st2.id}', '上海店', 1000, 1000);
      INSERT INTO salespersons (id, name, store, access_token, password_hash, is_active, user_id, store_id, created_at, updated_at)
        VALUES ('u-hz', 'HZ', '杭州店', 't-hz', 'h', 1, 'u-hz', '${st1.id}', 1000, 1000),
               ('u-sh', 'SH', '上海店', 't-sh', 'h', 1, 'u-sh', '${st2.id}', 1000, 1000);
      INSERT INTO user_role_assignments (id, user_id, role, scope_type, scope_id, created_at)
        VALUES ('ura-hz', 'u-hz', 'sales', 'store', '${st1.id}', 1000);
      INSERT INTO orders (id, order_no, salesperson_id, store_id, original_data, current_data, status, created_at, updated_at)
        VALUES ('ord-1', 'ORD-001', 'u-hz', '${st1.id}', '{}', '{}', 'pending', 1000, 1000);
    `);

    const listed = await storeRepo.list({ storeIds: [st1.id, st2.id, st1.id] });
    expect(listed.total).toBe(2);
    const hzRow = listed.results.find((r) => r.id === st1.id);
    const shRow = listed.results.find((r) => r.id === st2.id);
    expect(hzRow).toMatchObject({ memberCount: 1, salesCount: 1, orderCount: 1 });
    expect(shRow).toMatchObject({ memberCount: 0, salesCount: 0, orderCount: 0 });

    // 模拟并发：hasDependencies 返回无依赖，但 batch 执行 DELETE FROM stores 时触发 FK 限制（新增了 store_inventory_balances 行）
    sqlite.exec(`
      INSERT INTO products (id, name, created_at, updated_at) VALUES ('p-1', 'P1', 1000, 1000);
      INSERT INTO product_variants (id, product_id, sku, created_at, updated_at) VALUES ('v-1', 'p-1', 'SKU-1', 1000, 1000);
      INSERT INTO store_inventory_balances (store_id, variant_id, on_hand, updated_at) VALUES ('${st2.id}', 'v-1', 3, 1000);
    `);
    vi.spyOn(storeRepo, 'hasDependencies').mockResolvedValueOnce({
      hasOrders: false,
      hasMembers: false,
      hasInventory: false,
      hasTransfers: false,
    });

    await expect(storeRepo.delete(st2.id)).rejects.toThrow('该门店仍存在业务关联记录');
    // 整个 batch 回滚，u-sh 的 users.store 与 salespersons.store 完好未被破坏性清空
    expect(sqlite.prepare("SELECT store FROM users WHERE id = 'u-sh'").get().store).toBe('上海店');
    expect(sqlite.prepare("SELECT store FROM salespersons WHERE id = 'u-sh'").get().store).toBe(
      '上海店'
    );

    // hasDependencies 遇瞬态错误不静默吞错
    const brokenDb = {
      prepare: vi.fn((sql) => ({
        bind: () => ({
          first: vi.fn(async () => {
            if (sql.includes('store_inventory_balances')) {
              throw new Error('SQLITE_BUSY: database is locked');
            }
            return null;
          }),
        }),
      })),
    };
    const brokenRepo = new StoreRepository(brokenDb);
    await expect(brokenRepo.hasDependencies('st-x')).rejects.toThrow('SQLITE_BUSY');
  });

  it('FolderRepository.findByIds and findByIdWithPassword exclude soft-deleted folders by default', async () => {
    const { sqlite, db } = createMigratedSqliteAdapter();
    const folderRepo = new FolderRepository(db);

    sqlite.exec(`
      INSERT INTO folders (id, parent_id, name, password, is_deleted, created_at, updated_at)
      VALUES ('f-active', NULL, 'Active', 'pwd-active', 0, 1000, 1000),
             ('f-trashed', NULL, 'Trashed', 'pwd-trashed', 1, 1000, 1000);
    `);

    const activeList = await folderRepo.findByIds(['f-active', 'f-trashed']);
    expect(activeList.map((f) => f.id)).toEqual(['f-active']);

    const allList = await folderRepo.findByIds(['f-active', 'f-trashed'], { includeDeleted: true });
    expect(allList.map((f) => f.id).sort()).toEqual(['f-active', 'f-trashed']);

    expect(await folderRepo.findByIdWithPassword('f-active')).toMatchObject({
      id: 'f-active',
      password: 'pwd-active',
    });
    expect(await folderRepo.findByIdWithPassword('f-trashed')).toBeNull();
    expect(
      await folderRepo.findByIdWithPassword('f-trashed', { includeDeleted: true })
    ).toMatchObject({
      id: 'f-trashed',
      password: 'pwd-trashed',
    });
  });

  it('enforces single-batch atomicity and chunking boundaries in order/mutations, ProductDimensionRepository, CustomerRepository, OAuthRepository, and UserRepository', async () => {
    // 1. ProductDimensionRepository.listByProduct 分块 <= 90 参
    const dimBinds = [];
    const dimDb = {
      prepare: vi.fn((sql) => ({
        bind: (...args) => {
          dimBinds.push({ sql, args });
          return {
            all: vi.fn(async () => {
              if (sql.includes('FROM product_dimensions')) {
                return {
                  results: Array.from({ length: 105 }, (_, i) => ({
                    id: `dim-${i}`,
                    product_id: 'p-1',
                    name: `D${i}`,
                  })),
                };
              }
              return { results: [] };
            }),
          };
        },
      })),
    };
    const dimRepo = new ProductDimensionRepository(dimDb);
    const dims = await dimRepo.listByProduct('p-1');
    expect(dims).toHaveLength(105);
    for (const { args } of dimBinds) {
      expect(args.length).toBeLessThanOrEqual(90);
    }

    // 2. CustomerRepository.create / update 超 90 标签直接拒绝，避免跨块非原子
    const custRepo = new CustomerRepository({ prepare: vi.fn() });
    const tooManyTags = Array.from({ length: 91 }, (_, i) => `tag-${i}`);
    await expect(custRepo.create({ name: 'BigTag', tags: tooManyTags })).rejects.toThrow(
      '最多支持 90 个标签'
    );
    await expect(custRepo.update('c-1', { tags: tooManyTags })).rejects.toThrow(
      '最多支持 90 个标签'
    );

    // 3. OAuthRepository._findTokenRowByValue 拒绝白名单外列名
    const oauthRepo = new OAuthRepository({ prepare: vi.fn() });
    await expect(oauthRepo._findTokenRowByValue('id; DROP TABLE users--', 'tok')).rejects.toThrow(
      'Invalid token lookup column'
    );

    // 4. UserRepository 同步 0118 列且禁用用户递增 token_version
    const userStmts = [];
    const userDb = {
      prepare: vi.fn((sql) => {
        const stmt = {
          sql,
          bind: vi.fn(() => stmt),
          first: vi.fn(async () => ({ id: 'u-1', is_active: 1, token_version: 2 })),
          run: vi.fn(async () => ({ success: true, meta: { changes: 1 } })),
        };
        userStmts.push(stmt);
        return stmt;
      }),
    };
    const userRepo = new UserRepository(userDb);
    await userRepo.findById('u-1');
    expect(userStmts[0].sql).toContain('primary_store_id');
    expect(userStmts[0].sql).toContain('is_active');
    expect(userStmts[0].sql).toContain('token_version');
    expect(userStmts[0].sql).not.toContain('password_hash');

    await userRepo.update('u-1', { is_active: 0 });
    expect(userStmts[1].sql).toContain('token_version = COALESCE(token_version, 1) + 1');

    // 5. ProductDimensionRepository.archiveDimension('merge_keep') 超 100 语句直接拒绝跨表撕裂
    const archiveDimDb = {
      prepare: vi.fn((sql) => ({
        bind: () => ({
          first: vi.fn(async () => {
            if (sql.includes('FROM product_dimensions WHERE id = ?')) {
              return { id: 'dim-color', product_id: 'p-1', name: 'Color', status: 'active' };
            }
            return null;
          }),
          all: vi.fn(async () => ({
            results: Array.from({ length: 100 }, (_, i) => ({
              id: `v-${i}`,
              status: 'active',
              options_values: JSON.stringify({ 'dim-color': `C${i}`, 'dim-size': `S${i}` }),
            })),
          })),
        }),
      })),
      batch: vi.fn(),
    };
    const archiveDimRepo = new ProductDimensionRepository(archiveDimDb);
    await expect(
      archiveDimRepo.archiveDimensionWithVariants('p-1', 'dim-color', 'merge_keep')
    ).rejects.toThrow('超出单事务原子上限 100');
    expect(archiveDimDb.batch).not.toHaveBeenCalled();

    // 6. order/mutations.updateStatus 在真实 SQLite 单 batch 原子更新状态
    const { sqlite: orderSqlite, db: orderSqlDb } = createMigratedSqliteAdapter();
    orderSqlite.exec(`
      INSERT INTO salespersons (id, name, access_token, password_hash, created_at, updated_at)
        VALUES ('sp-o1', 'S1', 'tok-o1', 'h', 1000, 1000);
      INSERT INTO orders (id, order_no, salesperson_id, original_data, current_data, status, quantity, created_at, updated_at)
        VALUES ('ord-st-1', 'ORD-ST-1', 'sp-o1', '{}', '{}', 'pending', 2, 1000, 1000);
    `);
    const statusRes = await updateOrderStatus(orderSqlDb, 'ord-st-1', 'confirmed', 'admin');
    expect(statusRes).toMatchObject({ success: true, meta: { changes: 1 } });
    expect(orderSqlite.prepare("SELECT status FROM orders WHERE id = 'ord-st-1'").get().status).toBe(
      'confirmed'
    );
  });
});
