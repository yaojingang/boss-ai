import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import * as c from '../src/okr.js';
const id = randomUUID();
describe('OKR strict request boundaries', () => {
    it('validates every request schema, derives defaults and rejects client org fields', () => {
        const draft = { title: '结果', ownerId: id, mode: 'up', unit: '项', baseline: 0, target: 20 };
        const requests: [
            cSchema: import('zod').z.ZodType,
            value: unknown
        ][] = [
            [c.okrStateQuerySchema, {}], [c.okrObjectiveCreateSchema, { requestId: id, title: '目标', level: 'company', departmentId: null, ownerId: id, period: '2026 Q4', firstKeyResult: draft }],
            [c.okrObjectiveUpdateSchema, { version: 1, title: '调整', status: 'active', health: 'risk' }], [c.okrKrDraftSchema, draft], [c.okrKrCreateSchema, { requestId: id, ...draft }], [c.okrKrUpdateSchema, { version: 1, ownerId: id, baseline: 1, target: 30, mode: 'up', unit: '份', title: '新结果' }],
            [c.okrCheckInSchema, { version: 1, current: 8, localDate: '2026-11-14' }], [c.okrProjectCreateSchema, { requestId: id, title: '项目', krId: id, ownerId: id, departmentId: null, startDate: '2026-11-01', endDate: '2026-11-30' }],
            [c.okrProjectUpdateSchema, { version: 1, title: '项目', krId: id, ownerId: id, departmentId: null, startDate: '2026-11-01', endDate: '2026-11-30', description: '说明', health: 'blocked', status: 'active' }], [c.okrMembersUpdateSchema, { version: 1, memberIds: [id] }],
            [c.okrTaskCreateSchema, { requestId: id, title: '任务', projectId: id, assigneeId: id, kind: 'task', startDate: '2026-11-01', endDate: '2026-11-30' }],
            [c.okrTaskUpdateSchema, { version: 1, title: '任务', assigneeId: id, kind: 'milestone', startDate: '2026-11-01', endDate: '2026-11-01', deliverable: '交付', dependencyIds: [id], progress: 0, status: 'todo', note: '说明' }],
            [c.okrDependenciesSchema, { version: 1, dependencyIds: [] }], [c.okrWorkLinkSchema, { version: 1, workTaskId: id }], [c.okrVersionSchema, { version: 1 }],
        ];
        for (const [schema, value] of requests) {
            expect(schema.safeParse(value).success).toBe(true);
            expect(schema.safeParse({ ...value as object, orgId: id }).success).toBe(false);
        }
        expect(c.okrObjectiveCreateSchema.parse({ requestId: id, title: ' 目标 ', level: 'personal', departmentId: null, ownerId: id, period: '2026 Q4' }).alignedKrId).toBeNull();
        expect(c.okrProjectCreateSchema.parse({ requestId: id, title: '项目', krId: id, ownerId: id, departmentId: null, startDate: '2026-11-01', endDate: '2026-11-30' })).toMatchObject({ description: '', health: 'normal', memberIds: [] });
    });
    it('rejects invalid decimals, dates, periods, versions and unbounded input', () => {
        for (const n of [NaN, Infinity, 1e9 + 1, 0.00001, 1e-8, 0.00010001, 99.99999999])
            expect(c.okrMetricSchema.safeParse(n).success).toBe(false);
        for (const p of ['2026-Q4', '0000 Q1', '2026 Q5'])
            expect(c.okrPeriodSchema.safeParse(p).success).toBe(false);
        expect(c.okrMetricSchema.safeParse(0.0001).success).toBe(true);
        expect(c.okrMetricSchema.safeParse(999999999.9999).success).toBe(true);
        expect(c.okrVersionSchema.safeParse({ version: 0 }).success).toBe(false);
        expect(c.okrCheckInSchema.safeParse({ version: 1, current: 2, localDate: '2026-02-30' }).success).toBe(false);
        expect(c.okrMembersUpdateSchema.safeParse({ version: 1, memberIds: Array(501).fill(id) }).success).toBe(false);
    });
});
