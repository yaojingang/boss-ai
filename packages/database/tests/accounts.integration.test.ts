import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withOrgTransaction } from '../src/transactions.js';
import { startTestDatabase, type TestDatabase } from './postgres.js';

let database: TestDatabase;
let orgA: string;
let memberA: string;
let deptA: string;

beforeAll(async () => {
  database = await startTestDatabase();
  const org = await database.owner.query<{ id: string }>("INSERT INTO boss.orgs (name) VALUES ('甲组织') RETURNING id");
  orgA = org.rows[0]!.id;
  const dept = await database.owner.query<{ id: string }>("INSERT INTO boss.departments (org_id, name) VALUES ($1, '研发部') RETURNING id", [orgA]);
  deptA = dept.rows[0]!.id;
  const member = await database.owner.query<{ id: string }>("INSERT INTO boss.members (org_id, kind, name, email) VALUES ($1, 'human', '甲成员', 'a@example.com') RETURNING id", [orgA]);
  memberA = member.rows[0]!.id;
});

afterAll(async () => {
  await database?.close();
});

describe('credential separation', () => {
  it('keeps credentials unreadable for the business runtime role', async () => {
    await expect(database.runtime.query('SELECT * FROM boss_auth.accounts')).rejects.toThrow(/permission denied/);
    await expect(database.runtime.query('SELECT * FROM boss_auth.sessions')).rejects.toThrow(/permission denied/);
  });

  it('keeps business tables unreadable for the credential runtime role', async () => {
    await expect(database.auth.query('SELECT * FROM boss.members')).rejects.toThrow(/permission denied/);
    await expect(database.auth.query('SELECT * FROM boss.grants')).rejects.toThrow(/permission denied/);
  });

  it('lets the credential role create an account only for an existing member', async () => {
    await database.auth.query("INSERT INTO boss_auth.accounts (org_id, member_id, email, password_hash) VALUES ($1, $2, 'A@Example.com', 'x')", [orgA, memberA]);
    await expect(database.auth.query("INSERT INTO boss_auth.accounts (org_id, member_id, email, password_hash) VALUES ($1, gen_random_uuid(), 'b@example.com', 'x')", [orgA]))
      .rejects.toThrow(/accounts_member_fk/);
  });

  it('treats login emails case-insensitively and uniquely', async () => {
    const other = await database.owner.query<{ id: string }>("INSERT INTO boss.members (org_id, kind, name) VALUES ($1, 'human', '另一人') RETURNING id", [orgA]);
    await expect(database.auth.query("INSERT INTO boss_auth.accounts (org_id, member_id, email, password_hash) VALUES ($1, $2, 'a@EXAMPLE.com', 'x')", [orgA, other.rows[0]!.id]))
      .rejects.toThrow(/accounts_email_unique/);
  });
});

describe('grants', () => {
  it('requires a department for department leads and none for organization roles', async () => {
    await withOrgTransaction(database.runtime, { orgId: orgA }, async tx => {
      await tx.client.query("INSERT INTO boss.grants (org_id, member_id, role_code, scope_kind, department_id) VALUES ($1, $2, 'department_lead', 'department', $3)", [orgA, memberA, deptA]);
      await tx.client.query("INSERT INTO boss.grants (org_id, member_id, role_code, scope_kind) VALUES ($1, $2, 'boss', 'org')", [orgA, memberA]);
    });
    await expect(withOrgTransaction(database.runtime, { orgId: orgA }, tx =>
      tx.client.query("INSERT INTO boss.grants (org_id, member_id, role_code, scope_kind) VALUES ($1, $2, 'department_lead', 'org')", [orgA, memberA]))).rejects.toThrow(/grants_scope_matches_role/);
    await expect(withOrgTransaction(database.runtime, { orgId: orgA }, tx =>
      tx.client.query("INSERT INTO boss.grants (org_id, member_id, role_code, scope_kind) VALUES ($1, $2, 'owner', 'org')", [orgA, memberA]))).rejects.toThrow(/grants_role_valid/);
  });

  it('isolates grants and audit events by organization', async () => {
    const orgB = (await database.owner.query<{ id: string }>("INSERT INTO boss.orgs (name) VALUES ('乙组织') RETURNING id")).rows[0]!.id;
    await withOrgTransaction(database.runtime, { orgId: orgA }, tx =>
      tx.client.query("INSERT INTO boss.audit_events (org_id, actor_member_id, action, target_kind, target_id) VALUES ($1, $2, 'member.created', 'member', $2)", [orgA, memberA]));
    const seen = await withOrgTransaction(database.runtime, { orgId: orgB }, async tx => ({
      grants: (await tx.client.query('SELECT id FROM boss.grants')).rowCount,
      audit: (await tx.client.query('SELECT id FROM boss.audit_events')).rowCount,
    }));
    expect(seen).toEqual({ grants: 0, audit: 0 });
  });

  it('keeps audit events append-only for the runtime role', async () => {
    await expect(withOrgTransaction(database.runtime, { orgId: orgA }, tx => tx.client.query("UPDATE boss.audit_events SET action = 'x'"))).rejects.toThrow(/permission denied/);
  });
});
