import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuthService } from '../../authn/src/auth-service.js';
import { DeviceCredentials } from '../../authn/src/devices.js';
import type { DigestOutput } from '../../contracts/src/tasks.js';
import { startTestDatabase, type TestDatabase } from '../../database/tests/postgres.js';
import { MemberService } from '../../iam/src/members.js';
import { DeviceService } from '../../ingest/src/devices.js';
import { IngestService } from '../../ingest/src/ingest.js';
import type { DigestInput, DigestModel } from '../src/model.js';
import { DigestPipeline } from '../src/pipeline.js';
import { DigestService } from '../src/digests.js';
import { withOrgTransaction, type ConnectionPool } from '../../database/src/transactions.js';
import { refreshDigests } from '../src/scheduler.js';
import { ValueModelService } from '../src/value-models.js';

let database: TestDatabase;
let orgId: string;
let memberId: string;
const clock = () => new Date('2026-11-09T14:00:00Z'); // 北京时间 22:00
const DATE = '2026-11-09';

class FakeModel implements DigestModel {
  readonly name = 'fake-model';
  readonly promptVersion = 'digest-v1';
  inputs: DigestInput[] = [];
  fail = false;
  async complete(input: DigestInput) {
    this.inputs.push(input);
    if (this.fail) throw new Error('upstream 502');
    const output: DigestOutput = {
      summary: '今天主要推进 BOSS AI 后端方案与 GEO 采集。',
      next: ['开始 W0 骨架'],
      tasks: input.candidates.map(candidate => ({
        index: candidate.index, title: `模型：${candidate.prompts[0] ?? candidate.project}`, status: 'done', type: candidate.project === 'geo' ? '客户交付' : '产品能力',
        business: 80, completion: 90, reuse: 70, strategy: 60, reason: `依据 ${candidate.project}`,
      })),
    };
    return { output, promptTokens: 1200, completionTokens: 300, externalRequestId: 'req_fixture' };
  }
}

const sql = async <T extends Record<string, unknown>>(text: string, values: unknown[] = []) => (await database.owner.query<T>(text, values)).rows;
const tasks = () => sql<{ title: string; project: string; type: string | null; status: string; sessions: number; origin: string; group_key: string }>(
  'SELECT title, project, type, status, sessions, origin, group_key FROM boss.tasks WHERE member_id = $1 AND local_date = $2 ORDER BY tokens DESC', [memberId, DATE]);
const digest = () => sql<{ summary: string; todo: { done: { text: string }[]; doing: unknown[]; next: { text: string }[] }; source: string; status: string; generated_at: Date }>(
  'SELECT summary, todo, source, status, generated_at FROM boss.daily_digests WHERE member_id = $1 AND local_date = $2', [memberId, DATE]).then(rows => rows[0]!);

beforeAll(async () => {
  database = await startTestDatabase();
  const members = new MemberService(database.runtime, new AuthService(database.auth));
  const devices = new DeviceService(database.runtime, new DeviceCredentials(database.auth, clock), clock);
  const ingest = new IngestService(database.runtime, clock);
  orgId = (await sql<{ id: string }>("INSERT INTO boss.orgs (name) VALUES ('Acme 团队') RETURNING id"))[0]!.id;
  memberId = (await sql<{ id: string }>("INSERT INTO boss.members (org_id, kind, name) VALUES ($1, 'human', 'Acme 管理员') RETURNING id", [orgId]))[0]!.id;
  const actor = (await members.loadActor(orgId, memberId))!;
  const device = (await devices.authenticate((await devices.pair({ code: (await devices.createPairingCode(actor)).code, name: 'mac', platform: 'darwin' })).token))!;
  const session = (id: string, project: string, start: string, end: string, extra: Record<string, unknown> = {}) =>
    ({ tool: 'codex', externalId: id, project, turns: 1, startedAt: start, endedAt: end, ...extra });
  await ingest.recordSessions(device, [
    session('old-parent', 'boss-ai', '2026-11-08T05:00:00Z', '2026-11-08T06:00:00Z', { promptSummary: '昨天的父会话' }),
    session('P', 'boss-ai', '2026-11-09T02:00:00Z', '2026-11-09T03:00:00Z', { promptSummary: '做后端方案', turns: 4 }),
    session('C', 'boss-ai', '2026-11-09T02:10:00Z', '2026-11-09T02:50:00Z', { parentExternalId: 'P', turns: 0 }),
    session('R', 'boss-ai', '2026-11-09T03:10:00Z', '2026-11-09T03:40:00Z', { turns: 2 }),
    session('Q', 'geo', '2026-11-09T06:00:00Z', '2026-11-09T07:00:00Z', { promptSummary: 'GEO 采集', turns: 3 }),
    session('S', 'boss-ai', '2026-11-09T12:00:00Z', '2026-11-09T13:30:00Z', { promptSummary: '写日报', turns: 2 }),
    session('late-child', 'boss-ai', '2026-11-09T09:00:00Z', '2026-11-09T09:20:00Z', { parentExternalId: 'old-parent', turns: 0 }),
  ]);
  const usage = (id: string, at: string, cacheRead: number) => ({ tool: 'codex', sessionExternalId: id, model: 'gpt-6.1', bucketStart: at, input: 1000, output: 100, cacheRead, cacheWrite: 0 });
  await ingest.recordUsage(device, [
    usage('old-parent', '2026-11-08T05:00:00Z', 100_000),
    usage('P', '2026-11-09T02:00:00Z', 900_000), usage('C', '2026-11-09T02:00:00Z', 300_000), usage('R', '2026-11-09T03:00:00Z', 200_000),
    usage('Q', '2026-11-09T06:00:00Z', 2_000_000), usage('S', '2026-11-09T13:00:00Z', 50_000), usage('late-child', '2026-11-09T09:00:00Z', 70_000),
  ]);
});

beforeEach(async () => {
  await database.owner.query('DELETE FROM boss.daily_digests');
  await database.owner.query('DELETE FROM boss.tasks');
  await database.owner.query('DELETE FROM boss.llm_calls');
  await database.owner.query('DELETE FROM boss.llm_call_reservations');
  await database.owner.query('DELETE FROM boss.value_models');
});

afterAll(async () => {
  await database?.close();
});

describe('grouping and rules fallback', () => {
  it('keeps a manual task edit made while generation is writing tasks', async () => {
    const original = new DigestPipeline(database.runtime, new FakeModel(), { now: clock });
    await original.run(orgId, memberId, DATE);
    const taskId = (await sql<{ id: string }>('SELECT id FROM boss.tasks WHERE member_id = $1 AND project = $2', [memberId, 'geo']))[0]!.id;
    let pause!: () => void;
    let resume!: () => void;
    const paused = new Promise<void>(resolve => { pause = resolve; });
    const resumed = new Promise<void>(resolve => { resume = resolve; });
    const controlled: ConnectionPool = { connect: async () => {
      const client = await database.runtime.connect();
      return new Proxy(client, { get(target, key) {
        if (key === 'query') return async (...args: unknown[]) => {
          const result = await Reflect.apply(target.query, target, args);
          if (typeof args[0] === 'string' && args[0].startsWith('SELECT id, group_key, origin, type FROM boss.tasks')) { pause(); await resumed; }
          return result;
        };
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      } });
    } };
    const generation = new DigestPipeline(controlled, new FakeModel(), { now: clock }).run(orgId, memberId, DATE);
    let edit: Promise<void> | undefined;
    let settled = false;
    try {
      await paused;
      edit = new DigestService(database.runtime, original, clock).editTask({ orgId, memberId, departmentId: null, grants: [] }, taskId, { title: '手工最终标题' }).finally(() => { settled = true; });
      let waiting = false;
      for (let i = 0; i < 100 && !settled; i++) {
        const result = await database.owner.query<{ waiting: boolean }>("SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND (query LIKE '%FOR UPDATE OF t%' OR query LIKE '%pg_advisory_xact_lock%')) AS waiting");
        if (result.rows[0]!.waiting) { waiting = true; break; }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(waiting).toBe(true);
      resume();
      await generation;
      await edit;
      expect((await sql('SELECT title, origin FROM boss.tasks WHERE id = $1', [taskId]))[0]).toMatchObject({ title: '手工最终标题', origin: 'edited' });
    } finally {
      resume();
      await generation;
      await edit;
    }
  });

  it('folds sub-agents into their root, merges follow-on sessions and labels by rules without a model', async () => {
    const result = await new DigestPipeline(database.runtime, null, { now: clock }).run(orgId, memberId, DATE);
    expect(result).toEqual({ tasks: 4, source: 'rules' });
    expect((await tasks()).map(task => [task.title, task.project, task.sessions, task.type, task.status])).toEqual([
      ['GEO 采集', 'geo', 1, null, 'done'],
      ['做后端方案', 'boss-ai', 3, null, 'done'],
      ['昨天的父会话', 'boss-ai', 1, null, 'done'],
      ['写日报', 'boss-ai', 1, null, 'doing'],
    ]);
    expect((await sql('SELECT 1 FROM boss.value_assessments')).length).toBe(0);
    const view = await digest();
    expect(view.source).toBe('rules');
    expect(view.summary).toBe('11/09 共 4 项任务，主要在 geo、boss-ai；Token 352.7 万，等价成本 ¥5。');
    expect(view.todo.done.map(item => item.text)).toEqual(['GEO 采集', '做后端方案', '昨天的父会话']);
    expect(view.todo.next).toEqual([]);
  });
});

describe('with a model', () => {
  it('counts unfinished reservations and legacy calls without double-counting completed reserved calls', async () => {
    const model = new FakeModel();
    const pipeline = new DigestPipeline(database.runtime, model, { now: clock, dailyCallLimit: 2 });
    await pipeline.run(orgId, memberId, DATE);
    await pipeline.run(orgId, memberId, '2026-11-08');
    await pipeline.run(orgId, memberId, DATE);
    expect(model.inputs).toHaveLength(2);
    await database.owner.query('DELETE FROM boss.llm_calls');
    await database.owner.query('DELETE FROM boss.llm_call_reservations');
    await database.owner.query('INSERT INTO boss.llm_call_reservations (org_id) VALUES ($1)', [orgId]);
    const resumed = new FakeModel();
    await new DigestPipeline(database.runtime, resumed, { now:clock, dailyCallLimit:1 }).run(orgId,memberId,DATE);
    expect(resumed.inputs).toHaveLength(0);
    await database.owner.query('DELETE FROM boss.llm_call_reservations');
    await database.owner.query("INSERT INTO boss.llm_calls (org_id,purpose,model,prompt_version,input_hash,status,latency_ms) VALUES ($1,'digest','fixture','v1',repeat('a',64),'succeeded',0)",[orgId]);
    await new DigestPipeline(database.runtime, resumed, { now:clock, dailyCallLimit:1 }).run(orgId,memberId,DATE);
    expect(resumed.inputs).toHaveLength(0);
  });
  it('keeps a completed reassessment when an older normal refresh finishes later', async () => {
    await new DigestPipeline(database.runtime, new FakeModel(), { now: clock }).run(orgId, memberId, DATE);
    let release!: () => void; let entered!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const slow = new FakeModel(); const complete = slow.complete.bind(slow);
    slow.complete = async input => { entered(); await waiting; return complete(input); };
    const pending = new DigestPipeline(database.runtime, slow, { now: clock }).run(orgId, memberId, DATE);
    await started;
    try {
      const model = await new ValueModelService(database.runtime).create({ orgId, memberId, departmentId: null, grants: [{ role: 'system_admin', scope: { kind: 'org' } }] },
        { baseVersion: 'v1', weights: { business: 0, completion: 0, reuse: 0, strategy: 100, efficiency: 0 }, gradeBands: { A: 95, B: 75, C: 50 }, focusProjects: [] });
      const taskIds = (await sql<{ id: string }>('SELECT id FROM boss.tasks')).map(row => row.id);
      expect(await new DigestPipeline(database.runtime, new FakeModel()).reassess(orgId, { memberId, date: DATE, taskIds }, model, async () => {})).toMatchObject({ state: 'updated', updated: 4 });
      release();
      expect(await pending).toMatchObject({ skipped: 'superseded' });
      expect(await sql('SELECT DISTINCT model_version FROM boss.value_assessments')).toEqual([{ model_version: 'v2' }]);
    } finally { release(); await pending; }
  });
  it('stores only safe error codes when an upstream exception contains private configuration', async () => {
    const model = new FakeModel();
    model.complete = async () => { throw new Error('FAKE_PROVIDER_SECRET_123 invalid endpoint'); };
    await new DigestPipeline(database.runtime, model, { now: clock }).run(orgId, memberId, DATE);
    expect(await sql('SELECT status, error FROM boss.llm_calls')).toEqual([{ status: 'failed', error: 'LLM_REQUEST_FAILED' }]);
  });
  it('reserves the daily call allowance before an in-flight model request finishes', async () => {
    let release!: () => void; let entered!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const model = new FakeModel(); const complete = model.complete.bind(model);
    let requests = 0;
    model.complete = async input => {
      requests += 1;
      if (requests === 1) { entered(); await waiting; }
      return complete(input);
    };
    const pipeline = new DigestPipeline(database.runtime, model, { now: clock, dailyCallLimit: 1 });
    const first = pipeline.run(orgId, memberId, DATE);
    await started;
    try {
      await pipeline.run(orgId, memberId, '2026-11-08');
      release(); await first;
      expect(requests).toBe(1);
      expect((await sql('SELECT status FROM boss.llm_calls')).map(row => row.status)).toEqual(['succeeded']);
    } finally { release(); await first; }
  });
  it('snapshots the active model for each new assessment and sends focus projects to the model', async () => {
    const model = new FakeModel();
    const pipeline = new DigestPipeline(database.runtime, model, { now: clock });
    await pipeline.run(orgId, memberId, DATE);
    const first = await sql('SELECT model_version, score, grade FROM boss.value_assessments ORDER BY task_id');
    const actor = { orgId, memberId, departmentId: null, grants: [{ role: 'system_admin' as const, scope: { kind: 'org' as const } }] };
    await new ValueModelService(database.runtime).create(actor, { baseVersion: 'v1', weights: { business: 0, completion: 0, reuse: 0, strategy: 100, efficiency: 0 }, gradeBands: { A: 95, B: 75, C: 50 }, focusProjects: ['boss-ai'] });
    expect(await sql('SELECT model_version, score, grade FROM boss.value_assessments ORDER BY task_id')).toEqual(first);
    await pipeline.run(orgId, memberId, DATE);
    expect(model.inputs.at(-1)).toMatchObject({ valueModel: { version: 'v2', focusProjects: ['boss-ai'], weights: { strategy: 100 } } });
    expect(await sql('SELECT DISTINCT model_version, score, grade, grade_bands FROM boss.value_assessments')).toEqual([{ model_version: 'v2', score: 60, grade: 'C', grade_bands: { A: 95, B: 75, C: 50 } }]);
  });

  it('keeps the captured version if configuration changes during the model call', async () => {
    const model = new FakeModel();
    const complete = model.complete.bind(model);
    model.complete = async input => {
      await new ValueModelService(database.runtime).create({ orgId, memberId, departmentId: null, grants: [{ role: 'system_admin', scope: { kind: 'org' } }] },
        { baseVersion: 'v1', weights: { business: 0, completion: 0, reuse: 0, strategy: 100, efficiency: 0 }, gradeBands: { A: 95, B: 75, C: 50 }, focusProjects: [] });
      return complete(input);
    };
    await new DigestPipeline(database.runtime, model, { now: clock }).run(orgId, memberId, DATE);
    expect(await sql('SELECT DISTINCT model_version, score, grade FROM boss.value_assessments')).toEqual([{ model_version: 'v1', score: 76, grade: 'B' }]);
  });

  it('preserves reviewed assessments when a new model is published and the draft refreshes', async () => {
    const pipeline = new DigestPipeline(database.runtime, new FakeModel(), { now: clock });
    await pipeline.run(orgId, memberId, DATE);
    await database.owner.query("UPDATE boss.value_assessments SET reviewed_score = 85, reviewed_reason = 'Verified', reviewed_by = $1, reviewed_at = now()", [memberId]);
    const before = await sql('SELECT * FROM boss.value_assessments ORDER BY task_id');
    await new ValueModelService(database.runtime).create({ orgId, memberId, departmentId: null, grants: [{ role: 'system_admin', scope: { kind: 'org' } }] },
      { baseVersion: 'v1', weights: { business: 0, completion: 0, reuse: 0, strategy: 100, efficiency: 0 }, gradeBands: { A: 95, B: 75, C: 50 }, focusProjects: [] });
    await pipeline.run(orgId, memberId, DATE);
    expect(await sql('SELECT * FROM boss.value_assessments ORDER BY task_id')).toEqual(before);
  });

  it('rejects an old in-flight result after another refresh commits', async () => {
    let release!: () => void; let started!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { started = resolve; });
    const slow = new FakeModel(); const complete = slow.complete.bind(slow);
    slow.complete = async input => { started(); await waiting; return complete(input); };
    const oldRun = new DigestPipeline(database.runtime, slow, { now: clock }).run(orgId, memberId, DATE);
    await entered;
    try {
      await new ValueModelService(database.runtime).create({ orgId, memberId, departmentId: null, grants: [{ role: 'system_admin', scope: { kind: 'org' } }] },
        { baseVersion: 'v1', weights: { business: 0, completion: 0, reuse: 0, strategy: 100, efficiency: 0 }, gradeBands: { A: 95, B: 75, C: 50 }, focusProjects: [] });
      await new DigestPipeline(database.runtime, new FakeModel(), { now: clock }).run(orgId, memberId, DATE);
      release();
      expect(await oldRun).toMatchObject({ skipped: 'superseded', tasks: 0 });
      expect(await sql('SELECT DISTINCT model_version, score, grade FROM boss.value_assessments')).toEqual([{ model_version: 'v2', score: 60, grade: 'C' }]);
      expect((await sql('SELECT 1 FROM boss.llm_calls')).length).toBe(2);
    } finally { release(); await oldRun; }
  });

  it('sends only summaries and statistics, then stores labels, scores and the digest', async () => {
    const model = new FakeModel();
    expect(await new DigestPipeline(database.runtime, model, { now: clock }).run(orgId, memberId, DATE)).toEqual({ tasks: 4, source: 'llm' });
    const input = model.inputs[0]!;
    expect(input.member).toBe('Acme 管理员');
    expect(input.candidates[1]).toMatchObject({ project: 'boss-ai', prompts: ['做后端方案'], sessions: 3, subAgentSessions: 1, turns: 6 });
    expect(JSON.stringify(input)).not.toContain('session_id');
    const stored = await tasks();
    expect(stored[0]).toMatchObject({ title: '模型：GEO 采集', type: '客户交付', status: 'done' });
    const scores = await sql<{ score: number; grade: string; dimensions: Record<string, number> }>('SELECT score, grade, dimensions FROM boss.value_assessments ORDER BY score DESC');
    // 80×30 + 90×25 + 70×20 + 60×15 + 60×10（样本不足取中性）= 7550 / 100 → 76
    expect(scores[0]).toMatchObject({ score: 76, grade: 'B', dimensions: { efficiency: 60 } });
    const view = await digest();
    expect(view).toMatchObject({ source: 'llm', summary: '今天主要推进 BOSS AI 后端方案与 GEO 采集。' });
    expect(view.todo.next).toEqual([{ text: '开始 W0 骨架', tag: '' }]);
    const calls = await sql<{ status: string; prompt_tokens: number; model: string }>('SELECT status, prompt_tokens, model FROM boss.llm_calls');
    expect(calls).toEqual([{ status: 'succeeded', prompt_tokens: 1200, model: 'fake-model' }]);
  });

  it('keeps employee edits and edited ToDo lists on the next run', async () => {
    const model = new FakeModel();
    const pipeline = new DigestPipeline(database.runtime, model, { now: clock });
    await pipeline.run(orgId, memberId, DATE);
    await database.owner.query("UPDATE boss.tasks SET title = '员工改的标题', origin = 'edited' WHERE project = 'geo'");
    await database.owner.query(`UPDATE boss.daily_digests SET todo = '{"done":[{"text":"我自己写的","tag":""}],"doing":[],"next":[]}', todo_edited = true`);
    await pipeline.run(orgId, memberId, DATE);
    expect((await tasks())[0]).toMatchObject({ title: '员工改的标题', origin: 'edited' });
    expect((await digest()).todo.done).toEqual([{ text: '我自己写的', tag: '' }]);
  });

  it('leaves a confirmed digest untouched', async () => {
    const pipeline = new DigestPipeline(database.runtime, new FakeModel(), { now: clock });
    await pipeline.run(orgId, memberId, DATE);
    await database.owner.query("UPDATE boss.daily_digests SET status = 'confirmed'");
    const before = (await digest()).generated_at;
    expect(await pipeline.run(orgId, memberId, DATE)).toMatchObject({ skipped: 'confirmed' });
    expect((await digest()).generated_at).toEqual(before);
  });

  it('falls back to rules when the model fails and keeps earlier model labels', async () => {
    const model = new FakeModel();
    const pipeline = new DigestPipeline(database.runtime, model, { now: clock });
    await pipeline.run(orgId, memberId, DATE);
    model.fail = true;
    expect(await pipeline.run(orgId, memberId, DATE)).toEqual({ tasks: 4, source: 'rules' });
    expect((await tasks())[0]!.title).toBe('模型：GEO 采集');
    expect((await sql<{ status: string; error: string }>("SELECT status, error FROM boss.llm_calls WHERE status = 'failed'"))[0]).toEqual({ status: 'failed', error: 'LLM_REQUEST_FAILED' });
  });

  it('stops calling the model after the daily limit', async () => {
    const model = new FakeModel();
    await new DigestPipeline(database.runtime, model, { now: clock, dailyCallLimit: 0 }).run(orgId, memberId, DATE);
    expect(model.inputs).toHaveLength(0);
    expect((await digest()).source).toBe('rules');
  });

  it('reports model quota with reservations counted once and excludes other organizations', async () => {
    const pipeline = new DigestPipeline(database.runtime, new FakeModel(), { dailyCallLimit: 1 });
    const quota = () => withOrgTransaction(database.runtime, { orgId }, ({ client }) => pipeline.quota(client, orgId));
    expect(await quota()).toMatchObject({ enabled: true, used: 0, limit: 1, remaining: 1 });
    await pipeline.run(orgId, memberId, DATE);
    expect(await quota()).toEqual({ enabled: true, used: 1, limit: 1, remaining: 0 });
    expect((await database.owner.query('SELECT external_request_id FROM boss.llm_calls WHERE org_id=$1',[orgId])).rows).toEqual([{external_request_id:'req_fixture'}]);
    const other = (await database.owner.query("INSERT INTO boss.orgs(name) VALUES('Quota isolation') RETURNING id")).rows[0].id;
    await database.owner.query('INSERT INTO boss.llm_call_reservations(org_id) VALUES($1)', [other]);
    expect(await quota()).toEqual({ enabled: true, used: 1, limit: 1, remaining: 0 });
    expect(await withOrgTransaction(database.runtime, { orgId }, ({ client }) => new DigestPipeline(database.runtime, null).quota(client, orgId))).toMatchObject({ enabled: false });
    await database.owner.query('DELETE FROM boss.llm_call_reservations WHERE org_id=$1', [other]);
  });

  it('leaves private tasks out of the ToDo list', async () => {
    const pipeline = new DigestPipeline(database.runtime, new FakeModel(), { now: clock });
    await pipeline.run(orgId, memberId, DATE);
    await database.owner.query("UPDATE boss.tasks SET private = true WHERE project = 'geo'");
    await pipeline.run(orgId, memberId, DATE);
    expect((await digest()).todo.done.map(item => item.text)).not.toContain('模型：GEO 采集');
  });

  it('batches more than 40 candidates, keeps partial batch results on limit, and skips assessed tasks with onlyPending', async () => {
    const bulkMember = (await sql<{ id: string }>("INSERT INTO boss.members (org_id, kind, name) VALUES ($1, 'human', '高频员工') RETURNING id", [orgId]))[0]!.id;
    const bulkDate = '2026-11-07';
    // 写入 85 个不同会话（跨 2 个项目）以触发 3 批评估（40 + 40 + 5）
    for (let i = 1; i <= 85; i++) {
      const project = i % 2 === 0 ? 'boss-ai' : 'geo';
      const sid = (await sql<{ id: string }>(
        `INSERT INTO boss.ai_sessions (org_id, member_id, tool, external_id, project, prompt_summary, turns, started_at, ended_at)
         VALUES ($1, $2, 'codex', $3, $4, $5, 2, '2026-11-07T02:00:00Z', '2026-11-07T02:05:00Z') RETURNING id`,
        [orgId, bulkMember, `bulk-${i}`, project, `完成任务 #${i}`]))[0]!.id;
      await database.owner.query(
        `INSERT INTO boss.usage_records (org_id, member_id, session_id, tool, model, bucket_start, input, output, cache_read, cache_write, cost_minor, price_sample)
         VALUES ($1, $2, $3, 'codex', 'gpt-6.1', '2026-11-07T02:00:00Z', 100, 50, $4, 0, 1, true)`,
        [orgId, bulkMember, sid, i * 100]);
    }
    try {
      // 额度限制为 2：前 2 批（80 条）评估成功并落库，第 3 批（5 条）保留规则标题待评估
      const limitedModel = new FakeModel();
      const limitedPipeline = new DigestPipeline(database.runtime, limitedModel, { now: clock, dailyCallLimit: 2 });
      const first = await limitedPipeline.run(orgId, bulkMember, bulkDate);
      expect(first).toEqual({ tasks: 85, source: 'llm' });
      expect(limitedModel.inputs.map(item => item.candidates.length)).toEqual([40, 40]);
      const assessedAfterFirst = (await sql<{ count: number }>(
        'SELECT count(*)::int AS count FROM boss.value_assessments a JOIN boss.tasks t ON t.id = a.task_id WHERE t.member_id = $1 AND t.local_date = $2',
        [bulkMember, bulkDate]))[0]!.count;
      expect(assessedAfterFirst).toBe(80);
      const digestAfterFirst = (await sql<{ source: string; summary: string }>(
        'SELECT source, summary FROM boss.daily_digests WHERE member_id = $1 AND local_date = $2',
        [bulkMember, bulkDate]))[0]!;
      expect(digestAfterFirst.source).toBe('llm');

      // 使用 onlyPending 补评：仅向模型发送剩余 5 条待评估任务，且保留已有 LLM 日报摘要不被尾部批次覆盖
      const pendingModel = new FakeModel();
      const fullPipeline = new DigestPipeline(database.runtime, pendingModel, { now: clock, dailyCallLimit: 10 });
      const second = await fullPipeline.run(orgId, bulkMember, bulkDate, { onlyPending: true });
      expect(second).toEqual({ tasks: 85, source: 'llm' });
      expect(pendingModel.inputs.map(item => item.candidates.length)).toEqual([5]);
      const assessedAfterSecond = (await sql<{ count: number }>(
        'SELECT count(*)::int AS count FROM boss.value_assessments a JOIN boss.tasks t ON t.id = a.task_id WHERE t.member_id = $1 AND t.local_date = $2',
        [bulkMember, bulkDate]))[0]!.count;
      expect(assessedAfterSecond).toBe(85);
      const digestAfterSecond = (await sql<{ source: string; summary: string }>(
        'SELECT source, summary FROM boss.daily_digests WHERE member_id = $1 AND local_date = $2',
        [bulkMember, bulkDate]))[0]!;
      expect(digestAfterSecond).toEqual(digestAfterFirst);

      // 再次 onlyPending：全部已评估，不额外消耗模型调用，且保留 source='llm' 与摘要
      pendingModel.inputs = [];
      const third = await fullPipeline.run(orgId, bulkMember, bulkDate, { onlyPending: true });
      expect(third).toEqual({ tasks: 85, source: 'llm' });
      expect(pendingModel.inputs).toHaveLength(0);
      const digestAfterThird = (await sql<{ source: string; summary: string }>(
        'SELECT source, summary FROM boss.daily_digests WHERE member_id = $1 AND local_date = $2',
        [bulkMember, bulkDate]))[0]!;
      expect(digestAfterThird).toEqual(digestAfterFirst);

      // 已复核任务即使旧模型版本不同也不应被 onlyPending 反复重评
      await database.owner.query(
        `UPDATE boss.value_assessments SET model_version = 'v0', reviewed_score = 95
          WHERE task_id = (SELECT id FROM boss.tasks WHERE member_id = $1 AND local_date = $2 LIMIT 1)`,
        [bulkMember, bulkDate]);
      pendingModel.inputs = [];
      await fullPipeline.run(orgId, bulkMember, bulkDate, { onlyPending: true });
      expect(pendingModel.inputs).toHaveLength(0);
    } finally {
      await database.owner.query('DELETE FROM boss.daily_digests WHERE member_id = $1', [bulkMember]);
      await database.owner.query('DELETE FROM boss.tasks WHERE member_id = $1', [bulkMember]);
      await database.owner.query('DELETE FROM boss.usage_records WHERE member_id = $1', [bulkMember]);
      await database.owner.query('DELETE FROM boss.ai_sessions WHERE member_id = $1', [bulkMember]);
      await database.owner.query('DELETE FROM boss.members WHERE id = $1', [bulkMember]);
    }
  });
});

describe('scheduled refresh', () => {
  it('generates today’s digest for every member with usage', async () => {
    const result = await refreshDigests(database.runtime, new DigestPipeline(database.runtime, null, { now: clock }), clock());
    expect(result).toEqual({ runs: 1, failures: 0 });
    expect((await digest()).source).toBe('rules');
  });

  it('also finishes yesterday shortly after midnight and keeps going after a failure', async () => {
    const early = new Date('2026-11-09T16:30:00Z'); // 北京时间 11/10 00:30
    const failing = { run: async () => { throw new Error('boom'); } } as unknown as DigestPipeline;
    const messages: string[] = [];
    expect(await refreshDigests(database.runtime, failing, early, message => messages.push(message))).toEqual({ runs: 0, failures: 1 });
    expect(messages[0]).toContain('2026-11-09');
  });
});
