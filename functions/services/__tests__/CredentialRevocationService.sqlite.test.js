import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { executeAtomicBatch } from '../../lib/db/batch.js';
import {
  buildRevokeAllUserCredentialsStatements,
  revokeAllUserCredentials,
} from '../CredentialRevocationService.js';

const INIT_SQL = fs.readFileSync(
  path.resolve(process.cwd(), 'scripts/init-database.sql'),
  'utf8'
);

function createSqliteD1() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  sqlite.exec(INIT_SQL);

  const db = {
    sqlite,
    prepare(sql) {
      const makeBound = (params = []) => ({
        sql,
        params,
        bind: (...nextParams) => makeBound(nextParams),
        first: async () => sqlite.prepare(sql).get(...params) ?? null,
        all: async () => ({ results: sqlite.prepare(sql).all(...params), success: true }),
        run: async () => {
          const info = sqlite.prepare(sql).run(...params);
          return { success: true, meta: { changes: Number(info?.changes || 0) } };
        },
      });
      return makeBound();
    },
    async batch(statements) {
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        const results = [];
        for (const stmt of statements) {
          const info = sqlite.prepare(stmt.sql).run(...(stmt.params || []));
          results.push({ success: true, meta: { changes: Number(info?.changes || 0) } });
        }
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        try {
          sqlite.exec('ROLLBACK');
        } catch {
          // ignore
        }
        throw error;
      }
    },
  };

  return { sqlite, db };
}

function seedFixture(sqlite) {
  const now = 1_700_000_000_000;
  // Target user u-1 + linked salesperson sp-1 + separate innocent user u-2 + sp-2
  sqlite
    .prepare(
      `INSERT INTO users (id, username, password_hash, name, role, token_version, is_active, created_at, updated_at)
       VALUES (?, ?, 'hash', ?, 'manager', 2, 1, ?, ?)`
    )
    .run('u-1', 'alice', 'Alice', now, now);
  sqlite
    .prepare(
      `INSERT INTO users (id, username, password_hash, name, role, token_version, is_active, created_at, updated_at)
       VALUES (?, ?, 'hash', ?, 'viewer', 5, 1, ?, ?)`
    )
    .run('u-2', 'bob', 'Bob', now, now);

  sqlite
    .prepare(
      `INSERT INTO salespersons (id, name, access_token, password_hash, is_active, token_version, user_id, created_at, updated_at)
       VALUES (?, 'Alice Sales', 'tok-sp-1', 'hash', 1, 3, 'u-1', ?, ?)`
    )
    .run('sp-1', now, now);
  sqlite
    .prepare(
      `INSERT INTO salespersons (id, name, access_token, password_hash, is_active, token_version, user_id, created_at, updated_at)
       VALUES (?, 'Bob Sales', 'tok-sp-2', 'hash', 1, 7, 'u-2', ?, ?)`
    )
    .run('sp-2', now, now);

  // User sessions: 2 active for u-1, 1 already revoked for u-1, 1 active for u-2
  const insertUserSess = sqlite.prepare(
    `INSERT INTO user_sessions (id, family_id, user_id, refresh_token_hash, token_version, client_surface, expires_at, revoked_at, revoke_reason, last_used_at, created_at)
     VALUES (?, ?, ?, ?, 2, 'admin', ?, ?, ?, ?, ?)`
  );
  insertUserSess.run('us-1a', 'fam-1', 'u-1', 'h-1a', now + 60_000, null, null, now, now);
  insertUserSess.run('us-1b', 'fam-1', 'u-1', 'h-1b', now + 60_000, null, null, now, now);
  insertUserSess.run('us-1old', 'fam-0', 'u-1', 'h-1old', now + 60_000, now - 10_000, 'old_logout', now, now);
  insertUserSess.run('us-2a', 'fam-2', 'u-2', 'h-2a', now + 60_000, null, null, now, now);

  // Sales sessions: 1 active for sp-1, 1 active for sp-2
  const insertSalesSess = sqlite.prepare(
    `INSERT INTO sales_sessions (id, family_id, salesperson_id, refresh_token_hash, token_version, expires_at, revoked_at, revoke_reason, last_used_at, created_at)
     VALUES (?, ?, ?, ?, 3, ?, ?, ?, ?, ?)`
  );
  insertSalesSess.run('ss-1a', 'sfam-1', 'sp-1', 'sh-1a', now + 60_000, null, null, now, now);
  insertSalesSess.run('ss-2a', 'sfam-2', 'sp-2', 'sh-2a', now + 60_000, null, null, now, now);

  // OAuth client + tokens + auth codes
  sqlite
    .prepare(
      `INSERT INTO oauth_clients (id, client_id, client_secret, name, redirect_uris, grant_types, scopes, enabled, created_at, updated_at)
       VALUES ('oc-1', 'cid-1', 'sec', 'Test App', '["https://app.example/cb"]', '["authorization_code"]', '["read"]', 1, ?, ?)`
    )
    .run(now, now);

  sqlite
    .prepare(
      `INSERT INTO oauth_tokens (id, access_token, refresh_token, client_id, user_id, scopes, expires_at, revoked, created_at)
       VALUES ('ot-1', 'at-1', 'rt-1', 'cid-1', 'u-1', 'read', ?, 0, ?),
              ('ot-2', 'at-2', 'rt-2', 'cid-1', 'u-2', 'read', ?, 0, ?)`
    )
    .run(now + 60_000, now, now + 60_000, now);

  sqlite
    .prepare(
      `INSERT INTO oauth_authorization_codes (id, code, client_id, user_id, redirect_uri, scopes, expires_at, used, created_at)
       VALUES ('oac-1', 'code-1', 'cid-1', 'u-1', 'https://app.example/cb', 'read', ?, 0, ?),
              ('oac-2', 'code-2', 'cid-1', 'u-2', 'https://app.example/cb', 'read', ?, 0, ?)`
    )
    .run(now + 60_000, now, now + 60_000, now);
}

describe('CredentialRevocationService (real SQLite 6-table atomicity)', () => {
  let sqlite;
  let db;

  beforeEach(() => {
    ({ sqlite, db } = createSqliteD1());
    seedFixture(sqlite);
  });

  it('atomically revokes all 6 credential surfaces for userId without touching peer users or historical revoked timestamps', async () => {
    const revokeTs = 1_700_000_500_000;
    await revokeAllUserCredentials(db, {
      userId: 'u-1',
      reason: 'member_disabled',
      nowMs: revokeTs,
    });

    // u-1 bumped & revoked across all 6 tables
    expect(sqlite.prepare('SELECT token_version FROM users WHERE id = ?').get('u-1').token_version).toBe(3);
    expect(sqlite.prepare('SELECT token_version FROM salespersons WHERE id = ?').get('sp-1').token_version).toBe(4);

    const u1Sessions = sqlite
      .prepare('SELECT id, revoked_at, revoke_reason FROM user_sessions WHERE user_id = ? ORDER BY id')
      .all('u-1');
    expect(u1Sessions).toEqual([
      { id: 'us-1a', revoked_at: revokeTs, revoke_reason: 'member_disabled' },
      { id: 'us-1b', revoked_at: revokeTs, revoke_reason: 'member_disabled' },
      // Already-revoked session preserves its original timestamp & reason
      { id: 'us-1old', revoked_at: 1_700_000_000_000 - 10_000, revoke_reason: 'old_logout' },
    ]);

    const sp1Session = sqlite
      .prepare('SELECT revoked_at, revoke_reason FROM sales_sessions WHERE id = ?')
      .get('ss-1a');
    expect(sp1Session).toEqual({ revoked_at: revokeTs, revoke_reason: 'member_disabled' });

    const ot1 = sqlite.prepare('SELECT revoked, revoked_at FROM oauth_tokens WHERE id = ?').get('ot-1');
    expect(ot1).toEqual({ revoked: 1, revoked_at: revokeTs });
    expect(sqlite.prepare('SELECT used FROM oauth_authorization_codes WHERE id = ?').get('oac-1').used).toBe(1);

    // Peer user u-2 / sp-2 untouched across all 6 tables
    expect(sqlite.prepare('SELECT token_version FROM users WHERE id = ?').get('u-2').token_version).toBe(5);
    expect(sqlite.prepare('SELECT token_version FROM salespersons WHERE id = ?').get('sp-2').token_version).toBe(7);
    expect(sqlite.prepare('SELECT revoked_at FROM user_sessions WHERE id = ?').get('us-2a').revoked_at).toBeNull();
    expect(sqlite.prepare('SELECT revoked_at FROM sales_sessions WHERE id = ?').get('ss-2a').revoked_at).toBeNull();
    expect(sqlite.prepare('SELECT revoked FROM oauth_tokens WHERE id = ?').get('ot-2').revoked).toBe(0);
    expect(sqlite.prepare('SELECT used FROM oauth_authorization_codes WHERE id = ?').get('oac-2').used).toBe(0);
  });

  it('preserves excludeSessionId on self password change while revoking all other devices', async () => {
    const revokeTs = 1_700_000_600_000;
    await revokeAllUserCredentials(db, {
      userId: 'u-1',
      excludeSessionId: 'us-1a',
      reason: 'password_changed',
      nowMs: revokeTs,
    });

    expect(sqlite.prepare('SELECT revoked_at FROM user_sessions WHERE id = ?').get('us-1a').revoked_at).toBeNull();
    expect(sqlite.prepare('SELECT revoked_at FROM user_sessions WHERE id = ?').get('us-1b').revoked_at).toBe(revokeTs);
  });

  it('revokes linked unified user + OAuth credentials when called with salespersonId only', async () => {
    const revokeTs = 1_700_000_700_000;
    await revokeAllUserCredentials(db, {
      salespersonId: 'sp-1',
      reason: 'salesperson_force_logout',
      nowMs: revokeTs,
    });

    expect(sqlite.prepare('SELECT token_version FROM salespersons WHERE id = ?').get('sp-1').token_version).toBe(4);
    expect(sqlite.prepare('SELECT token_version FROM users WHERE id = ?').get('u-1').token_version).toBe(3);
    expect(sqlite.prepare('SELECT revoked_at FROM sales_sessions WHERE id = ?').get('ss-1a').revoked_at).toBe(revokeTs);
    expect(sqlite.prepare('SELECT revoked_at FROM user_sessions WHERE id = ?').get('us-1a').revoked_at).toBe(revokeTs);
    expect(sqlite.prepare('SELECT revoked FROM oauth_tokens WHERE id = ?').get('ot-1').revoked).toBe(1);
    expect(sqlite.prepare('SELECT used FROM oauth_authorization_codes WHERE id = ?').get('oac-1').used).toBe(1);
  });

  it('honors skip bump flags, handles empty inputs safely, and rolls back atomically with co-batched writes', async () => {
    expect(buildRevokeAllUserCredentialsStatements(null, { userId: 'u-1' })).toEqual([]);
    expect(buildRevokeAllUserCredentialsStatements(db, {})).toEqual([]);

    const revokeStmts = buildRevokeAllUserCredentialsStatements(db, {
      userId: 'u-1',
      skipUserTokenVersionBump: true,
      skipSalespersonTokenVersionBump: true,
      nowMs: 1_700_000_800_000,
    });
    // Co-batch with a failing assertion -> entire revocation rolls back atomically
    await expect(
      executeAtomicBatch(db, [
        ...revokeStmts,
        db.prepare("SELECT json_extract('not-json', '$')"),
      ])
    ).rejects.toThrow();

    expect(sqlite.prepare('SELECT revoked_at FROM user_sessions WHERE id = ?').get('us-1a').revoked_at).toBeNull();
    expect(sqlite.prepare('SELECT revoked FROM oauth_tokens WHERE id = ?').get('ot-1').revoked).toBe(0);

    // Executing skip-bump statements cleanly revokes sessions/OAuth while keeping token_versions unchanged
    await executeAtomicBatch(db, revokeStmts);
    expect(sqlite.prepare('SELECT token_version FROM users WHERE id = ?').get('u-1').token_version).toBe(2);
    expect(sqlite.prepare('SELECT token_version FROM salespersons WHERE id = ?').get('sp-1').token_version).toBe(3);
    expect(sqlite.prepare('SELECT revoked_at FROM user_sessions WHERE id = ?').get('us-1a').revoked_at).toBe(
      1_700_000_800_000
    );
    expect(sqlite.prepare('SELECT revoked FROM oauth_tokens WHERE id = ?').get('ot-1').revoked).toBe(1);
  });
});
