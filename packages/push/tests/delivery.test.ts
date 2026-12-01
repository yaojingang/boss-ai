import type { PoolClient } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { deliverDue } from '../src/service.js';

const org = '16529a45-1d0c-49c9-87fd-e252b39747c5';
const now = new Date('2026-11-10T15:30:00Z');
function database({ max = 1, pending = false, unlockFails = false } = {}) {
  let active = 0;
  const releases: (boolean | undefined)[] = [];
  const statements: string[] = [];
  const query = vi.fn(async (sql: string) => {
    statements.push(sql);
    if (sql.includes('pg_try_advisory')) return { rows: [{ acquired: true }], command: 'SELECT' };
    if (sql.includes('pg_advisory_unlock')) {
      if (unlockFails) throw new Error('unlock unavailable');
      return { rows: [{ released: true }], command: 'SELECT' };
    }
    if (sql.includes('WITH candidate') && pending) {
      pending = false;
      return { rows: [{ id: 'e72583cb-d809-4ced-a442-b9e6e3714acc', payload: { text: 'STALE PRIVATE CONTENT' }, recipient: 'ou_staff', attempts: 1 }], command: 'UPDATE' };
    }
    return { rows: [], rowCount: 0, command: sql === 'COMMIT' ? 'COMMIT' : 'SELECT' };
  });
  const pool = { connect: vi.fn(async () => {
    if (active >= max) throw new Error('POOL_EXHAUSTED');
    active += 1;
    return { query, release: (destroy?: boolean) => { active -= 1; releases.push(destroy); } } as unknown as PoolClient;
  }) };
  return { pool, releases, statements };
}

describe('delivery connection and content lifetime', () => {
  it('does not require a second connection while holding a delivery lock', async () => {
    const db = database();
    await expect(deliverDue(db.pool, org, { send: vi.fn() }, now)).resolves.toBe(0);
    expect(db.pool.connect).toHaveBeenCalledTimes(1);
    expect(db.releases).toEqual([false]);
    expect(db.statements.some(sql => sql.includes('set_config'))).toBe(true);
    expect(db.statements.some(sql => sql.includes('pg_advisory_unlock'))).toBe(true);
  });

  it('rebuilds private cards after claiming them so queued snapshots cannot leak newly private tasks', async () => {
    const db = database({ max: 2, pending: true });
    const send = vi.fn(async (card: unknown) => { expect(card).toBeDefined(); return { status: 'sent' as const }; });
    const refresh = vi.fn(async () => ({ card: { text: 'Current public content' }, title: 'Current title' }));
    const privateChannel = { appId: 'cli_acme', refresh };
    expect(await deliverDue(db.pool, org, { send }, now, undefined, privateChannel)).toBe(1);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]).toEqual({ text: 'Current public content' });
    expect(JSON.stringify(send.mock.calls)).not.toContain('STALE PRIVATE');
  });

  it('discards a connection if its session lock cannot be released', async () => {
    const db = database({ max: 2, unlockFails: true });
    await deliverDue(db.pool, org, { send: vi.fn() }, now);
    expect(db.releases.at(-1)).toBe(true);
  });
});
