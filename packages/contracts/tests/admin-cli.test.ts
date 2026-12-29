import { describe, expect, it } from 'vitest';
import {
  ADMIN_CLI_SCOPES, auditListQuerySchema, createAdminCliTokenSchema,
  deviceAuthApproveSchema, deviceAuthPollSchema, deviceAuthStartSchema,
} from '../src/admin-cli.js';

describe('admin-cli contracts', () => {
  it('validates device auth start, approve and poll payloads', () => {
    expect(deviceAuthStartSchema.parse({ deviceName: '  MacBook  ', scopes: ['admin:self', 'admin:data:read'] })).toEqual({
      deviceName: 'MacBook',
      scopes: ['admin:self', 'admin:data:read'],
    });
    expect(deviceAuthStartSchema.safeParse({ deviceName: '', scopes: ['admin:self'] }).success).toBe(false);
    expect(deviceAuthStartSchema.safeParse({ deviceName: 'Mac', scopes: [] }).success).toBe(false);
    expect(deviceAuthStartSchema.safeParse({ deviceName: 'Mac', scopes: ['invalid:scope'] }).success).toBe(false);

    expect(deviceAuthApproveSchema.parse({ userCode: ' ABCD-2345 ' })).toEqual({ userCode: 'ABCD-2345' });
    expect(deviceAuthApproveSchema.parse({ userCode: 'ABCD-2345', expiresInDays: null })).toEqual({ userCode: 'ABCD-2345', expiresInDays: null });
    expect(deviceAuthApproveSchema.safeParse({ userCode: 'bad-code' }).success).toBe(false);

    expect(deviceAuthPollSchema.parse({ deviceCode: 'a'.repeat(32) })).toEqual({ deviceCode: 'a'.repeat(32) });
    expect(deviceAuthPollSchema.safeParse({ deviceCode: 'short' }).success).toBe(false);
  });

  it('validates token creation and audit list queries', () => {
    expect(createAdminCliTokenSchema.parse({ name: 'CI', scopes: [...ADMIN_CLI_SCOPES] }).scopes).toHaveLength(ADMIN_CLI_SCOPES.length);
    expect(createAdminCliTokenSchema.parse({ name: 'Permanent', scopes: ['admin:self'], expiresAt: null }).expiresAt).toBeNull();
    expect(createAdminCliTokenSchema.safeParse({ name: 'CI', scopes: ['admin:self'], expiresAt: 'not-a-date' }).success).toBe(false);

    expect(auditListQuerySchema.parse({})).toEqual({ limit: 50 });
    expect(auditListQuerySchema.parse({ action: 'member.deleted', limit: '20' })).toEqual({ action: 'member.deleted', limit: 20 });
    expect(auditListQuerySchema.safeParse({ limit: 0 }).success).toBe(false);
    expect(auditListQuerySchema.safeParse({ actorMemberId: 'not-uuid' }).success).toBe(false);
  });
});
