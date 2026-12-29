import { z } from 'zod';

export const ADMIN_CLI_SCOPES = [
  'admin:self',
  'admin:data:read',
  'admin:members:read',
  'admin:members:write',
  'admin:data:delete',
  'admin:site:write',
  'admin:deploy',
] as const;

export type AdminCliScope = (typeof ADMIN_CLI_SCOPES)[number];

export const adminCliScopeSchema = z.enum(ADMIN_CLI_SCOPES);

export const createAdminCliTokenSchema = z.object({
  name: z.string().trim().min(1).max(80),
  scopes: z.array(adminCliScopeSchema).min(1).max(ADMIN_CLI_SCOPES.length).transform(items => [...new Set(items)]),
  expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
}).strict();

export const deviceAuthStartSchema = z.object({
  deviceName: z.string().trim().min(1).max(80),
  scopes: z.array(adminCliScopeSchema).min(1).max(ADMIN_CLI_SCOPES.length).transform(items => [...new Set(items)]),
}).strict();

export const deviceAuthApproveSchema = z.object({
  userCode: z.string().trim().regex(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/),
  expiresInDays: z.number().int().min(1).max(3650).nullable().optional(),
}).strict();

export const deviceAuthPollSchema = z.object({
  deviceCode: z.string().trim().regex(/^[A-Za-z0-9_-]{32,128}$/),
}).strict();

export const auditListQuerySchema = z.object({
  action: z.string().trim().min(1).max(64).optional(),
  actorMemberId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().min(1).max(200).optional(),
}).strict();

export type CreateAdminCliTokenInput = z.infer<typeof createAdminCliTokenSchema>;
export type DeviceAuthStartInput = z.infer<typeof deviceAuthStartSchema>;
export type AuditListQuery = z.infer<typeof auditListQuerySchema>;

export interface AdminCliTokenView {
  readonly id: string;
  readonly name: string;
  readonly memberId: string;
  readonly prefix: string;
  readonly scopes: readonly AdminCliScope[];
  readonly createdAt: string;
  readonly expiresAt: string | null;
  readonly lastUsedAt: string | null;
  readonly revokedAt: string | null;
}

export interface AuditEventView {
  readonly id: string;
  readonly action: string;
  readonly targetKind: string;
  readonly targetId: string | null;
  readonly actor: { readonly id: string; readonly name: string } | null;
  readonly detail: Record<string, unknown>;
  readonly occurredAt: string;
}
