import { describe, expect, it } from 'vitest';
import { metricProgress, average, taskProgress, quarter, periodDates } from '../src/model.js';
import type { TaskRow } from '../src/model.js';
describe('goal and project arithmetic', () => {
    it.each([
        ['up', 0, 20, 8, 40], ['down', 10, 5, 6, 80], ['up', 85, 95, 91, 60], ['up', 0, 10, 12, 100], ['up', 0, 10, -1, 0],
        ['down', 10, 5, 3, 100], ['down', 10, 5, 12, 0], ['up', 0.0001, 0.0003, 0.0002, 50], ['up', 999999999.9998, 1000000000, 999999999.9999, 50],
        ['delivery', 0, 1, 0, 0], ['delivery', 0, 1, 1, 100],
    ] as const)('calculates %s %s→%s at %s', (mode, start, target, current, expected) => { expect(metricProgress(mode, start, target, current)).toBe(expected); });
    it('retains KR precision until the objective display is rounded', () => {
        const progress = average([metricProgress('up', 0, 300, 4), metricProgress('up', 0, 300, 299)]);
        expect(progress).toBe(50.5);
        expect(Math.round(progress!)).toBe(51);
    });
    it('rejects a zero denominator and uses full precision before display rounding', () => {
        expect(() => metricProgress('up', 1, 1, 1)).toThrow(RangeError);
        expect(average([40, 60, 80])).toBe(60);
        expect(average([])).toBeNull();
        expect(quarter('2026-01-01')).toBe('2026 Q1');
        expect(quarter('2026-12-31')).toBe('2026 Q4');
        expect(periodDates('2026 Q4')).toEqual({ start: '2026-10-01', end: '2026-12-31' });
        expect(periodDates('2028 Q1')).toEqual({ start: '2028-01-01', end: '2028-03-31' });
        const rows = [{ progress: 100, status: 'done' }, { progress: 50, status: 'doing' }, { progress: 0, status: 'cancelled' }] as TaskRow[];
        expect(taskProgress(rows)).toBe(75);
        expect(taskProgress([])).toBeNull();
    });
});
