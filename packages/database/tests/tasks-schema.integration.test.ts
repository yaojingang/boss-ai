import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withOrgTransaction } from '../src/transactions.js';
import { startTestDatabase, type TestDatabase } from './postgres.js';

let database: TestDatabase;
let orgA: string;
let orgB: string;
let member: string;

const insertTask = (values: Record<string, unknown> = {}) => withOrgTransaction(database.runtime, { orgId: orgA }, async tx =>
  (await tx.client.query<{ id: string }>(
    `INSERT INTO boss.tasks (org_id, member_id, local_date, group_key, title, project, type, status, started_at, ended_at)
     VALUES ($1, $2, '2026-11-09', $3, '后端方案', 'boss-ai', $4, $5, now(), now()) RETURNING id`,
    [orgA, member, values.key ?? `k-${Math.random()}`, values.type ?? '产品能力', values.status ?? 'done'])).rows[0]!.id);

beforeAll(async () => {
  database = await startTestDatabase();
  [orgA, orgB] = (await database.owner.query<{ id: string }>("INSERT INTO boss.orgs (name) VALUES ('甲'), ('乙') RETURNING id")).rows.map(row => row.id) as [string, string];
  member = (await database.owner.query<{ id: string }>("INSERT INTO boss.members (org_id, kind, name) VALUES ($1, 'human', '甲成员') RETURNING id", [orgA])).rows[0]!.id;
});

afterAll(async () => {
  await database?.close();
});

describe('tasks and digests schema', () => {
  it('accepts known types and statuses only', async () => {
    await insertTask();
    await expect(insertTask({ type: '摸鱼' })).rejects.toThrow(/tasks_type_valid/);
    await expect(insertTask({ status: 'todo' })).rejects.toThrow(/tasks_status_valid/);
  });

  it('keeps one task per member, day and group', async () => {
    await insertTask({ key: 'codex:root-1' });
    await expect(insertTask({ key: 'codex:root-1' })).rejects.toThrow(/tasks_group_unique/);
  });

  it('bounds value scores and grades, and removes assessments with their task', async () => {
    const task = await insertTask();
    const assess = (score: number, grade: string) => withOrgTransaction(database.runtime, { orgId: orgA }, tx => tx.client.query(
      "INSERT INTO boss.value_assessments (task_id, org_id, model_version, dimensions, score, grade, reason) VALUES ($1, $2, 'v1', '{}', $3, $4, '依据')",
      [task, orgA, score, grade]));
    await expect(assess(120, 'A')).rejects.toThrow(/value_assessments_score_range/);
    await expect(assess(80, 'S')).rejects.toThrow(/value_assessments_grade_valid/);
    await assess(80, 'A');
    await withOrgTransaction(database.runtime, { orgId: orgA }, tx => tx.client.query('DELETE FROM boss.tasks WHERE id = $1', [task]));
    expect((await database.owner.query('SELECT 1 FROM boss.value_assessments WHERE task_id = $1', [task])).rowCount).toBe(0);
  });

  it('isolates tasks, digests and LLM calls by organization', async () => {
    await withOrgTransaction(database.runtime, { orgId: orgA }, async tx => {
      await tx.client.query("INSERT INTO boss.daily_digests (org_id, member_id, local_date, summary, todo, source, pipeline_version, generated_at) VALUES ($1, $2, '2026-11-09', '摘要', '{}', 'rules', 'p1', now())", [orgA, member]);
      await tx.client.query("INSERT INTO boss.llm_calls (org_id, purpose, model, prompt_version, input_hash, status, latency_ms) VALUES ($1, 'digest', 'm', 'v1', repeat('a', 64), 'succeeded', 10)", [orgA]);
    });
    const seen = await withOrgTransaction(database.runtime, { orgId: orgB }, async tx => Promise.all(
      ['tasks', 'daily_digests', 'llm_calls', 'value_assessments'].map(async table => (await tx.client.query(`SELECT 1 FROM boss.${table}`)).rowCount)));
    expect(seen).toEqual([0, 0, 0, 0]);
  });

  it('lets the runtime enumerate organizations only through the schedule function', async () => {
    const { rows } = await database.runtime.query<{ id: string; timezone: string }>('SELECT id, timezone FROM boss_meta.org_schedules()');
    expect(rows.map(row => row.id)).toEqual([orgA, orgB]);
    expect((await database.runtime.query('SELECT id FROM boss.orgs')).rowCount).toBe(0);
  });

  it('keeps LLM calls append-only', async () => {
    await expect(withOrgTransaction(database.runtime, { orgId: orgA }, tx => tx.client.query("UPDATE boss.llm_calls SET status = 'failed'"))).rejects.toThrow(/permission denied/);
  });
  it('isolates immutable call reservations while a result is still unknown', async () => {
    await withOrgTransaction(database.runtime, { orgId: orgA }, ({ client }) => client.query('INSERT INTO boss.llm_call_reservations (org_id) VALUES ($1)', [orgA]));
    expect((await withOrgTransaction(database.runtime, { orgId: orgB }, ({ client }) => client.query('SELECT * FROM boss.llm_call_reservations'))).rows).toEqual([]);
    await expect(withOrgTransaction(database.runtime, { orgId: orgA }, ({ client }) => client.query('DELETE FROM boss.llm_call_reservations'))).rejects.toThrow(/permission denied/);
    await expect(withOrgTransaction(database.runtime, { orgId: orgA }, ({ client }) => client.query('UPDATE boss.llm_call_reservations SET created_at = now()'))).rejects.toThrow(/permission denied/);
    expect((await database.owner.query("SELECT relrowsecurity,relforcerowsecurity FROM pg_class WHERE oid='boss.llm_call_reservations'::regclass")).rows[0]).toEqual({ relrowsecurity:true,relforcerowsecurity:true });
  });
});
