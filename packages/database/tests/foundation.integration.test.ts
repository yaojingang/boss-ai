import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyMigrations, loadMigrations, schemaIsCurrent } from '../src/migrations.js';
import { withOrgTransaction } from '../src/transactions.js';
import { startTestDatabase, type TestDatabase } from './postgres.js';

let database: TestDatabase;
let orgA: string;
let orgB: string;

beforeAll(async () => {
  database = await startTestDatabase();
  const { rows } = await database.owner.query<{ id: string }>("INSERT INTO boss.orgs (name) VALUES ('甲组织'), ('乙组织') RETURNING id");
  [orgA, orgB] = rows.map(row => row.id) as [string, string];
  await database.owner.query("INSERT INTO boss.members (org_id, kind, name, email) VALUES ($1, 'human', '甲成员', 'a@example.com'), ($2, 'human', '乙成员', 'b@example.com')", [orgA, orgB]);
});

afterAll(async () => {
  await database?.close();
});

describe('migrations', () => {
  it('replays identical history as a no-op and reports the schema as current', async () => {
    expect(await applyMigrations(database.owner, await loadMigrations())).toEqual([]);
    expect(await schemaIsCurrent(database.runtime)).toBe(true);
    expect(await schemaIsCurrent(database.runtime, [])).toBe(false);
  });

  it('rejects applied history whose SQL changed', async () => {
    const changed = (await loadMigrations()).map(migration => ({ ...migration, sql: `${migration.sql}\n-- edited` }));
    await expect(applyMigrations(database.owner, changed)).rejects.toThrow(/different checksum/);
  });
});

describe('organization isolation', () => {
  it('shows no rows without an organization context', async () => {
    const { rows } = await database.runtime.query('SELECT id FROM boss.members');
    expect(rows).toEqual([]);
  });

  it('shows only members of the organization in context', async () => {
    const names = await withOrgTransaction(database.runtime, { orgId: orgA }, async tx => (await tx.client.query<{ name: string }>('SELECT name FROM boss.members')).rows.map(row => row.name));
    expect(names).toEqual(['甲成员']);
  });

  it('rejects writing a row for another organization', async () => {
    await expect(withOrgTransaction(database.runtime, { orgId: orgA }, tx =>
      tx.client.query("INSERT INTO boss.members (org_id, kind, name) VALUES ($1, 'human', '越权写入')", [orgB]))).rejects.toThrow(/row-level security/);
  });

  it('keeps organizations and migration history read-only for the runtime role', async () => {
    await expect(withOrgTransaction(database.runtime, { orgId: orgA }, tx => tx.client.query("UPDATE boss.orgs SET name = '改名'"))).rejects.toThrow(/permission denied/);
    await expect(database.runtime.query('SELECT * FROM boss_meta.schema_migrations')).rejects.toThrow(/permission denied/);
  });

  it('runs as a role that cannot bypass row-level security', async () => {
    const { rows } = await database.runtime.query<{ rolsuper: boolean; rolbypassrls: boolean }>('SELECT r.rolsuper, r.rolbypassrls FROM pg_roles r WHERE r.rolname = current_user');
    expect(rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
  });

  it('requires an owner for agent members', async () => {
    await expect(withOrgTransaction(database.runtime, { orgId: orgA }, tx =>
      tx.client.query("INSERT INTO boss.members (org_id, kind, name) VALUES ($1, 'agent', '巡检 Agent')", [orgA]))).rejects.toThrow(/members_agent_has_owner/);
  });

  it('rejects a context that is not a UUID', async () => {
    await expect(withOrgTransaction(database.runtime, { orgId: "x' OR true" }, async () => 1)).rejects.toThrow(/UUID/);
  });
});
