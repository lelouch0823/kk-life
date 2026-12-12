import { describe, expect, it } from 'vitest';
import {
  collectDbGuardrailViolations,
  findSensitiveSelectStarMatches,
  hasDoubleQuotedEmptyStringInSql,
  inspectMigrationSource,
  inspectProductionJsSource,
} from '../check-db-coding-guardrails.mjs';

describe('database coding static guardrails', () => {
  it('passes with zero violations on the current repository', () => {
    const report = collectDbGuardrailViolations();
    expect(report.checkedJsFiles).toBeGreaterThan(100);
    expect(report.checkedMigrations).toBeGreaterThanOrEqual(119);
    expect(report.violations).toEqual([]);
  });

  describe('Rule 1: sensitive-select-star', () => {
    it('flags bare SELECT * and alias.* on folders, spaces, webhooks, erp_connections', () => {
      const badSource = `
        const q1 = db.prepare('SELECT * FROM folders WHERE id = ?');
        const q2 = db.prepare(\`SELECT s.*, f.storage_key FROM spaces s LEFT JOIN files f ON f.id = s.cover_file_id\`);
        const q3 = db.prepare(\`SELECT w.* FROM webhook_event_subscriptions wes JOIN webhooks w ON w.id = wes.webhook_id\`);
        const q4 = db.prepare('SELECT * FROM erp_connections ORDER BY created_at DESC');
      `;
      const violations = inspectProductionJsSource('functions/repositories/bad.js', badSource);
      const rules = violations.filter((v) => v.rule === 'sensitive-select-star');
      expect(rules).toHaveLength(4);
    });

    it('allows explicit column lists, COUNT(*), and non-sensitive table wildcards', () => {
      const goodSource = `
        const q1 = db.prepare('SELECT COUNT(*) as count FROM spaces');
        const q2 = db.prepare('SELECT f.* FROM files f JOIN folders fl ON fl.id = f.folder_id WHERE fl.is_deleted = 0');
        const q3 = db.prepare('SELECT id, name, CASE WHEN password IS NOT NULL THEN 1 ELSE 0 END AS has_password FROM folders WHERE id = ?');
        // Commented out: SELECT * FROM webhooks
      `;
      const violations = inspectProductionJsSource('functions/repositories/good.js', goodSource);
      expect(violations).toEqual([]);
      expect(findSensitiveSelectStarMatches('SELECT COUNT(*) FROM folders')).toEqual([]);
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
      expect(hasDoubleQuotedEmptyStringInSql("SELECT '' AS empty_str, '\"\"' AS literal_quotes")).toBe(false);
      expect(hasDoubleQuotedEmptyStringInSql('SELECT id FROM customers WHERE company != ""')).toBe(true);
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
});
