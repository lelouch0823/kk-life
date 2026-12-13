import { describe, expect, it, vi } from 'vitest';
import {
  SalesSessionRepository,
  generateSalesRefreshToken,
  hashSalesRefreshToken,
} from '../SalesSessionRepository.js';

function createInMemorySessionDb() {
  const rows = new Map();

  const makeStmt = (sql, boundArgs = []) => ({
    sql,
    boundArgs,
    bind(...args) {
      return makeStmt(sql, args);
    },
    async run() {
      if (sql.includes('INSERT INTO sales_sessions')) {
        const [
          id,
          familyId,
          salespersonId,
          refreshTokenHash,
          tokenVersion,
          deviceLabel,
          userAgent,
          ipAddress,
          expiresAt,
          lastUsedAt,
          createdAt,
        ] = boundArgs;
        rows.set(id, {
          id,
          family_id: familyId,
          salesperson_id: salespersonId,
          refresh_token_hash: refreshTokenHash,
          token_version: tokenVersion,
          device_label: deviceLabel,
          user_agent: userAgent,
          ip_address: ipAddress,
          expires_at: expiresAt,
          rotated_at: null,
          revoked_at: null,
          revoke_reason: null,
          last_used_at: lastUsedAt,
          created_at: createdAt,
        });
        return { success: true, meta: { changes: 1 } };
      }

      if (sql.includes('WHERE family_id = ?')) {
        const [timestamp, reason, familyId] = boundArgs;
        let changes = 0;
        for (const row of rows.values()) {
          if (row.family_id === familyId && row.revoked_at === null) {
            row.revoked_at = timestamp;
            row.revoke_reason = reason;
            changes += 1;
          }
        }
        return { success: true, meta: { changes } };
      }

      if (sql.includes('WHERE id = ?') && sql.includes('AND salesperson_id = ?')) {
        const [timestamp, reason, id, salespersonId] = boundArgs;
        const row = rows.get(id);
        if (row && row.salesperson_id === salespersonId && row.revoked_at === null) {
          row.revoked_at = timestamp;
          row.revoke_reason = reason;
          return { success: true, meta: { changes: 1 } };
        }
        return { success: true, meta: { changes: 0 } };
      }

      if (sql.includes('WHERE salesperson_id = ?') && sql.includes('SET revoked_at = ?')) {
        const [timestamp, reason, salespersonId] = boundArgs;
        let changes = 0;
        for (const row of rows.values()) {
          if (row.salesperson_id === salespersonId && row.revoked_at === null) {
            row.revoked_at = timestamp;
            row.revoke_reason = reason;
            changes += 1;
          }
        }
        return { success: true, meta: { changes } };
      }

      if (sql.includes('DELETE FROM sales_sessions')) {
        const [cutoff] = boundArgs;
        let changes = 0;
        for (const [id, row] of rows.entries()) {
          if (row.expires_at < cutoff || (row.revoked_at !== null && row.revoked_at < cutoff)) {
            rows.delete(id);
            changes += 1;
          }
        }
        return { success: true, meta: { changes } };
      }

      return { success: true, meta: { changes: 0 } };
    },
    async first() {
      if (sql.includes('WHERE refresh_token_hash = ?')) {
        const [hash] = boundArgs;
        for (const row of rows.values()) {
          if (row.refresh_token_hash === hash) return { ...row };
        }
        return null;
      }
      if (sql.includes('WHERE id = ?') && sql.includes('AND revoked_at IS NULL')) {
        const [id, salespersonId, currentTime] = boundArgs;
        const row = rows.get(id);
        if (
          row &&
          row.salesperson_id === salespersonId &&
          row.revoked_at === null &&
          row.rotated_at === null &&
          row.expires_at > currentTime
        ) {
          return { ...row };
        }
        return null;
      }
      return null;
    },
    async all() {
      if (sql.includes('FROM sales_sessions') && sql.includes('ORDER BY last_used_at DESC')) {
        const [salespersonId, currentTime, limit] = boundArgs;
        const list = [...rows.values()]
          .filter(
            (row) =>
              row.salesperson_id === salespersonId &&
              row.revoked_at === null &&
              row.rotated_at === null &&
              row.expires_at > currentTime
          )
          .sort((a, b) => b.last_used_at - a.last_used_at)
          .slice(0, limit);
        return { results: list };
      }
      return { results: [] };
    },
  });

  return {
    rows,
    prepare: vi.fn((sql) => makeStmt(sql)),
    batch: vi.fn(async (statements) => {
      // Simulate atomic D1 batch for rotate(): UPDATE -> assert changes()=1 -> INSERT
      const [updateStmt, assertStmt, insertStmt] = statements;
      const args = updateStmt.boundArgs;
      const hasReplacedBy = args.length >= 6;
      const [timestamp, lastUsedAt, replacedByOrPrevId, prevIdOrSpId, spIdOrNow, maybeNow] = args;
      const replacedBySessionId = hasReplacedBy ? replacedByOrPrevId : null;
      const prevId = hasReplacedBy ? prevIdOrSpId : replacedByOrPrevId;
      const salespersonId = hasReplacedBy ? spIdOrNow : prevIdOrSpId;
      const nowCheck = hasReplacedBy ? maybeNow : spIdOrNow;
      const existing = rows.get(prevId);
      const canRotate =
        existing &&
        existing.salesperson_id === salespersonId &&
        existing.rotated_at === null &&
        existing.revoked_at === null &&
        existing.expires_at > nowCheck;

      if (!canRotate && assertStmt.sql.includes("CASE WHEN changes() = 1 THEN '{}' ELSE 'not-json'")) {
        throw new Error('D1_ERROR: malformed JSON');
      }

      existing.rotated_at = timestamp;
      existing.last_used_at = lastUsedAt;
      if (hasReplacedBy) {
        existing.replaced_by_session_id = replacedBySessionId;
      }
      await insertStmt.run();
      return [{ success: true }, { success: true }, { success: true }];
    }),
  };
}

describe('SalesSessionRepository (stateful dual-token & reuse detection)', () => {
  it('generates high-entropy refresh tokens and hashes with domain separation and pepper', async () => {
    const tokenA = generateSalesRefreshToken();
    const tokenB = generateSalesRefreshToken();

    expect(tokenA).not.toBe(tokenB);
    expect(tokenA.length).toBeGreaterThanOrEqual(40);

    const hashA1 = await hashSalesRefreshToken(tokenA, 'pepper-1');
    const hashA2 = await hashSalesRefreshToken(tokenA, 'pepper-1');
    const hashDifferentPepper = await hashSalesRefreshToken(tokenA, 'pepper-2');

    expect(hashA1).toMatch(/^[a-f0-9]{64}$/);
    expect(hashA1).toBe(hashA2);
    expect(hashA1).not.toBe(hashDifferentPepper);
    expect(hashA1).not.toContain(tokenA);
  });

  it('performs atomic rotation, detects concurrent/replayed rotation conflict, and revokes entire family', async () => {
    const db = createInMemorySessionDb();
    const repo = new SalesSessionRepository(db);
    const nowMs = Date.now();
    const futureMs = nowMs + 14 * 24 * 3600 * 1000;

    const raw1 = generateSalesRefreshToken();
    const hash1 = await hashSalesRefreshToken(raw1, 'pep');
    await repo.create({
      id: 'sess-1',
      familyId: 'fam-1',
      salespersonId: 'sp-1',
      refreshTokenHash: hash1,
      tokenVersion: 1,
      deviceLabel: 'iPhone · Safari',
      ipAddress: '10.0.0.1',
      expiresAt: futureMs,
      createdAt: nowMs,
    });

    // 另一条独立设备会话家族（不应受 fam-1 熔断影响）
    await repo.create({
      id: 'sess-other',
      familyId: 'fam-2',
      salespersonId: 'sp-1',
      refreshTokenHash: await hashSalesRefreshToken('other-token', 'pep'),
      tokenVersion: 1,
      deviceLabel: 'iPad · Safari',
      expiresAt: futureMs,
      createdAt: nowMs,
    });

    // 1. 正常轮换 sess-1 -> sess-2
    const hash2 = await hashSalesRefreshToken(generateSalesRefreshToken(), 'pep');
    const rotated = await repo.rotate({
      previousSessionId: 'sess-1',
      familyId: 'fam-1',
      salespersonId: 'sp-1',
      nextSessionId: 'sess-2',
      nextRefreshTokenHash: hash2,
      tokenVersion: 1,
      deviceLabel: 'iPhone · Safari',
      expiresAt: futureMs,
      timestamp: nowMs + 1000,
    });

    expect(rotated.rotated).toBe(true);
    expect(rotated.session.id).toBe('sess-2');
    expect(await repo.findActiveById('sess-1', 'sp-1', nowMs + 1000)).toBeNull();
    expect(await repo.findActiveById('sess-2', 'sp-1', nowMs + 1000)).toMatchObject({ id: 'sess-2' });

    // 2. 重放已轮换的旧 sess-1 触发原子冲突
    const replay = await repo.rotate({
      previousSessionId: 'sess-1',
      familyId: 'fam-1',
      salespersonId: 'sp-1',
      nextSessionId: 'sess-replay',
      nextRefreshTokenHash: 'hash-replay',
      tokenVersion: 1,
      expiresAt: futureMs,
      timestamp: nowMs + 2000,
    });
    expect(replay).toEqual({ rotated: false, conflict: true });

    // 3. 触发家族熔断后，fam-1 下的 sess-2 立即失效，fam-2 仍保持活跃
    await repo.revokeFamily('fam-1', 'reuse_detected', nowMs + 2500);
    expect(await repo.findActiveById('sess-2', 'sp-1', nowMs + 2500)).toBeNull();
    const activeSessions = await repo.listActiveBySalesperson('sp-1', nowMs + 2500);
    expect(activeSessions.map((s) => s.id)).toEqual(['sess-other']);
  });

  it('supports single-device revoke and full-account revokeAllForSalesperson', async () => {
    const db = createInMemorySessionDb();
    const repo = new SalesSessionRepository(db);
    const nowMs = Date.now();
    const futureMs = nowMs + 60_000;

    await repo.create({
      id: 's1',
      familyId: 'f1',
      salespersonId: 'sp-1',
      refreshTokenHash: 'h1',
      expiresAt: futureMs,
      createdAt: nowMs,
    });
    await repo.create({
      id: 's2',
      familyId: 'f2',
      salespersonId: 'sp-1',
      refreshTokenHash: 'h2',
      expiresAt: futureMs,
      createdAt: nowMs + 10,
    });

    expect(await repo.revokeById('s1', 'sp-1', 'manual_revoke', nowMs + 20)).toBe(true);
    expect((await repo.listActiveBySalesperson('sp-1', nowMs + 20)).map((s) => s.id)).toEqual(['s2']);

    expect(await repo.revokeAllForSalesperson('sp-1', 'logout_all', nowMs + 30)).toBe(true);
    expect(await repo.listActiveBySalesperson('sp-1', nowMs + 30)).toEqual([]);
  });
});
