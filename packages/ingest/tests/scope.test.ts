import { describe, expect, it } from 'vitest';
import { DomainError } from '../../iam/src/errors.js';
import { dayRange, monthRange, monthRangeOfDate } from '../src/scope.js';

describe('scope date and month ranges', () => {
  const now = new Date('2026-12-16T01:15:00Z'); // Asia/Shanghai 2026-12-16 09:15

  it('computes current natural month truncated to today in org timezone', () => {
    const range = monthRange(now, 'Asia/Shanghai', '2026-12');
    expect(range).toMatchObject({
      month: '2026-12',
      from: '2026-12-01',
      to: '2026-12-16',
      isCurrentMonth: true,
      effectiveDays: 16,
    });
    expect(range.dates).toHaveLength(16);
    expect(range.dates[0]).toBe('2026-12-01');
    expect(range.dates.at(-1)).toBe('2026-12-16');
  });

  it('computes complete past months including leap February', () => {
    expect(monthRange(now, 'Asia/Shanghai', '2026-11')).toMatchObject({
      from: '2026-11-01', to: '2026-11-30', isCurrentMonth: false, effectiveDays: 30,
    });
    expect(monthRange(now, 'Asia/Shanghai', '2024-02')).toMatchObject({
      from: '2024-02-01', to: '2024-02-29', isCurrentMonth: false, effectiveDays: 29,
    });
    expect(monthRangeOfDate(now, 'Asia/Shanghai', '2026-11-09')).toMatchObject({
      month: '2026-11', from: '2026-11-01', to: '2026-11-30',
    });
  });

  it('respects timezone boundaries and rejects malformed or future months', () => {
    // 2026-12-01T02:00:00Z is still 2026-11-30 in America/Los_Angeles
    const border = new Date('2026-12-01T02:00:00Z');
    expect(dayRange(border, 'America/Los_Angeles', 1).to).toBe('2026-11-30');
    expect(() => monthRange(border, 'America/Los_Angeles', '2026-12')).toThrow(DomainError);
    expect(() => monthRange(now, 'Asia/Shanghai', '2027-01')).toThrow(DomainError);
    expect(() => monthRange(now, 'Asia/Shanghai', '2026-13')).toThrow(DomainError);
    expect(() => monthRange(now, 'Asia/Shanghai', '0000-01')).toThrow(DomainError);
  });
});
