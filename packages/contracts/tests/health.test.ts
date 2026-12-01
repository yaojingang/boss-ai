import { describe, expect, it } from 'vitest';
import { readinessOf, readinessSchema } from '../src/health.js';

describe('readiness', () => {
  it('is ready only when database and redis are both ok', () => {
    expect(readinessOf({ database: 'ok', redis: 'ok', worker: 'stale' }).status).toBe('ready');
    expect(readinessOf({ database: 'schema_outdated', redis: 'ok', worker: 'ok' }).status).toBe('not_ready');
    expect(readinessOf({ database: 'ok', redis: 'unavailable', worker: 'ok' }).status).toBe('not_ready');
  });

  it('rejects unknown states', () => {
    expect(readinessSchema.safeParse({ status: 'ready', database: 'maybe', redis: 'ok', worker: 'ok' }).success).toBe(false);
  });
});
