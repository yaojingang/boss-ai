import { z } from 'zod';
const title = z.string().trim().min(1).max(200);
const note = z.string().trim().max(2000);
const uuid = z.uuid();
const version = z.number().int().positive();
const businessDate = z.iso.date().refine(value => !value.startsWith('0000'), '年份须从 0001 开始');
export const okrPeriodSchema = z.string().regex(/^\d{4} Q[1-4]$/).refine(value => Number(value.slice(0, 4)) >= 2000);
export const okrMetricSchema = z.number().finite().min(-1e9).max(1e9).refine(value => Number(value.toFixed(4)) === value, '最多保留四位小数');
export const okrHealthSchema = z.enum(['normal', 'risk', 'blocked']);
export const okrLevelSchema = z.enum(['company', 'team', 'personal']);
export const okrModeSchema = z.enum(['up', 'down', 'delivery']);
export const okrTaskStatusSchema = z.enum(['todo', 'doing', 'blocked', 'done', 'cancelled']);
export const okrStateQuerySchema = z.object({ period: okrPeriodSchema.optional() }).strict();
const krFields = { title, ownerId: uuid, mode: okrModeSchema, unit: z.string().trim().max(16), baseline: okrMetricSchema, target: okrMetricSchema };
export const okrKrDraftSchema = z.object(krFields).strict();
export const okrObjectiveCreateSchema = z.object({ requestId: uuid, title, level: okrLevelSchema, departmentId: uuid.nullable(), ownerId: uuid, period: okrPeriodSchema, alignedKrId: uuid.nullable().default(null), firstKeyResult: okrKrDraftSchema.optional() }).strict();
export const okrObjectiveUpdateSchema = z.object({ version, title: title.optional(), ownerId: uuid.optional(), alignedKrId: uuid.nullable().optional(), health: okrHealthSchema.optional(), status: z.enum(['draft', 'active', 'closed', 'archived']).optional() }).strict();
export const okrKrCreateSchema = z.object({ requestId: uuid, ...krFields }).strict();
export const okrKrUpdateSchema = z.object({ version, title: title.optional(), ownerId: uuid.optional(), mode: okrModeSchema.optional(), unit: z.string().trim().max(16).optional(), baseline: okrMetricSchema.optional(), target: okrMetricSchema.optional() }).strict();
export const okrCheckInSchema = z.object({ version, current: okrMetricSchema, localDate: businessDate, note: note.default(''), health: okrHealthSchema.default('normal') }).strict();
const projectFields = { title, krId: uuid, departmentId: uuid.nullable(), ownerId: uuid, startDate: businessDate, endDate: businessDate, description: note, health: okrHealthSchema };
export const okrProjectCreateSchema = z.object({ requestId: uuid, ...projectFields, description: note.default(''), health: okrHealthSchema.default('normal'), memberIds: z.array(uuid).max(500).default([]) }).strict();
export const okrProjectUpdateSchema = z.object({ version, ...Object.fromEntries(Object.entries(projectFields).map(([key, schema]) => [key, schema.optional()])) as {
        [K in keyof typeof projectFields]: z.ZodOptional<(typeof projectFields)[K]>;
    }, status: z.enum(['planned', 'active', 'completed', 'cancelled']).optional() }).strict();
export const okrMembersUpdateSchema = z.object({ version, memberIds: z.array(uuid).max(500) }).strict();
const taskFields = { title, assigneeId: uuid, kind: z.enum(['task', 'milestone']), startDate: businessDate, endDate: businessDate, deliverable: note, dependencyIds: z.array(uuid).max(200) };
export const okrTaskCreateSchema = z.object({ requestId: uuid, projectId: uuid, ...taskFields, deliverable: note.default(''), dependencyIds: z.array(uuid).max(200).default([]) }).strict();
export const okrTaskUpdateSchema = z.object({ version, ...Object.fromEntries(Object.entries(taskFields).map(([key, schema]) => [key, schema.optional()])) as {
        [K in keyof typeof taskFields]: z.ZodOptional<(typeof taskFields)[K]>;
    }, progress: z.number().int().min(0).max(100).optional(), status: okrTaskStatusSchema.optional(), note: note.optional() }).strict();
export const okrDependenciesSchema = z.object({ version, dependencyIds: z.array(uuid).max(200) }).strict();
export const okrWorkLinkSchema = z.object({ version, workTaskId: uuid }).strict();
export const okrVersionSchema = z.object({ version }).strict();
export type OkrHealth = z.infer<typeof okrHealthSchema>;
export type OkrLevel = z.infer<typeof okrLevelSchema>;
export type OkrMode = z.infer<typeof okrModeSchema>;
export type OkrTaskStatus = z.infer<typeof okrTaskStatusSchema>;
export type OkrObjectiveCreate = z.infer<typeof okrObjectiveCreateSchema>;
export type OkrProjectCreate = z.infer<typeof okrProjectCreateSchema>;
export type OkrTaskCreate = z.infer<typeof okrTaskCreateSchema>;
export interface OkrMember {
    readonly id: string;
    readonly name: string;
    readonly kind: 'human' | 'agent';
    readonly departmentId: string | null;
    readonly ownerMemberId: string | null;
    readonly status: 'active' | 'disabled';
}
export interface OkrDepartment {
    readonly id: string;
    readonly name: string;
}
export interface OkrObjective {
    readonly id: string;
    readonly title: string;
    readonly level: OkrLevel;
    readonly departmentId: string | null;
    readonly ownerId: string;
    readonly period: string;
    readonly alignedKrId: string | null;
    readonly status: 'draft' | 'active' | 'closed' | 'archived';
    readonly health: OkrHealth;
    readonly version: number;
    readonly progress: number | null;
    readonly summaryOnly: boolean;
    readonly canManage: boolean;
}
export interface OkrKeyResult {
    readonly id: string;
    readonly objectiveId: string;
    readonly title: string;
    readonly ownerId: string;
    readonly mode: OkrMode;
    readonly unit: string;
    readonly baseline: number;
    readonly target: number;
    readonly current: number;
    readonly health: OkrHealth;
    readonly updatedDate: string | null;
    readonly version: number;
    readonly progress: number;
    readonly canManage: boolean;
    readonly canUpdate: boolean;
}
export interface OkrProject {
    readonly id: string;
    readonly title: string;
    readonly krId: string;
    readonly departmentId: string | null;
    readonly ownerId: string;
    readonly memberIds: readonly string[];
    readonly startDate: string;
    readonly endDate: string;
    readonly description: string;
    readonly status: 'planned' | 'active' | 'completed' | 'cancelled';
    readonly health: OkrHealth;
    readonly version: number;
    readonly progress: number | null;
    readonly canManage: boolean;
    readonly canUpdate: boolean;
    readonly canTransfer: boolean;
}
export interface OkrTask {
    readonly id: string;
    readonly projectId: string;
    readonly title: string;
    readonly assigneeId: string;
    readonly kind: 'task' | 'milestone';
    readonly startDate: string;
    readonly endDate: string;
    readonly deliverable: string;
    readonly progress: number;
    readonly status: OkrTaskStatus;
    readonly note: string;
    readonly dependencyIds: readonly string[];
    readonly version: number;
    readonly canManage: boolean;
    readonly canUpdate: boolean;
    readonly canLink: boolean;
}
export interface OkrWork {
    readonly id: string;
    readonly title: string;
    readonly memberId: string;
    readonly localDate: string;
    readonly artifacts: readonly {
        readonly id: string;
        readonly title: string;
        readonly kind: string;
        readonly url: string | null;
    }[];
}
export interface OkrWorkLink {
    readonly taskId: string;
    readonly work: OkrWork;
}
export interface OkrUpdate {
    readonly id: string;
    readonly targetType: 'objective' | 'kr' | 'project' | 'task';
    readonly targetId: string;
    readonly projectId: string | null;
    readonly summary: string;
    readonly actorId: string;
    readonly occurredAt: string;
}
export interface OkrSnapshot {
    readonly context: {
        readonly actorId: string;
        readonly today: string;
        readonly currentPeriod: string;
        readonly selectedPeriod: string;
        readonly timezone: string;
        readonly canManageAll: boolean;
        readonly managedDepartmentIds: readonly string[];
        readonly canCreateCompany: boolean;
        readonly canCreateTeam: boolean;
        readonly canCreatePersonal: boolean;
    };
    readonly members: readonly OkrMember[];
    readonly departments: readonly OkrDepartment[];
    readonly objectives: readonly OkrObjective[];
    readonly keyResults: readonly OkrKeyResult[];
    readonly projects: readonly OkrProject[];
    readonly tasks: readonly OkrTask[];
    readonly workLinks: readonly OkrWorkLink[];
    readonly updates: readonly OkrUpdate[];
}
export interface OkrChange {
    readonly id: string;
    readonly version: number;
}
