import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadGitWebhooks, verifyGitSignature, parseGitPayload } from '../src/git-protocol.js';
const now = new Date('2026-11-13T01:00:00Z');
const source = { provider: 'github' as const, repository: 'acme/app' };
const payload = { repository: { full_name: 'acme/app' }, ref: 'refs/heads/main', commits: [{ id: 'a'.repeat(40), message: 'Ship report\nprivate body', timestamp: now.toISOString(), author: { email: 'staff@example.com' }, added: ['secret-code.ts'] }] };
describe('Git webhook protocol', () => {
  it('matches GitHub’s published signature vector and rejects modified or malformed bodies', () => {
    const signature = 'sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17';
    expect(verifyGitSignature('github', "It's a Secret to Everybody", Buffer.from('Hello, World!'), { 'x-hub-signature-256': signature }, now)).toBe(true);
    for (const value of [undefined, 'sha1=abc', 'sha256=ab', 'sha256=' + '0'.repeat(64)]) expect(verifyGitSignature('github', 'secret', Buffer.from('Hello, World!'), { 'x-hub-signature-256': value }, now)).toBe(false);
    expect(verifyGitSignature('github', "It's a Secret to Everybody", Buffer.from('Hello, World?'), { 'x-hub-signature-256': signature }, now)).toBe(false);
  });
  it('checks Gitee HMAC, URL encoding and timestamp freshness without accepting passwords', () => {
    const timestamp = String(now.getTime()); const token = createHmac('sha256', 'secret').update(timestamp + '\nsecret').digest('base64');
    for (const sign of [token, encodeURIComponent(token)]) expect(verifyGitSignature('gitee', 'secret', Buffer.from('{}'), { 'x-gitee-timestamp': timestamp, 'x-gitee-token': sign }, now)).toBe(true);
    for (const headers of [{ 'x-gitee-token': 'secret' }, { 'x-gitee-timestamp': 'bad', 'x-gitee-token': token }, { 'x-gitee-timestamp': timestamp, 'x-gitee-token': '%' }, { 'x-gitee-timestamp': timestamp, 'x-gitee-token': 'bad' }]) expect(verifyGitSignature('gitee', 'secret', Buffer.from('{}'), headers, now)).toBe(false);
    expect(verifyGitSignature('gitee', 'secret', Buffer.from('{}'), { 'x-gitee-timestamp': timestamp, 'x-gitee-token': token }, new Date(now.getTime() + 3_600_001))).toBe(false);
  });
  it('loads only validated server-side source/organization bindings without exposing secret values in errors', () => {
    expect(loadGitWebhooks({}).size).toBe(0);
    const entry = { sourceId: '11111111-1111-4111-8111-111111111111', orgId: '22222222-2222-4222-8222-222222222222', secret: 'test-secret'.repeat(4) };
    expect(loadGitWebhooks({ BOSS_GIT_WEBHOOKS: JSON.stringify([entry]) }).get(entry.sourceId)).toEqual(entry);
    for (const value of ['bad-json', JSON.stringify([{ ...entry, sourceId: 'bad' }]), JSON.stringify([entry, entry]), JSON.stringify([{ ...entry, secret: 'short' }])]) {
      expect(() => loadGitWebhooks({ BOSS_GIT_WEBHOOKS: value })).toThrow('Invalid configuration: BOSS_GIT_WEBHOOKS');
      expect(() => loadGitWebhooks({ BOSS_GIT_WEBHOOKS: value })).not.toThrow(/test-secret/);
    }
  });
  it('normalizes commit metadata and ignores code, message bodies and untrusted URLs', () => {
    const records = parseGitPayload(source, 'push', payload);
    expect(records).toEqual([{ kind: 'commit', ref: 'a'.repeat(40), title: 'Ship report', occurredAt: now.toISOString(), authorEmail: 'staff@example.com', authorAccount: null, url: 'https://github.com/acme/app/commit/' + 'a'.repeat(40) }]);
    expect(JSON.stringify(records)).not.toMatch(/secret-code|private body/);
    expect(parseGitPayload(source, 'push', { ...payload, deleted: true })).toEqual([]);
    expect(parseGitPayload(source, 'ping', { repository: payload.repository })).toEqual([]);
    expect(() => parseGitPayload(source, 'push', { ...payload, repository: { full_name: 'other/app' } })).toThrow('NOT_FOUND');
    expect(() => parseGitPayload(source, 'push', { ...payload, commits: [{ id: 'bad' }] })).toThrow('VALIDATION');
    expect(() => parseGitPayload(source, 'push', {})).toThrow('VALIDATION');
  });
  it('redacts BOSS keys from commit and PR titles',()=>{
    const token='boss_'+('ab_-'.repeat(10))+'abc';
    expect(parseGitPayload(source,'push',{...payload,commits:[{...payload.commits[0],message:'Ship '+token}]})[0]!.title).not.toContain(token);
    const pr={number:1,title:'PR '+token,user:{id:42},created_at:now.toISOString()};
    expect(parseGitPayload(source,'pull_request',{repository:payload.repository,action:'opened',pull_request:pr})[0]!.title).not.toContain(token);
  });
  it('handles GitHub and Gitee PR opened/merged events and keeps missing identities pending', () => {
    const pr = { number: 7, title: 'Report', user: { id: 42, email: null }, created_at: now.toISOString(), merged_at: now.toISOString(), merged: true };
    expect(parseGitPayload(source, 'pull_request', { repository: payload.repository, action: 'opened', pull_request: pr })[0]).toMatchObject({ kind: 'pr', ref: '7:opened', authorEmail: null, authorAccount: 'github:42', url: 'https://github.com/acme/app/pull/7' });
    expect(parseGitPayload(source, 'pull_request', { repository: payload.repository, action: 'closed', pull_request: pr })[0]).toMatchObject({ ref: '7:merged' });
    expect(parseGitPayload(source, 'pull_request', { repository: payload.repository, action: 'synchronize', pull_request: pr })).toEqual([]);
    expect(parseGitPayload({ provider: 'gitee', repository: 'acme/app' }, 'Merge Request Hook', { repository: { html_url: 'https://gitee.com/acme/app', full_name: '示例/应用' }, action: 'merge', pull_request: pr })[0]).toMatchObject({ ref: '7:merged', authorAccount: 'gitee:42', url: 'https://gitee.com/acme/app/pulls/7' });
    expect(parseGitPayload({ provider: 'gitee', repository: 'acme/app' }, 'Push Hook', { ...payload, repository: { html_url: 'https://gitee.com/acme/app' } })).toHaveLength(1);
  });
});
