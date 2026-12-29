import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withOrgTransaction } from '../src/transactions.js';
import { startTestDatabase, type TestDatabase } from './postgres.js';

let database: TestDatabase;
let orgA: string;
let orgB: string;
let member: string;
let device: string;
let session: string;

beforeAll(async () => {
  database = await startTestDatabase();
  [orgA, orgB] = (await database.owner.query<{ id: string }>("INSERT INTO boss.orgs (name) VALUES ('甲'), ('乙') RETURNING id")).rows.map(row => row.id) as [string, string];
  member = (await database.owner.query<{ id: string }>("INSERT INTO boss.members (org_id, kind, name) VALUES ($1, 'human', '甲成员') RETURNING id", [orgA])).rows[0]!.id;
  device = await withOrgTransaction(database.runtime, { orgId: orgA }, async tx =>
    (await tx.client.query<{ id: string }>("INSERT INTO boss.devices (org_id, member_id, name, platform) VALUES ($1, $2, 'MacBook', 'darwin') RETURNING id", [orgA, member])).rows[0]!.id);
  session = await withOrgTransaction(database.runtime, { orgId: orgA }, async tx =>
    (await tx.client.query<{ id: string }>(
      `INSERT INTO boss.ai_sessions (org_id, member_id, device_id, tool, external_id, project, turns, started_at, ended_at)
       VALUES ($1, $2, $3, 'codex', 'thread-1', 'boss-ai', 3, '2026-11-09T01:00:00Z', '2026-11-09T02:30:00Z') RETURNING id`, [orgA, member, device])).rows[0]!.id);
});

afterAll(async () => {
  await database?.close();
});

describe('device credentials', () => {
  it('keeps pairing codes and device tokens in the credential schema only', async () => {
    await database.auth.query("INSERT INTO boss_auth.pairing_codes (code_digest, org_id, member_id, expires_at) VALUES (decode(repeat('ab', 32), 'hex'), $1, $2, now() + interval '10 minutes')", [orgA, member]);
    await database.auth.query("INSERT INTO boss_auth.device_tokens (org_id, device_id, token_digest) VALUES ($1, $2, decode(repeat('cd', 32), 'hex'))", [orgA, device]);
    await expect(database.runtime.query('SELECT * FROM boss_auth.device_tokens')).rejects.toThrow(/permission denied/);
    await expect(database.auth.query('SELECT * FROM boss.devices')).rejects.toThrow(/permission denied/);
  });

  it('rejects tokens for devices that do not exist', async () => {
    await expect(database.auth.query("INSERT INTO boss_auth.device_tokens (org_id, device_id, token_digest) VALUES ($1, gen_random_uuid(), decode(repeat('ef', 32), 'hex'))", [orgA]))
      .rejects.toThrow(/device_tokens_device_fk/);
  });
});

describe('usage records', () => {
  it('accepts one row per session, model and whole hour', async () => {
    const insert = (input: number) => withOrgTransaction(database.runtime, { orgId: orgA }, tx => tx.client.query(
      `INSERT INTO boss.usage_records (org_id, member_id, session_id, tool, model, bucket_start, input, output, cache_read, cache_write)
       VALUES ($1, $2, $3, 'codex', 'gpt-6.1', '2026-11-09T01:00:00Z', $4, 2, 300, 0)`, [orgA, member, session, input]));
    await insert(10);
    await expect(insert(1)).rejects.toThrow(/usage_records_pkey/);
  });

  it('rejects buckets that do not start on the hour and negative counts', async () => {
    await expect(withOrgTransaction(database.runtime, { orgId: orgA }, tx => tx.client.query(
      `INSERT INTO boss.usage_records (org_id, member_id, session_id, tool, model, bucket_start, input, output, cache_read, cache_write)
       VALUES ($1, $2, $3, 'codex', 'gpt-6.1', '2026-11-09T01:30:00Z', 1, 1, 1, 1)`, [orgA, member, session]))).rejects.toThrow(/usage_records_bucket_hour/);
    await expect(withOrgTransaction(database.runtime, { orgId: orgA }, tx => tx.client.query(
      `INSERT INTO boss.usage_records (org_id, member_id, session_id, tool, model, bucket_start, input, output, cache_read, cache_write)
       VALUES ($1, $2, $3, 'codex', 'gpt-6.1', '2026-11-09T03:00:00Z', -1, 1, 1, 1)`, [orgA, member, session]))).rejects.toThrow(/usage_records_counts_nonnegative/);
  });

  it('rejects malformed tool identifiers at the database constraint layer', async () => {
    await expect(withOrgTransaction(database.runtime, { orgId: orgA }, tx => tx.client.query(
      `INSERT INTO boss.ai_sessions (org_id, member_id, tool, external_id, project, started_at, ended_at)
       VALUES ($1, $2, 'Notepad!', 'x', 'p', now(), now())`, [orgA, member]))).rejects.toThrow(/ai_sessions_tool_valid/);
  });

  it('isolates devices, sessions, usage and daily rollups by organization', async () => {
    const counts = await withOrgTransaction(database.runtime, { orgId: orgB }, async tx => Promise.all(
      ['devices', 'ai_sessions', 'usage_records', 'usage_daily'].map(async table => (await tx.client.query(`SELECT 1 FROM boss.${table}`)).rowCount),
    ));
    expect(counts).toEqual([0, 0, 0, 0]);
  });

  it('lets the runtime rebuild daily rollups but not delete raw usage', async () => {
    await withOrgTransaction(database.runtime, { orgId: orgA }, async tx => {
      await tx.client.query(
        `INSERT INTO boss.usage_daily (org_id, member_id, local_date, tool, model, project, input, output, cache_read, cache_write, cost_minor, sessions)
         VALUES ($1, $2, '2026-11-09', 'codex', 'gpt-6.1', 'boss-ai', 10, 2, 300, 0, 1, 1)`, [orgA, member]);
      await tx.client.query('DELETE FROM boss.usage_daily WHERE member_id = $1', [member]);
    });
    await expect(withOrgTransaction(database.runtime, { orgId: orgA }, tx => tx.client.query('DELETE FROM boss.usage_records'))).rejects.toThrow(/permission denied/);
  });
});
