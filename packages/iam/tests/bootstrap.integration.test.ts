import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuthService } from '../../authn/src/auth-service.js';
import { startTestDatabase, type TestDatabase } from '../../database/tests/postgres.js';
import { bootstrapOrganization } from '../src/bootstrap.js';
import { MemberService } from '../src/members.js';

let database: TestDatabase;

beforeAll(async () => {
  database = await startTestDatabase();
});

afterAll(async () => {
  await database?.close();
});

describe('bootstrapOrganization', () => {
  it('rejects a weak password before writing anything', async () => {
    await expect(bootstrapOrganization(database.owner, { orgName: 'Acme 团队', adminName: 'Acme 管理员', adminEmail: 'owner@example.com', password: 'short' }))
      .rejects.toThrow('PASSWORD_TOO_SHORT');
    expect((await database.owner.query('SELECT 1 FROM boss.orgs')).rowCount).toBe(0);
  });

  it('creates the organization, first administrator, grants and login in one step', async () => {
    const result = await bootstrapOrganization(database.owner, { orgName: 'Acme 团队', adminName: 'Acme 管理员', adminEmail: 'Owner@Example.com', password: 'first admin password' });
    const auth = new AuthService(database.auth);
    const members = new MemberService(database.runtime, auth);
    const login = await auth.login('owner@example.com', 'first admin password');
    if (!login.ok) throw new Error('login failed');
    expect(login.session).toMatchObject({ orgId: result.orgId, memberId: result.memberId });
    const actor = await members.loadActor(result.orgId, result.memberId);
    // 两条授权同一语句插入，创建时间相同，只比较集合。
    expect(actor?.grants.map(grant => grant.role).sort()).toEqual(['boss', 'system_admin']);
    const audit = await database.owner.query<{ action: string }>('SELECT action FROM boss.audit_events WHERE org_id = $1', [result.orgId]);
    expect(audit.rows.map(row => row.action)).toEqual(['org.bootstrapped']);
  });

  it('refuses to run twice', async () => {
    await expect(bootstrapOrganization(database.owner, { orgName: '另一个', adminName: '某人', adminEmail: 'x@example.com', password: 'another password' }))
      .rejects.toThrow('ALREADY_BOOTSTRAPPED');
  });
});
