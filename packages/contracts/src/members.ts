import { z } from 'zod';

export const memberKindSchema = z.enum(['human', 'agent']);
export const memberStatusSchema = z.enum(['active', 'disabled']);
export const grantedRoleSchema = z.enum(['department_lead', 'boss', 'system_admin']);

const name = z.string().trim().min(1).max(120);
const password = z.string().min(10).max(128);

export const loginSchema = z.object({
  email: z.string().trim().min(3).max(320),
  password: z.string().min(1).max(128),
}).strict();

const loginIdentifier = z.union([
  z.email().max(320),
  z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/),
]);

export const createMemberSchema = z.object({
  kind: memberKindSchema,
  name,
  email: loginIdentifier.optional(),
  departmentId: z.uuid().nullable().optional(),
  ownerMemberId: z.uuid().optional(),
  password: password.optional(),
}).strict().superRefine((value, context) => {
  if (value.kind === 'agent' && !value.ownerMemberId) context.addIssue({ code: 'custom', path: ['ownerMemberId'], message: 'AGENT_OWNER_REQUIRED' });
  if (value.password && value.kind !== 'human') context.addIssue({ code: 'custom', path: ['password'], message: 'AGENT_CANNOT_LOGIN' });
  if (value.password && !value.email) context.addIssue({ code: 'custom', path: ['email'], message: 'EMAIL_REQUIRED_FOR_LOGIN' });
});

export const updateMemberSchema = z.object({
  name: name.optional(),
  departmentId: z.uuid().nullable().optional(),
  ownerMemberId: z.uuid().nullable().optional(),
  status: memberStatusSchema.optional(),
}).strict().refine(value => Object.keys(value).length > 0, { message: 'EMPTY_UPDATE' });

export const setPasswordSchema = z.object({ password }).strict();

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(128),
  newPassword: password,
}).strict().refine(value => value.newPassword !== value.currentPassword, {
  path: ['newPassword'],
  message: 'PASSWORD_UNCHANGED',
});

export const createDepartmentSchema = z.object({
  name: z.string().trim().min(1).max(120),
  parentId: z.uuid().optional(),
}).strict();

export const createGrantSchema = z.object({
  role: grantedRoleSchema,
  departmentId: z.uuid().optional(),
  validUntil: z.iso.datetime({ offset: true }).optional(),
}).strict().superRefine((value, context) => {
  if (value.role === 'department_lead' && !value.departmentId) context.addIssue({ code: 'custom', path: ['departmentId'], message: 'DEPARTMENT_REQUIRED' });
  if (value.role !== 'department_lead' && value.departmentId) context.addIssue({ code: 'custom', path: ['departmentId'], message: 'DEPARTMENT_NOT_ALLOWED' });
});

export const listMembersQuerySchema = z.object({
  q: z.string().trim().max(60).optional(),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export type CreateMemberInput = z.infer<typeof createMemberSchema>;
export type UpdateMemberInput = z.infer<typeof updateMemberSchema>;
export type CreateGrantInput = z.infer<typeof createGrantSchema>;
export type CreateDepartmentInput = z.infer<typeof createDepartmentSchema>;
export type ListMembersQuery = z.infer<typeof listMembersQuerySchema>;
export type GrantedRoleCode = z.infer<typeof grantedRoleSchema>;

export interface DepartmentView {
  readonly id: string;
  readonly name: string;
  readonly parentId: string | null;
  readonly memberCount: number;
}

export interface MemberView {
  readonly id: string;
  readonly kind: 'human' | 'agent';
  readonly name: string;
  readonly email: string | null;
  readonly status: 'active' | 'disabled';
  readonly department: { readonly id: string; readonly name: string } | null;
  readonly owner: { readonly id: string; readonly name: string } | null;
  readonly roles: readonly GrantedRoleCode[];
  /** 仅系统管理员可见；其他人看到 null。 */
  readonly account: { readonly status: 'active' | 'disabled' } | 'none' | null;
}

export interface GrantView {
  readonly id: string;
  readonly role: GrantedRoleCode;
  readonly department: { readonly id: string; readonly name: string } | null;
  readonly validUntil: string | null;
  readonly createdAt: string;
}

export interface MeView {
  readonly member: { readonly id: string; readonly name: string; readonly email: string | null; readonly kind: 'human' | 'agent' };
  readonly department: { readonly id: string; readonly name: string } | null;
  readonly managedDepartments?: readonly { readonly id: string; readonly name: string }[];
  readonly org: { readonly id: string; readonly name: string; readonly timezone: string };
  readonly roles: readonly string[];
  readonly permissions: readonly string[];
  readonly csrfToken?: string;
}

export interface Page<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
}
