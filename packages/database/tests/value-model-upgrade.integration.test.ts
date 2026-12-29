import { PostgreSqlContainer } from '@testcontainers/postgresql';
import pg from 'pg';
import { expect, it } from 'vitest';
import { applyMigrations, loadMigrations, schemaIsCurrent } from '../src/migrations.js';

it('upgrades the existing ten migrations without renumbering or rewriting data', async () => {
  const container = await new PostgreSqlContainer('postgres:18-alpine').start();
  const owner = new pg.Pool({ connectionString: container.getConnectionUri() });
  try {
    const migrations = await loadMigrations();
    await applyMigrations(owner, migrations.slice(0, 10));
    const org = (await owner.query<{ id: string }>("INSERT INTO boss.orgs (name) VALUES ('Acme upgrade') RETURNING id")).rows[0]!.id;
    const member = (await owner.query<{ id: string }>("INSERT INTO boss.members (org_id, kind, name) VALUES ($1, 'human', 'Staff') RETURNING id", [org])).rows[0]!.id;
    const task = (await owner.query<{ id: string }>("INSERT INTO boss.tasks (org_id, member_id, local_date, group_key, title, project, status, started_at, ended_at) VALUES ($1, $2, '2026-11-13', 'task', 'Existing task', 'Acme', 'done', now(), now()) RETURNING id", [org, member])).rows[0]!.id;
    await owner.query("INSERT INTO boss.value_assessments (org_id, task_id, model_version, dimensions, score, grade, reason, reviewed_score) VALUES ($1, $2, 'v1', '{}', 70, 'B', 'Existing assessment', 85)", [org, task]);
    const before = (await owner.query('SELECT id, checksum FROM boss_meta.schema_migrations ORDER BY id')).rows;
    expect(await applyMigrations(owner, migrations.slice(0, 11))).toEqual(['0011_value_models']);
    expect((await owner.query('SELECT id, checksum FROM boss_meta.schema_migrations ORDER BY id LIMIT 10')).rows).toEqual(before);
    expect((await owner.query('SELECT title FROM boss.tasks WHERE id = $1', [task])).rows).toEqual([{ title: 'Existing task' }]);
    expect((await owner.query('SELECT model_version, reviewed_score, grade_bands FROM boss.value_assessments WHERE task_id = $1', [task])).rows).toEqual([{ model_version: 'v1', reviewed_score: 85, grade_bands: { A: 80, B: 60, C: 40 } }]);
    expect((await owner.query('SELECT version, status FROM boss.value_models WHERE org_id = $1', [org])).rows).toEqual([{ version: 1, status: 'active' }]);
    expect(await applyMigrations(owner, migrations.slice(0, 13))).toEqual(['0012_git_evidence', '0013_evidence_refresh']);
    const previousThirteen = (await owner.query('SELECT id, checksum FROM boss_meta.schema_migrations ORDER BY id')).rows;
    expect(await applyMigrations(owner, migrations.slice(0, 14))).toEqual(['0014_reassessment_reviews']);
    expect((await owner.query('SELECT id, checksum FROM boss_meta.schema_migrations ORDER BY id LIMIT 13')).rows).toEqual(previousThirteen);
    expect((await owner.query('SELECT from_score, to_score, legacy FROM boss.assessment_reviews WHERE task_id = $1', [task])).rows).toEqual([{ from_score: null, to_score: 85, legacy: true }]);
    expect(await applyMigrations(owner, migrations)).toEqual(['0015_skills_reports','0016_price_books','0017_liekan_integration','0018_system_usage','0019_collector_diagnostics','0020_llm_request_ids','0021_feishu_card_receipts','0022_okr_management','0023_site_settings','0024_admin_cli_tokens','0025_web_releases','0026_web_releases_v2','0027_collector_policy_heartbeat','0028_multi_tool_collectors','0029_ai_workbenches','0030_permanent_admin_cli_tokens','0031_admin_username','0032_session_summaries_and_llm_settings','0033_task_monthly_indexes']);
    await expect(owner.query('DELETE FROM boss.tasks WHERE id=$1',[task])).rejects.toMatchObject({code:'23001',constraint:'assessment_reviews_org_id_task_id_fkey'});
    expect((await owner.query('SELECT reviewed_score FROM boss.value_assessments WHERE task_id=$1',[task])).rows).toEqual([{reviewed_score:85}]);
    expect(await applyMigrations(owner, migrations)).toEqual([]);
    expect(await schemaIsCurrent(owner)).toBe(true);
  } finally { await owner.end(); await container.stop(); }
}, 60_000);
