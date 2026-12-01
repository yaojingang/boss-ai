import type { Redis } from 'ioredis';
import { schemaIsCurrent } from '../../../packages/database/src/migrations.js';
import type { ConnectionPool } from '../../../packages/database/src/transactions.js';
import type { ReadinessProbes } from './application.js';

export const WORKER_HEARTBEAT_KEY = 'boss:worker:heartbeat';
export const WORKER_STALE_AFTER_MS = 3 * 60_000;

export function createReadinessProbes(pool: ConnectionPool, redis: Redis, now: () => number = Date.now): ReadinessProbes {
  return {
    async database() {
      try {
        return (await schemaIsCurrent(pool)) ? 'ok' : 'schema_outdated';
      } catch {
        return 'unavailable';
      }
    },
    async redis() {
      try {
        return (await redis.ping()) === 'PONG' ? 'ok' : 'unavailable';
      } catch {
        return 'unavailable';
      }
    },
    async worker() {
      try {
        const beat = Number(await redis.get(WORKER_HEARTBEAT_KEY));
        if (!beat) return 'unknown';
        return now() - beat <= WORKER_STALE_AFTER_MS ? 'ok' : 'stale';
      } catch {
        return 'unknown';
      }
    },
  };
}
