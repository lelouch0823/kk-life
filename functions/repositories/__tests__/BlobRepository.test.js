// @vitest-environment node
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BlobRepository } from '../BlobRepository.js';

/** 创建语句 mock（含 first/all/run） */
function createStatement(overrides = {}) {
  const statement = {
    params: [],
    bind: vi.fn((...params) => {
      statement.params = params;
      return statement;
    }),
    first: vi.fn(async () => null),
    all: vi.fn(async () => ({ results: [] })),
    run: vi.fn(async () => ({ success: true, meta: { changes: 1 } })),
    ...overrides,
  };
  return statement;
}

function createRealSqliteBlobDb() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE blobs (
      content_hash TEXT PRIMARY KEY,
      size INTEGER NOT NULL,
      mime_type TEXT,
      ref_count INTEGER DEFAULT 1,
      created_at INTEGER NOT NULL,
      gc_eligible_at INTEGER,
      storage_key TEXT,
      gc_state TEXT NOT NULL DEFAULT 'active',
      gc_lease_until INTEGER,
      gc_token TEXT
    );
  `);

  function run(sql, params, mode) {
    const stmt = sqlite.prepare(sql);
    if (mode === 'first') return stmt.get(...params) || null;
    if (mode === 'all') return { success: true, results: stmt.all(...params) };
    const info = stmt.run(...params);
    return { success: true, meta: { changes: Number(info.changes || 0) } };
  }

  return {
    sqlite,
    prepare(sql) {
      let bound = [];
      const statement = {
        sql,
        get params() {
          return bound;
        },
        bind(...params) {
          bound = params;
          return statement;
        },
        first: async () => run(sql, bound, 'first'),
        all: async () => run(sql, bound, 'all'),
        run: async () => run(sql, bound, 'run'),
      };
      return statement;
    },
    async batch(statements) {
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        const results = [];
        for (const stmt of statements) {
          const upper = stmt.sql.trim().toUpperCase();
          if (upper.startsWith('SELECT')) {
            results.push(run(stmt.sql, stmt.params, 'all'));
          } else {
            results.push(run(stmt.sql, stmt.params, 'run'));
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
}

describe('BlobRepository', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  // ==========================================
  // findByHash
  // ==========================================
  describe('findByHash', () => {
    it('返回匹配的 blob 记录（含 0123_ 两阶段墓碑列）', async () => {
      const stmt = createStatement({
        first: vi.fn(async () => ({
          content_hash: 'abc123',
          size: 1024,
          mime_type: 'image/jpeg',
          ref_count: 3,
          gc_eligible_at: null,
          storage_key: 'abc123',
          gc_state: 'active',
          gc_lease_until: null,
          gc_token: null,
        })),
      });
      const db = { prepare: vi.fn(() => stmt) };
      const repo = new BlobRepository(db);

      const result = await repo.findByHash('abc123');

      expect(result).not.toBeNull();
      expect(result.content_hash).toBe('abc123');
      expect(result.size).toBe(1024);
      expect(result.mime_type).toBe('image/jpeg');
      expect(result.ref_count).toBe(3);
      expect(result.storage_key).toBe('abc123');
      expect(result.gc_state).toBe('active');
      expect(db.prepare.mock.calls[0][0]).toContain('storage_key, gc_state, gc_lease_until, gc_token');
      expect(stmt.bind).toHaveBeenCalledWith('abc123');
    });

    it('blob 不存在时返回 null', async () => {
      const stmt = createStatement({ first: vi.fn(async () => null) });
      const db = { prepare: vi.fn(() => stmt) };
      const repo = new BlobRepository(db);

      const result = await repo.findByHash('nonexistent');

      expect(result).toBeNull();
    });

    it('哈希为空时直接返回 null（不查询数据库）', async () => {
      const db = { prepare: vi.fn() };
      const repo = new BlobRepository(db);

      const result = await repo.findByHash('');

      expect(result).toBeNull();
      expect(db.prepare).not.toHaveBeenCalled();
    });

    it('哈希为 null 时直接返回 null', async () => {
      const db = { prepare: vi.fn() };
      const repo = new BlobRepository(db);

      const result = await repo.findByHash(null);

      expect(result).toBeNull();
      expect(db.prepare).not.toHaveBeenCalled();
    });
  });

  // ==========================================
  // create
  // ==========================================
  describe('create', () => {
    it('创建 blob 记录（初始引用计数为 1，默认 storage_key = content_hash）', async () => {
      const now = 1710000000000;
      vi.spyOn(Date, 'now').mockReturnValue(now);

      const stmt = createStatement();
      const db = { prepare: vi.fn(() => stmt) };
      const repo = new BlobRepository(db);

      const created = await repo.create('abc123', 2048, 'image/png');

      expect(created).toEqual({ id: 'abc123', storageKey: 'abc123', inserted: true });
      expect(db.prepare.mock.calls[0][0]).toContain('INSERT INTO blobs');
      expect(db.prepare.mock.calls[0][0]).toContain('storage_key, gc_state');
      expect(stmt.params).toEqual(['abc123', 2048, 'image/png', now, 'abc123']);
      expect(stmt.run).toHaveBeenCalled();
    });
  });

  // ==========================================
  // incrementRefCount
  // ==========================================
  describe('incrementRefCount', () => {
    it('增加引用计数并拒绝 deleting 状态的墓碑行', async () => {
      const stmt = createStatement();
      const db = { prepare: vi.fn(() => stmt) };
      const repo = new BlobRepository(db);

      await expect(repo.incrementRefCount('abc123')).resolves.toBe(true);

      expect(db.prepare.mock.calls[0][0]).toContain('ref_count = ref_count + 1');
      expect(db.prepare.mock.calls[0][0]).toContain("AND gc_state != 'deleting'");
      expect(stmt.params).toEqual(['abc123']);
      expect(stmt.run).toHaveBeenCalled();
    });
  });

  // ==========================================
  // decrementRefCount
  // ==========================================
  describe('decrementRefCount', () => {
    it('原子减少引用计数并返回更新后的记录', async () => {
      const updateStmt = createStatement();
      const selectStmt = createStatement({
        all: vi.fn(async () => ({ results: [{ ref_count: 2 }] })),
      });

      const db = {
        prepare: vi.fn().mockReturnValueOnce(updateStmt).mockReturnValueOnce(selectStmt),
        batch: vi.fn(async () => [
          { success: true, meta: { changes: 1 } },
          { results: [{ ref_count: 2 }] },
        ]),
      };
      const repo = new BlobRepository(db);

      const result = await repo.decrementRefCount('abc123');

      expect(db.prepare).toHaveBeenCalledTimes(2);
      expect(db.prepare.mock.calls[0][0]).toContain('ref_count = ref_count - 1');
      expect(db.prepare.mock.calls[1][0]).toContain('SELECT ref_count FROM blobs');
      expect(db.batch).toHaveBeenCalledTimes(1);
      expect(result).toEqual({ ref_count: 2 });
    });

    it('blob 不存在时返回 null', async () => {
      const updateStmt = createStatement();
      const selectStmt = createStatement();

      const db = {
        prepare: vi.fn().mockReturnValueOnce(updateStmt).mockReturnValueOnce(selectStmt),
        batch: vi.fn(async () => [{ success: true, meta: { changes: 0 } }, { results: [] }]),
      };
      const repo = new BlobRepository(db);

      const result = await repo.decrementRefCount('nonexistent');

      expect(result).toBeNull();
    });
  });

  // ==========================================
  // 真实 SQLite：两阶段墓碑锁与 ABA 并发上传隔离
  // ==========================================
  describe('two-phase tombstone GC & ABA protection (real SQLite)', () => {
    it('completes two-phase GC cleanly and recovers expired deleting leases', async () => {
      let clock = 10_000;
      const db = createRealSqliteBlobDb();
      const repo = new BlobRepository(db, { now: () => clock });

      await repo.create('hash-gc', 512, 'image/webp');
      const dec = await repo.decrementRefCountWithStatus('hash-gc', { graceMs: 60_000 });
      expect(dec).toEqual({ row: { ref_count: 0 }, markedForGc: true });

      const pendingRow = await repo.findByHash('hash-gc');
      expect(pendingRow).toMatchObject({
        ref_count: 0,
        gc_state: 'pending_gc',
        gc_eligible_at: 70_000,
        storage_key: 'hash-gc',
      });

      // 宽限期内不得被认领
      expect(await repo.claimBlobsForGc({ nowTs: 69_999, leaseMs: 30_000, gcToken: 'tok-0' })).toEqual(
        []
      );

      // 到期后被 worker-1 认领进入 deleting 状态
      const claimed = await repo.claimBlobsForGc({
        nowTs: 70_000,
        leaseMs: 30_000,
        gcToken: 'tok-1',
      });
      expect(claimed).toEqual([
        { content_hash: 'hash-gc', storage_key: 'hash-gc', gc_token: 'tok-1' },
      ]);

      // 租约未过期时 worker-2 无法抢占，incrementRefCount 也被拒绝
      expect(await repo.claimBlobsForGc({ nowTs: 85_000, leaseMs: 30_000, gcToken: 'tok-2' })).toEqual(
        []
      );
      expect(await repo.incrementRefCount('hash-gc')).toBe(false);

      // 归还租约只允许下一轮 GC 重领，绝不允许上传复用可能已删除的物理键。
      await repo.releaseBlobGcLease('hash-gc', 'tok-1');
      const afterRelease = await repo.findByHash('hash-gc');
      expect(afterRelease).toMatchObject({
        gc_state: 'deleting',
        gc_token: null,
        gc_lease_until: null,
      });
      expect(await repo.claimActiveBlobReturning('hash-gc')).toBeNull();
      expect(await repo.incrementRefCount('hash-gc')).toBe(false);
      expect(
        await repo.replaceDeletingBlobWithNewPhysicalKey({
          contentHash: 'hash-gc',
          storageKey: afterRelease.storage_key,
          size: 512,
          mimeType: 'image/webp',
        })
      ).toBe(false);
      expect(await repo.completeBlobGc('hash-gc', 'tok-1')).toBe(false);

      // 重新认领后模拟 worker-2 崩溃超时，由 worker-3 在租约过期后接管并终结
      expect(
        await repo.claimBlobsForGc({ nowTs: 86_000, leaseMs: 10_000, gcToken: 'tok-2' })
      ).toHaveLength(1);
      const reclaimed = await repo.claimBlobsForGc({
        nowTs: 96_000,
        leaseMs: 10_000,
        gcToken: 'tok-3',
      });
      expect(reclaimed).toEqual([
        { content_hash: 'hash-gc', storage_key: 'hash-gc', gc_token: 'tok-3' },
      ]);
      // 旧令牌无法释放或终结新租约
      await repo.releaseBlobGcLease('hash-gc', 'tok-2');
      expect(await repo.completeBlobGc('hash-gc', 'tok-2')).toBe(false);
      // 正确令牌终结删除
      expect(await repo.completeBlobGc('hash-gc', 'tok-3')).toBe(true);
      expect(await repo.findByHash('hash-gc')).toBeNull();
    });

    it('eliminates CAS ABA race when concurrent upload replaces deleting blob with immutable physical key', async () => {
      const db = createRealSqliteBlobDb();
      const repo = new BlobRepository(db, { now: () => 50_000 });

      await repo.create('hash-aba', 1024, 'image/png');
      await repo.decrementRefCount('hash-aba', { graceMs: 0 });
      const claimed = await repo.claimBlobsForGc({
        nowTs: 50_001,
        leaseMs: 60_000,
        gcToken: 'gc-tok-old',
      });
      expect(claimed).toEqual([
        { content_hash: 'hash-aba', storage_key: 'hash-aba', gc_token: 'gc-tok-old' },
      ]);

      // 并发同内容上传：incrementRefCount 返回 false -> 上传新物理键 -> 原子替换 deleting 行
      expect(await repo.incrementRefCount('hash-aba')).toBe(false);
      const replaced = await repo.replaceDeletingBlobWithNewPhysicalKey({
        contentHash: 'hash-aba',
        storageKey: 'cas/hash-aba/uuid-new-1',
        size: 1024,
        mimeType: 'image/png',
        nowTs: 50_002,
      });
      expect(replaced).toBe(true);

      // 迟到的旧 GC 进程删完旧 R2 key ('hash-aba') 后调用 completeBlobGc 必然命中 0 行
      expect(await repo.completeBlobGc('hash-aba', 'gc-tok-old')).toBe(false);

      // 新上传的 blob 行与新不可变物理键完好无损
      const liveRow = await repo.findByHash('hash-aba');
      expect(liveRow).toMatchObject({
        content_hash: 'hash-aba',
        storage_key: 'cas/hash-aba/uuid-new-1',
        ref_count: 1,
        gc_state: 'active',
        gc_eligible_at: null,
        gc_lease_until: null,
        gc_token: null,
      });
    });

    it('separates eligibleBeforeTs cutoff from real-clock nowTs so gc_lease_until uses nowTs + leaseMs without grace-period offset', async () => {
      const db = createRealSqliteBlobDb();
      const nowTs = 1_000_000;
      const graceMs = 600_000;
      const cutoff = nowTs - graceMs; // 400_000
      const repo = new BlobRepository(db, { now: () => 300_000 });

      // 创建并归零（gc_eligible_at = 300_000 <= cutoff）
      await repo.create('hash-sep-old', 256, 'image/webp');
      await repo.decrementRefCountWithStatus('hash-sep-old', { graceMs: 0 });

      // 另一条在宽限期内（gc_eligible_at = 500_000 > cutoff）
      const recentRepo = new BlobRepository(db, { now: () => 500_000 });
      await recentRepo.create('hash-sep-recent', 256, 'image/webp');
      await recentRepo.decrementRefCountWithStatus('hash-sep-recent', { graceMs: 0 });

      const claimed = await repo.claimBlobsForGc({
        nowTs,
        eligibleBeforeTs: cutoff,
        leaseMs: 60_000,
        gcToken: 'tok-sep-1',
      });
      expect(claimed).toEqual([
        { content_hash: 'hash-sep-old', storage_key: 'hash-sep-old', gc_token: 'tok-sep-1' },
      ]);

      // gc_lease_until 必须严格等于真实时钟 nowTs + leaseMs（1_060_000），无 -graceMs 偏移
      const claimedRow = await repo.findByHash('hash-sep-old');
      expect(claimedRow.gc_lease_until).toBe(nowTs + 60_000);

      // 在真实时钟 nowTs + 30_000（租约期内），即使另一个 worker 传同样 cutoff 也绝不能抢占
      expect(
        await repo.claimBlobsForGc({
          nowTs: nowTs + 30_000,
          eligibleBeforeTs: cutoff + 30_000,
          leaseMs: 60_000,
          gcToken: 'tok-sep-2',
        })
      ).toEqual([]);

      // 超过 nowTs + 60_000 租约到期后，worker-2 可正常接管
      const reclaimed = await repo.claimBlobsForGc({
        nowTs: nowTs + 60_000,
        eligibleBeforeTs: cutoff + 60_000,
        leaseMs: 60_000,
        gcToken: 'tok-sep-2',
      });
      expect(reclaimed).toEqual([
        { content_hash: 'hash-sep-old', storage_key: 'hash-sep-old', gc_token: 'tok-sep-2' },
      ]);
    });
  });
});
