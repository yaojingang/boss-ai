import { expect, it } from 'vitest';
import { systemUsageBatchSchema, systemUsageItemSchema } from '../src/system-usage.js';
import { createApiKeySchema } from '../src/sources.js';

const call = { member: 'staff@example.com', externalId: 'request-1', project: 'Acme', model: 'model-a', occurredAt: '2026-11-13T04:30:00Z', input: 100, output: 20 };
it('accepts explicit call identity and optional zero cache counts with usage-only keys', () => {
  expect(systemUsageItemSchema.parse(call)).toMatchObject({ cacheRead: 0, cacheWrite: 0 });
  expect(createApiKeySchema.safeParse({ scopes: ['usage:write'], allowedMemberIds: ['00000000-0000-4000-8000-000000000001'] }).success).toBe(true);
});
it('rejects untrusted identity fields, unsafe counts and missing call metadata', () => {
  for (const value of [{ ...call, orgId: 'forged' }, { ...call, source: 'forged' }, { ...call, input: 1.5 }, { ...call, output: -1 }, { ...call, input: Number.MAX_SAFE_INTEGER }, { ...call, occurredAt: 'invalid' }, { ...call, externalId: '' }, { ...call, externalId: 'x\n' }, { ...call, model: '' }, { ...call, member: 'invalid' }, { ...call, occurredAt: '0000-01-01T00:00:00Z' }, { ...call, occurredAt: '2026-11-12T18:29:59.9999999Z' }, { ...call, project: 'bad\x00text' }, { ...call, model: 'bad\x00model' }]) expect(systemUsageItemSchema.safeParse(value).success).toBe(false);
  expect(systemUsageBatchSchema.safeParse({ usage: [] }).success).toBe(false);
  expect(systemUsageBatchSchema.safeParse({ usage: Array(501).fill(call) }).success).toBe(false);
  expect(systemUsageBatchSchema.parse({ usage: [call, { invalid: true }] }).usage).toHaveLength(2);
});
