import { describe, it, expect, vi, afterEach } from 'vitest';
import { getTodayISOString, generateRandomId } from '../common';
import { DateUtils } from '../date';

describe('Common Utils', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('getTodayISOString should return Beijing (UTC+8) YYYY-MM-DD date matching DateUtils', () => {
    const today = getTodayISOString();
    expect(today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(today).toBe(DateUtils.getBeijingDateStr());
  });

  it('getTodayISOString should advance day at UTC+8 midnight instead of UTC midnight', () => {
    vi.useFakeTimers();
    // UTC 2026-04-10 17:30:00 === 北京时间 2026-04-11 01:30:00
    vi.setSystemTime(new Date('2026-04-10T17:30:00.000Z'));
    expect(getTodayISOString()).toBe('2026-04-11');
  });

  it('generateRandomId should return string with prefix', () => {
    const id = generateRandomId('test');
    expect(id.startsWith('test-')).toBe(true);
    expect(id.split('-').length).toBeGreaterThanOrEqual(3);
  });

  it('generateRandomId should use default prefix', () => {
    const id = generateRandomId();
    expect(id.startsWith('local-')).toBe(true);
  });
});
