import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();
const MIGRATIONS_DIR = path.resolve(ROOT, 'migrations');

function listMigrationsUpTo(maxPrefix) {
  return fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((file) => file.endsWith('.sql'))
    .sort()
    .filter((file) => {
      const m = file.match(/^(\d+)_/);
      return m && Number.parseInt(m[1], 10) <= maxPrefix;
    });
}

function applyMigrations(db, files) {
  for (const file of files) {
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
    db.exec(sql);
  }
}

describe('Wave 0 unified identity & multi-store migrations (0118 + 0119)', () => {
  it('migrates legacy users, salespersons (including duplicate names/phones), active sales_sessions, and orders snapshots cleanly', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');

    try {
      // 1. 先执行到 0117，模拟升级前的真实生产数据库
      applyMigrations(db, listMigrationsUpTo(117));

      const now = 1797000000000;
      // 存量管理员用户
      db.prepare(
        `INSERT INTO users (id, username, password_hash, name, email, role, permissions, created_at, updated_at, token_version)
         VALUES ('u-admin-1', 'admin', 'hash-admin', 'Kayla', 'admin@example.com', 'admin', '[]', ?, ?, 2)`
      ).run(now, now);

      // 存量销售员：
      // - sp-1：门店「杭州天目里」，唯一手机号
      // - sp-2：与现有 users.username='admin' 重名 + 与 sp-3 重复手机号（测试冲突安全避让）
      // - sp-3：与 sp-2 同手机号，门店「上海安福路」
      // - sp-4：无门店且已禁用
      db.prepare(
        `INSERT INTO salespersons (
           id, name, store, phone, access_token, password_hash, plain_password,
           is_active, wechat_openid, last_login_at, last_login_ip, last_login_device,
           token_version, created_at, updated_at
         ) VALUES
           ('sp-1', 'Dadou', '杭州天目里', '13800001111', 'tok-1', 'hash-sp1', 'plain-old', 1, 'wx-1', ?, '1.1.1.1', 'iPhone', 3, ?, ?),
           ('sp-2', 'admin', '杭州天目里', '13900009999', 'tok-2', 'hash-sp2', 'plain-2', 1, NULL, NULL, NULL, NULL, 1, ?, ?),
           ('sp-3', '林思羽', '上海安福路', '13900009999', 'tok-3', 'hash-sp3', NULL, 1, NULL, NULL, NULL, NULL, 1, ?, ?),
           ('sp-4', '离职小王', NULL, NULL, 'tok-4', 'hash-sp4', NULL, 0, NULL, NULL, NULL, NULL, 1, ?, ?)`
      ).run(now, now, now, now, now, now, now, now, now);

      // 存量活跃与已吊销会话
      db.prepare(
        `INSERT INTO sales_sessions (
           id, family_id, salesperson_id, refresh_token_hash, token_version,
           device_label, user_agent, ip_address, expires_at, rotated_at, revoked_at, revoke_reason,
           last_used_at, created_at
         ) VALUES
           ('sess-active', 'fam-1', 'sp-1', 'rhash-1', 3, 'iPhone · Safari', 'UA', '1.1.1.1', ?, NULL, NULL, NULL, ?, ?),
           ('sess-revoked', 'fam-2', 'sp-1', 'rhash-2', 2, 'Old Phone', 'UA', '1.1.1.1', ?, NULL, ?, 'logout', ?, ?)`
      ).run(now + 100000, now, now, now + 100000, now, now, now);

      // 存量订单（关联 sp-1）
      db.prepare(
        `INSERT INTO orders (
           id, order_no, salesperson_id, original_data, current_data, status, created_at, updated_at
         ) VALUES ('ord-1', 'ORD-261212-001', 'sp-1', '{}', '{}', 'pending', ?, ?)`
      ).run(now, now);

      // 2. 应用 0118 + 0119
      applyMigrations(db, [
        '0118_stores_and_unified_identity.sql',
        '0119_unified_identity_projection_triggers.sql',
      ]);

      // 校验门店按存量去重自动建表
      const stores = db.prepare('SELECT id, code, name FROM stores ORDER BY name ASC').all();
      expect(stores.map((s) => s.name)).toEqual(['上海安福路', '杭州天目里']);
      const hzStore = stores.find((s) => s.name === '杭州天目里');
      const shStore = stores.find((s) => s.name === '上海安福路');

      // 校验 users 唯一身份回填（共 1 管理员 + 4 销售 = 5）
      const users = db
        .prepare('SELECT id, username, name, phone, primary_store_id, store, role, is_active, token_version FROM users ORDER BY id')
        .all();
      expect(users).toHaveLength(5);

      const uSp1 = users.find((u) => u.id === 'sp-1');
      expect(uSp1).toMatchObject({
        username: '13800001111',
        name: 'Dadou',
        phone: '13800001111',
        primary_store_id: hzStore.id,
        store: '杭州天目里',
        role: 'sales',
        is_active: 1,
        token_version: 3,
      });

      // sp-2 与 admin 重名且手机号重复，自动走后缀避让且不撞唯一索引
      const uSp2 = users.find((u) => u.id === 'sp-2');
      expect(uSp2.username).toMatch(/^admin_/);
      expect(uSp2.phone).toBeNull();

      // sp-3 门店归属上海
      const uSp3 = users.find((u) => u.id === 'sp-3');
      expect(uSp3.primary_store_id).toBe(shStore.id);

      // salespersons.plain_password 已清空，user_id & store_id 已对齐
      const sp1Row = db.prepare('SELECT user_id, store_id, plain_password FROM salespersons WHERE id = ?').get('sp-1');
      expect(sp1Row).toEqual({
        user_id: 'sp-1',
        store_id: hzStore.id,
        plain_password: null,
      });

      // user_role_assignments 作用域正确
      const assignments = db
        .prepare('SELECT user_id, role, scope_type, scope_id FROM user_role_assignments ORDER BY user_id, role')
        .all();
      expect(assignments).toEqual(
        expect.arrayContaining([
          { user_id: 'u-admin-1', role: 'admin', scope_type: 'global', scope_id: '*' },
          { user_id: 'sp-1', role: 'sales', scope_type: 'store', scope_id: hzStore.id },
          { user_id: 'sp-3', role: 'sales', scope_type: 'store', scope_id: shStore.id },
          { user_id: 'sp-4', role: 'sales', scope_type: 'global', scope_id: '*' },
        ])
      );

      // 仅迁移活跃的 sales_sessions 到 user_sessions
      const migratedSessions = db.prepare('SELECT id, user_id, token_version FROM user_sessions').all();
      expect(migratedSessions).toEqual([
        { id: 'sess-active', user_id: 'sp-1', token_version: 3 },
      ]);

      // orders 下单门店快照已回填
      const ord1 = db.prepare('SELECT store_id, store_name_snapshot FROM orders WHERE id = ?').get('ord-1');
      expect(ord1).toEqual({
        store_id: hzStore.id,
        store_name_snapshot: '杭州天目里',
      });

      // 3. 校验 0119 触发器：
      // 3.1 门店改名 → 自动同步 users.store 与 salespersons.store，但绝不篡改历史 orders.store_name_snapshot
      db.prepare('UPDATE stores SET name = ?, updated_at = ? WHERE id = ?').run(
        '杭州天目里旗舰店',
        now + 5000,
        hzStore.id
      );
      expect(db.prepare('SELECT store FROM users WHERE id = ?').get('sp-1').store).toBe('杭州天目里旗舰店');
      expect(db.prepare('SELECT store FROM salespersons WHERE id = ?').get('sp-1').store).toBe('杭州天目里旗舰店');
      expect(db.prepare('SELECT store_name_snapshot FROM orders WHERE id = ?').get('ord-1').store_name_snapshot).toBe(
        '杭州天目里'
      );

      // 3.2 修改 users 姓名/电话/禁用态 → 单向投影到 salespersons
      db.prepare('UPDATE users SET name = ?, phone = ?, is_active = 0, updated_at = ? WHERE id = ?').run(
        'Dadou 新名字',
        '13800002222',
        now + 6000,
        'sp-1'
      );
      expect(
        db.prepare('SELECT name, phone, is_active FROM salespersons WHERE id = ?').get('sp-1')
      ).toEqual({
        name: 'Dadou 新名字',
        phone: '13800002222',
        is_active: 0,
      });

      // 3.3 重新启用 users 并移除全部 sales 角色 → salespersons.is_active 保持 0
      db.prepare('UPDATE users SET is_active = 1, updated_at = ? WHERE id = ?').run(now + 7000, 'sp-1');
      expect(db.prepare('SELECT is_active FROM salespersons WHERE id = ?').get('sp-1').is_active).toBe(1);

      db.prepare("DELETE FROM user_role_assignments WHERE user_id = 'sp-1' AND role = 'sales'").run();
      expect(db.prepare('SELECT is_active FROM salespersons WHERE id = ?').get('sp-1').is_active).toBe(0);

      // 3.4 重新授予 sales 角色 → salespersons.is_active 自动恢复 1
      db.prepare(
        `INSERT INTO user_role_assignments (id, user_id, role, scope_type, scope_id, created_at)
         VALUES ('ura-regrant', 'sp-1', 'sales', 'store', ?, ?)`
      ).run(shStore.id, now + 8000);
      expect(db.prepare('SELECT is_active FROM salespersons WHERE id = ?').get('sp-1').is_active).toBe(1);

      // 3.5 CHECK 约束守卫：global 必须 scope_id='*'，store 严禁 scope_id='*'
      expect(() =>
        db
          .prepare(
            `INSERT INTO user_role_assignments (id, user_id, role, scope_type, scope_id, created_at)
             VALUES ('bad-1', 'sp-1', 'sales', 'store', '*', ?)`
          )
          .run(now)
      ).toThrow(/CHECK constraint failed/i);
    } finally {
      db.close();
    }
  });
});
