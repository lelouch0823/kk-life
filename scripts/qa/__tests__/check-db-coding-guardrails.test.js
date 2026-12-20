import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  SENSITIVE_TABLES,
  collectDbGuardrailViolations,
  findCrossRequestPromiseCacheViolations,
  findOnHandSilentClampMatches,
  findOutboxRawUserPayloadViolations,
  findSensitiveSelectStarMatches,
  findSoftDeleteIndexBreakerMatches,
  hasDoubleQuotedEmptyStringInSql,
  inspectMigrationSource,
  inspectProductionJsSource,
} from '../check-db-coding-guardrails.mjs';

describe('database coding static guardrails', () => {
  it('passes with zero violations on the current repository', () => {
    const report = collectDbGuardrailViolations();
    expect(report.checkedJsFiles).toBeGreaterThan(100);
    expect(report.checkedMigrations).toBeGreaterThanOrEqual(132);
    expect(report.violations).toEqual([]);
  });

  describe('Rule 1: sensitive-select-star (including JOIN & comma joins + expanded SENSITIVE_TABLES)', () => {
    it('covers all expanded sensitive tables', () => {
      for (const table of [
        'folders',
        'spaces',
        'webhooks',
        'erp_connections',
        'users',
        'salespersons',
        'api_keys',
        'ai_action_sessions',
        'settings',
        'systemsettings',
      ]) {
        expect(SENSITIVE_TABLES).toContain(table);
      }
    });

    it('flags bare SELECT *, JOIN escape, comma join, and alias.* on sensitive tables', () => {
      const badSource = `
        const q1 = db.prepare('SELECT * FROM folders WHERE id = ?');
        const q2 = db.prepare(\`SELECT s.*, f.storage_key FROM spaces s LEFT JOIN files f ON f.id = s.cover_file_id\`);
        const q3 = db.prepare(\`SELECT w.* FROM webhook_event_subscriptions wes JOIN webhooks w ON w.id = wes.webhook_id\`);
        const q4 = db.prepare('SELECT * FROM erp_connections ORDER BY created_at DESC');
        const q5 = db.prepare('SELECT * FROM files JOIN webhooks w ON w.id = files.id');
        const q6 = db.prepare('SELECT * FROM files, users WHERE files.created_by = users.id');
        const q7 = db.prepare('SELECT * FROM api_keys WHERE id = ?');
        const q8 = db.prepare('SELECT u.* FROM orders o INNER JOIN salespersons u ON u.id = o.salesperson_id');
        const q9 = db.prepare('SELECT * FROM ai_action_sessions WHERE user_id = ?');
        const q10 = db.prepare('SELECT * FROM SystemSettings WHERE "key" = ?');
      `;
      const violations = inspectProductionJsSource('functions/repositories/bad.js', badSource);
      const rules = violations.filter((v) => v.rule === 'sensitive-select-star');
      expect(rules).toHaveLength(10);
    });

    it('allows explicit column lists, COUNT(*), and non-sensitive table wildcards', () => {
      const goodSource = `
        const q1 = db.prepare('SELECT COUNT(*) as count FROM users');
        const q2 = db.prepare('SELECT f.* FROM files f JOIN folders fl ON fl.id = f.folder_id WHERE fl.is_deleted = 0');
        const q3 = db.prepare('SELECT id, name, CASE WHEN password IS NOT NULL THEN 1 ELSE 0 END AS has_password FROM folders WHERE id = ?');
        // Commented out: SELECT * FROM webhooks
      `;
      const violations = inspectProductionJsSource('functions/repositories/good.js', goodSource);
      expect(violations).toEqual([]);
      expect(findSensitiveSelectStarMatches('SELECT COUNT(*) FROM users')).toEqual([]);
    });
  });

  describe('Rule 2: double-quoted-empty-string-sql', () => {
    it('flags double-quoted empty strings inside SQL literals', () => {
      const badSource = `
        const q1 = db.prepare(\`SELECT phone FROM customers WHERE phone IN (\${ph}) AND phone != ""\`);
        const q2 = db.prepare('SELECT id FROM customers WHERE company != ""');
      `;
      const violations = inspectProductionJsSource('functions/routes/bad.js', badSource);
      const rules = violations.filter((v) => v.rule === 'double-quoted-empty-string-sql');
      expect(rules).toHaveLength(2);
    });

    it('ignores JS empty string expressions inside template interpolations and valid single-quoted SQL', () => {
      const goodSource = `
        const clause = flag ? "AND active = 1" : "";
        const q1 = db.prepare(\`SELECT phone FROM customers WHERE phone != '' \${clause || ""}\`);
        const q2 = db.prepare("SELECT id FROM orders WHERE note != ''");
      `;
      const violations = inspectProductionJsSource('functions/routes/good.js', goodSource);
      expect(violations).toEqual([]);
      expect(
        hasDoubleQuotedEmptyStringInSql("SELECT '' AS empty_str, '\"\"' AS literal_quotes")
      ).toBe(false);
      expect(hasDoubleQuotedEmptyStringInSql('SELECT id FROM customers WHERE company != ""')).toBe(
        true
      );
    });
  });

  describe('Rule 3: migration-trigger-mixed-alter', () => {
    it('flags migrations > 0113 that mix CREATE TRIGGER and ALTER TABLE', () => {
      const badMigration = `
        ALTER TABLE orders ADD COLUMN foo TEXT;
        CREATE TRIGGER trg_foo AFTER INSERT ON orders BEGIN SELECT 1; END;
      `;
      const violations = inspectMigrationSource('0118_bad_mixed.sql', badMigration);
      expect(violations).toHaveLength(1);
      expect(violations[0].rule).toBe('migration-trigger-mixed-alter');
    });

    it('allows separate trigger or alter migrations > 0113 and grandfathers <= 0113', () => {
      const triggerOnly = `
        -- Comment mentioning ALTER TABLE should not trigger violation
        DROP TRIGGER IF EXISTS trg_demo;
        CREATE TRIGGER trg_demo AFTER INSERT ON orders BEGIN SELECT 1; END;
      `;
      const alterOnly = 'ALTER TABLE oauth_tokens ADD COLUMN extra TEXT;';
      const historicalMixed = `
        ALTER TABLE products ADD COLUMN x TEXT;
        CREATE TRIGGER trg_legacy AFTER INSERT ON products BEGIN SELECT 1; END;
      `;
      expect(inspectMigrationSource('0118_triggers_only.sql', triggerOnly)).toEqual([]);
      expect(inspectMigrationSource('0118_alter_only.sql', alterOnly)).toEqual([]);
      expect(inspectMigrationSource('0041_legacy.sql', historicalMixed)).toEqual([]);
    });
  });

  describe('Rule 4: unwrapped-max-nullable-numeric', () => {
    it('flags unwrapped MAX(cost_price and MAX(stock_quantity in SQL', () => {
      const badSource = `
        const q1 = db.prepare('UPDATE product_variants SET cost_price = MAX(cost_price, 0) WHERE id = ?');
        const q2 = db.prepare('SELECT MAX(pv.stock_quantity, 0) FROM product_variants pv');
      `;
      const violations = inspectProductionJsSource('functions/services/bad.js', badSource);
      const rules = violations.filter((v) => v.rule === 'unwrapped-max-nullable-numeric');
      expect(rules).toHaveLength(2);
    });

    it('allows COALESCE-wrapped cost_price and stock_quantity as well as JS Math.max', () => {
      const goodSource = `
        const stock = Math.max(0, Number(v.stock_quantity) || 0);
        const q1 = db.prepare('UPDATE product_variants SET cost_price = MAX(COALESCE(cost_price, 0), 0), stock_quantity = MAX(COALESCE(stock_quantity, 0) - ?, 0)');
      `;
      const violations = inspectProductionJsSource('functions/services/good.js', goodSource);
      expect(violations).toEqual([]);
    });
  });

  describe('Rule 5: soft-delete-index-breaker', () => {
    it('flags COALESCE/IFNULL(is_deleted) and is_deleted IS NULL OR is_deleted = 0 regressions', () => {
      const badSource = `
        const q1 = db.prepare('SELECT id FROM files WHERE COALESCE(is_deleted, 0) = 0');
        const q2 = db.prepare('SELECT id FROM files f WHERE IFNULL(f.is_deleted, 0) = 0');
        const q3 = db.prepare('SELECT id FROM folders WHERE is_deleted IS NULL OR is_deleted = 0');
        const q4 = db.prepare('SELECT id FROM folders fl WHERE fl.is_deleted = 0 OR fl.is_deleted IS NULL');
      `;
      const violations = inspectProductionJsSource('functions/repositories/soft-del.js', badSource);
      const rules = violations.filter((v) => v.rule === 'soft-delete-index-breaker');
      expect(rules).toHaveLength(4);
      expect(findSoftDeleteIndexBreakerMatches('SELECT id FROM files WHERE is_deleted = 0')).toEqual(
        []
      );
    });
  });

  describe('Rule 6: on-hand-silent-clamp', () => {
    it('flags MAX(0, on_hand) and SET on_hand = MAX(...) while allowing available & shortage expressions', () => {
      expect(
        findOnHandSilentClampMatches(
          'UPDATE inventory_balances SET on_hand = MAX(0, COALESCE(on_hand, 0) - ?) WHERE variant_id = ?'
        ).length
      ).toBeGreaterThan(0);
      expect(
        findOnHandSilentClampMatches('SELECT MAX(0, ib.on_hand) FROM inventory_balances ib').length
      ).toBeGreaterThan(0);
      expect(
        findOnHandSilentClampMatches(
          'SELECT MAX(COALESCE(ib.on_hand, 0) - COALESCE(ib.reserved, 0), 0) AS available FROM inventory_balances ib'
        )
      ).toEqual([]);
      expect(
        findOnHandSilentClampMatches(
          'SELECT MAX(vdp.total_demand - COALESCE(MAX(COALESCE(ib.on_hand, 0)), 0), 0) AS shortage FROM inventory_balances ib'
        )
      ).toEqual([]);
    });
  });

  describe('Rule 7: cross-request-promise-cache', () => {
    it('flags module-level let/Map/WeakMap caching inflight Promises across Workers requests', () => {
      const badSource = `
        let inFlightBuild = null;
        const dbCache = new WeakMap();
        const memMap = new Map();

        export async function load(db) {
          inFlightBuild = fetchData().then((x) => x);
          const fetchPromise = Promise.resolve(1);
          dbCache.set(db, { inflight: fetchPromise });
          memMap.set('k', new Promise((r) => r(1)));
          return inFlightBuild;
        }
      `;
      const violations = findCrossRequestPromiseCacheViolations('functions/services/bad-cache.js', badSource);
      expect(violations.length).toBeGreaterThanOrEqual(3);
      expect(violations.every((v) => v.rule === 'cross-request-promise-cache')).toBe(true);
    });

    it('allows module-level synchronous data caches and numeric lease timestamps', () => {
      const goodSource = `
        const memo = new Map();
        let lastLeaseAt = 0;
        export function putCache(key, data) {
          lastLeaseAt = Date.now() + 5000;
          memo.set(key, { data, expiresAt: lastLeaseAt });
        }
      `;
      expect(findCrossRequestPromiseCacheViolations('functions/lib/cache/good.js', goodSource)).toEqual([]);
    });
  });

  describe('Rule 8: outbox-raw-user-payload', () => {
    it('flags passing raw c.get("user") into publishDomainEvent or Outbox payload', () => {
      const badSource = `
        export async function handle(c) {
          const user = c.get('user');
          await publishDomainEvent(c, {
            event_type: 'file_uploaded',
            payload: { user },
          });
          await publishDomainEventsAndPoll(c, [
            { event_type: 'file_uploaded', payload: { actor: c.get('user') } },
          ]);
        }
      `;
      const violations = findOutboxRawUserPayloadViolations('functions/routes/bad-outbox.js', badSource);
      expect(violations.length).toBeGreaterThanOrEqual(2);
      expect(violations.every((v) => v.rule === 'outbox-raw-user-payload')).toBe(true);
    });

    it('allows projected actors via toSafeEventActor(user) or explicit safe fields', () => {
      const goodSource = `
        export async function handle(c) {
          const user = c.get('user');
          await publishDomainEventsAndPoll(c, [
            {
              event_type: 'file_uploaded',
              payload: {
                user: toSafeEventActor(user),
                uploader: user.name || user.id,
              },
            },
          ]);
        }
      `;
      expect(findOutboxRawUserPayloadViolations('functions/routes/good-outbox.js', goodSource)).toEqual([]);
    });
  });

  describe('Rule 9: legacy-scripts-migrations-forbidden', () => {
    it('flags any .sql file inside deprecated scripts/migrations/', () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kk-db-guard-'));
      try {
        fs.mkdirSync(path.join(tmpRoot, 'functions'), { recursive: true });
        fs.mkdirSync(path.join(tmpRoot, 'migrations'), { recursive: true });
        fs.mkdirSync(path.join(tmpRoot, 'scripts', 'migrations'), { recursive: true });
        fs.writeFileSync(
          path.join(tmpRoot, 'scripts', 'migrations', '0999_legacy.sql'),
          'SELECT 1;'
        );
        const report = collectDbGuardrailViolations({ rootDir: tmpRoot });
        expect(report.violations).toEqual([
          expect.objectContaining({
            rule: 'legacy-scripts-migrations-forbidden',
            file: 'scripts/migrations/0999_legacy.sql',
          }),
        ]);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });
  });
});
