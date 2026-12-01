import { describe, expect, it } from 'vitest';
import { activityEventSchema, createApiKeySchema, createSourceSchema, idempotencyKeySchema, sourcePageSchema } from '../src/sources.js';

describe('system integration contracts', () => {
  it('validates strict source and bounded pagination contracts', () => {
    expect(createSourceSchema.parse({ name: ' Acme ', kind: 'system' })).toEqual({ name: 'Acme', kind: 'system' });
    expect(createSourceSchema.safeParse({ name: 'Acme', kind: 'git' }).success).toBe(false);
    expect(createSourceSchema.parse({ name:'Acme Git',kind:'git',provider:'github',repository:' Acme/App ',project:'Acme' })).toMatchObject({ repository:'acme/app' });
    expect(createSourceSchema.safeParse({ name:'Acme Git',kind:'git',provider:'github',repository:'../app',project:'Acme' }).success).toBe(false);
    expect(sourcePageSchema.parse({})).toEqual({ limit: 50 });
    expect(sourcePageSchema.safeParse({ limit: 201 }).success).toBe(false);
  });
  it('permits HTTP evidence links and rejects credentials and unsafe protocols', () => {
    const event = { member: 'staff@example.com', occurred_at: '2026-11-13T00:00:00Z', action: 'report.created', title: 'Report', project: 'Acme' };
    expect(activityEventSchema.parse(event)).toEqual(event);
    expect(activityEventSchema.safeParse({ ...event, artifact_url: 'https://example.com/1' }).success).toBe(true);
    for (const artifact_url of ['not-a-url', 'javascript:alert(1)', 'https://user:secret@example.com']) expect(activityEventSchema.safeParse({ ...event, artifact_url }).success).toBe(false);
    expect(idempotencyKeySchema.safeParse('report-1').success).toBe(true);
    expect(idempotencyKeySchema.safeParse(' ').success).toBe(false);
  });
  it('requires an explicit member whitelist and permits action-specific scopes', () => {
    const input = { scopes: ['events:report.created'], allowedMemberIds: ['11111111-1111-4111-8111-111111111111'] };
    expect(createApiKeySchema.parse(input)).toEqual(input);
    expect(createApiKeySchema.safeParse({ ...input, allowedMemberIds: [] }).success).toBe(false);
    expect(createApiKeySchema.safeParse({ ...input, scopes: ['*'] }).success).toBe(false);
  });
});
