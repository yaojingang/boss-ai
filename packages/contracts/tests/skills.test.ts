import { describe, expect, it } from 'vitest';
import { personalTokenSchema, skillManifestSchema, skillRunSchema, taskReportSchema } from '../src/skills.js';

const member = '00000000-0000-4000-8000-000000000001';
describe('Skill and reporting contracts', () => {
  it('accepts a bounded declarative manifest with an owner and rejects executable or unknown fields', () => {
    const manifest = { name: 'acme-build', version: '1.0.0', owner: member, description: '构建产品', inputs: { project: 'string' }, outputs: { url: 'string' }, value_tags: ['产品能力'] };
    expect(skillManifestSchema.parse(manifest)).toEqual(manifest);
    for (const change of [{ name: '../escape' }, { version: 'latest' }, { owner: 'unknown' }, { execute: 'sh deploy' }, { inputs: { code: 'x'.repeat(201) } }]) expect(skillManifestSchema.safeParse({ ...manifest, ...change }).success).toBe(false);
  });
  it('stores run tokens as decimal strings with bigint bounds and validates output links', () => {
    const run = { skill: 'acme-build', version: '1.0.0', member_id: member, project: 'Acme', started_at: '2026-11-13T01:00:00Z', duration_ms: 100, tokens: '9007199254740991', status: 'succeeded', result: '构建完成', artifacts: [{ title: '发布记录', kind: 'deploy', url: 'https://example.com/releases/1' }] };
    expect(skillRunSchema.parse(run).tokens).toBe('9007199254740991');
    for (const change of [{ tokens: '9223372036854775808' }, { tokens: 'not-a-number' }, { tokens: 123 }, { duration_ms: -1 }, { artifacts: [{ title: 'bad', kind: 'file', url: 'not-a-url' }] }, { artifacts: [{ title: 'bad', kind: 'file', url: 'javascript:alert(1)' }] }, { artifacts: [{ title: 'bad', kind: 'file', url: 'https://user:password@example.com/file' }] }]) expect(skillRunSchema.safeParse({ ...run, ...change }).success).toBe(false);
  });
  it('requires a stable report identity, bounded next steps and rejects injected organization fields', () => {
    const report = { external_id: 'task-1', title: '产品交付', project: 'Acme', status: 'done', next: ['补充说明'] };
    expect(taskReportSchema.parse(report)).toMatchObject({ external_id: 'task-1', artifacts: [], next: ['补充说明'] });
    for (const change of [{ external_id: '' }, { next: Array(6).fill('next') }, { org_id: member }, { session_id: 'invalid' }]) expect(taskReportSchema.safeParse({ ...report, ...change }).success).toBe(false);
  });
  it('keeps personal tokens limited to a name, optional subject and future expiry input', () => {
    expect(personalTokenSchema.parse({ name: 'Codex' })).toEqual({ name: 'Codex' });
    expect(personalTokenSchema.safeParse({ name: 'Codex', scopes: ['*'] }).success).toBe(false);
    expect(personalTokenSchema.safeParse({ name: '', memberId: member }).success).toBe(false);
  });
});
