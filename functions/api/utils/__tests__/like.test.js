import { describe, it, expect } from 'vitest';
import {
  escapeLikeTerm,
  buildContainsPattern,
  buildPrefixPattern,
  LIKE_ESCAPE_CLAUSE,
} from '../like.js';

describe('like utils', () => {
  describe('escapeLikeTerm', () => {
    it('escapes backslash so it is treated as literal, not an escape char', () => {
      // '\\'（单字符反斜杠）→ 两个字符：转义后的反斜杠
      expect(escapeLikeTerm('\\')).toBe('\\\\');
      expect(escapeLikeTerm('a\\')).toBe('a\\\\');
      // '\\%'（反斜杠+百分号）→ 转义反斜杠 + 转义百分号，共 4 字符
      expect(escapeLikeTerm('\\%')).toBe('\\\\' + '\\%');
    });

    it('escapes LIKE wildcards % and _', () => {
      expect(escapeLikeTerm('100%')).toBe('100\\%');
      expect(escapeLikeTerm('a_b')).toBe('a\\_b');
      expect(escapeLikeTerm('%_\\')).toBe('\\%\\_\\\\');
    });

    it('leaves plain terms untouched', () => {
      expect(escapeLikeTerm('order-2026')).toBe('order-2026');
      expect(escapeLikeTerm('')).toBe('');
    });

    it('coerces null/undefined to empty string', () => {
      expect(escapeLikeTerm(null)).toBe('');
      expect(escapeLikeTerm(undefined)).toBe('');
    });
  });

  describe('buildContainsPattern', () => {
    it('wraps escaped term with % wildcards', () => {
      expect(buildContainsPattern('ab')).toBe('%ab%');
      expect(buildContainsPattern('100%')).toBe('%100\\%%');
      expect(buildContainsPattern('a_b')).toBe('%a\\_b%');
    });
  });

  describe('buildPrefixPattern', () => {
    it('appends trailing % to escaped term', () => {
      expect(buildPrefixPattern('image')).toBe('image%');
      expect(buildPrefixPattern('im%')).toBe('im\\%%');
    });
  });

  describe('LIKE_ESCAPE_CLAUSE', () => {
    it('escapes a single backslash character in SQL single quotes', () => {
      expect(LIKE_ESCAPE_CLAUSE).toBe("ESCAPE '\\'");
    });
  });
});
