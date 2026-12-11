import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { sanitizeFts5Query } from '../fts.js';

describe('sanitizeFts5Query', () => {
  it('strips FTS5 syntax characters including { } . @ / quote and %', () => {
    expect(sanitizeFts5Query('{name spu}: foo@bar.com 100% / "a\'b" * (c) + - ^')).toBe(
      'name spu foo bar com 100 a b c'
    );
    expect(sanitizeFts5Query('test[1]\\2;3,4!5?6$7#8&9=0<x>|~`')).toBe(
      'test 1 2 3 4 5 6 7 8 9 0 x'
    );
  });

  it('filters only uppercase FTS5 boolean/proximity operators while preserving lowercase words', () => {
    expect(sanitizeFts5Query('gold OR silver AND bronze NOT copper NEAR iron')).toBe(
      'gold silver bronze copper iron'
    );
    // 法语 "or" (金色) 与常见小写词必须保留
    expect(sanitizeFts5Query('bag or gold and silk not wool near Paris')).toBe(
      'bag or gold and silk not wool near Paris'
    );
    expect(sanitizeFts5Query('Or And Not Near')).toBe('Or And Not Near');
  });

  it('produces queries safe for both bare and quoted SQLite FTS5 MATCH', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE VIRTUAL TABLE docs_fts USING fts5(content);
      INSERT INTO docs_fts(content) VALUES ('Hermes Or Gold user@example.com 100% pure SO-2026/01');
    `);

    const trickyInputs = [
      'user@example.com',
      '100% pure',
      "Hermes 'or' gold",
      '{content}: SO-2026/01',
      'or AND NOT NEAR {bad}',
      '***:::{{{}}}@@@///%%%',
    ];

    for (const raw of trickyInputs) {
      const sanitized = sanitizeFts5Query(raw);
      if (!sanitized) continue;
      expect(() =>
        db.prepare('SELECT content FROM docs_fts WHERE docs_fts MATCH ?').all(sanitized)
      ).not.toThrow();
      expect(() =>
        db.prepare('SELECT content FROM docs_fts WHERE docs_fts MATCH ?').all(`"${sanitized}"*`)
      ).not.toThrow();
    }

    const frenchGold = sanitizeFts5Query('Hermes or');
    expect(frenchGold).toBe('Hermes or');
    const hits = db
      .prepare('SELECT content FROM docs_fts WHERE docs_fts MATCH ?')
      .all(`"${frenchGold}"*`);
    expect(hits).toHaveLength(1);

    db.close();
  });
});
