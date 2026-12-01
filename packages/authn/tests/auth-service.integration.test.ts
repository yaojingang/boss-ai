import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestDatabase, type TestDatabase } from '../../database/tests/postgres.js';
import { AuthService } from '../src/auth-service.js';

let database: TestDatabase;
let orgId: string;
let memberId: string;
let clock = new Date('2026-11-09T02:00:00Z');
const now = () => clock;
const settings = { absoluteMs: 8 * 3600_000, idleMs: 30 * 60_000, maxFailures: 3, lockMs: 15 * 60_000 };
let auth: AuthService;

beforeAll(async () => {
  database = await startTestDatabase();
  orgId = (await database.owner.query<{ id: string }>("INSERT INTO boss.orgs (name) VALUES ('甲组织') RETURNING id")).rows[0]!.id;
  memberId = (await database.owner.query<{ id: string }>("INSERT INTO boss.members (org_id, kind, name, email) VALUES ($1, 'human', '甲成员', 'a@example.com') RETURNING id", [orgId])).rows[0]!.id;
  auth = new AuthService(database.auth, settings, now);
  await auth.setPassword({ orgId, memberId, email: 'a@example.com' }, 'correct horse battery');
});

afterAll(async () => {
  await database?.close();
});

describe('AuthService', () => {
  it('logs in with a case-insensitive email and authenticates the session', async () => {
    clock = new Date('2026-11-09T02:00:00Z');
    const result = await auth.login(' A@Example.com ', 'correct horse battery');
    if (!result.ok) throw new Error('login failed');
    const session = await auth.authenticate(result.sessionToken);
    expect(session).toMatchObject({ orgId, memberId });
    expect(auth.checkCsrf(session!, result.csrfToken)).toBe(true);
    expect(auth.checkCsrf(session!, result.sessionToken)).toBe(false);
    const stored = await database.owner.query('SELECT token_digest FROM boss_auth.sessions WHERE id = $1', [session!.sessionId]);
    expect(stored.rows[0].token_digest.toString('base64url')).not.toBe(result.sessionToken);
  });

  it('rejects a wrong password and an unknown email the same way', async () => {
    expect(await auth.login('a@example.com', 'wrong password!')).toEqual({ ok: false });
    expect(await auth.login('nobody@example.com', 'correct horse battery')).toEqual({ ok: false });
  });

  it('locks the account after repeated failures and unlocks after the lock period', async () => {
    clock = new Date('2026-11-09T03:00:00Z');
    await database.owner.query('UPDATE boss_auth.accounts SET failed_attempts = 0, locked_until = NULL');
    for (let i = 0; i < 3; i++) await auth.login('a@example.com', 'wrong password!');
    expect(await auth.login('a@example.com', 'correct horse battery')).toEqual({ ok: false });
    clock = new Date('2026-11-09T03:16:00Z');
    expect((await auth.login('a@example.com', 'correct horse battery')).ok).toBe(true);
  });

  it('expires sessions after the idle and absolute limits', async () => {
    clock = new Date('2026-11-09T04:00:00Z');
    const result = await auth.login('a@example.com', 'correct horse battery');
    if (!result.ok) throw new Error('login failed');
    clock = new Date('2026-11-09T04:20:00Z');
    expect(await auth.authenticate(result.sessionToken)).not.toBeNull();
    clock = new Date('2026-11-09T04:51:00Z');
    expect(await auth.authenticate(result.sessionToken)).toBeNull();

    clock = new Date('2026-11-09T05:00:00Z');
    const second = await auth.login('a@example.com', 'correct horse battery');
    if (!second.ok) throw new Error('login failed');
    for (let minutes = 25; minutes <= 475; minutes += 25) {
      clock = new Date(Date.parse('2026-11-09T05:00:00Z') + minutes * 60_000);
      expect(await auth.authenticate(second.sessionToken)).not.toBeNull();
    }
    clock = new Date(Date.parse('2026-11-09T05:00:00Z') + 8 * 3600_000 + 1_000);
    expect(await auth.authenticate(second.sessionToken)).toBeNull();
  });

  it('revokes sessions on logout, password change and account disable', async () => {
    clock = new Date('2026-11-09T06:00:00Z');
    const login = async () => {
      const result = await auth.login('a@example.com', 'correct horse battery');
      if (!result.ok) throw new Error('login failed');
      return result;
    };
    const first = await login();
    await auth.logout((await auth.authenticate(first.sessionToken))!.sessionId);
    expect(await auth.authenticate(first.sessionToken)).toBeNull();

    const second = await login();
    await auth.setPassword({ orgId, memberId, email: 'a@example.com' }, 'another long password');
    expect(await auth.authenticate(second.sessionToken)).toBeNull();
    expect(await auth.login('a@example.com', 'correct horse battery')).toEqual({ ok: false });

    const third = await auth.login('a@example.com', 'another long password');
    if (!third.ok) throw new Error('login failed');
    await auth.setAccountStatus(memberId, 'disabled');
    expect(await auth.authenticate(third.sessionToken)).toBeNull();
    expect(await auth.login('a@example.com', 'another long password')).toEqual({ ok: false });
    await auth.setAccountStatus(memberId, 'active');
    expect((await auth.login('a@example.com', 'another long password')).ok).toBe(true);
  });

  it('ignores malformed tokens and reports accounts per member', async () => {
    expect(await auth.authenticate('not-a-token')).toBeNull();
    expect(await auth.emailTaken('A@EXAMPLE.COM')).toBe(true);
    expect(await auth.emailTaken('free@example.com')).toBe(false);
    const accounts = await auth.accountsFor([memberId, '00000000-0000-4000-8000-000000000000']);
    expect([...accounts.entries()]).toEqual([[memberId, { status: 'active' }]]);
  });
});
