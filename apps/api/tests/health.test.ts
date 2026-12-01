import type { INestApplication } from '@nestjs/common';
import { afterEach, describe, expect, it } from 'vitest';
import { createApplication, type ReadinessProbes } from '../src/application.js';

let app: INestApplication | undefined;

async function start(probes: ReadinessProbes): Promise<string> {
  app = await createApplication({ probes });
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address() as { port: number };
  return `http://127.0.0.1:${address.port}`;
}

afterEach(async () => {
  await app?.close();
  app = undefined;
});

const healthy: ReadinessProbes = { database: async () => 'ok', redis: async () => 'ok', worker: async () => 'ok' };

describe('health endpoints', () => {
  it('reports liveness without touching dependencies', async () => {
    const base = await start({ ...healthy, database: async () => { throw new Error('should not be called'); } });
    const response = await fetch(`${base}/healthz`);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-powered-by')).toBeNull();
    expect(await response.json()).toEqual({ status: 'ok' });
  });

  it('reports ready when database and redis are ok', async () => {
    const base = await start({ ...healthy, worker: async () => 'stale' });
    const response = await fetch(`${base}/readyz`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ready', database: 'ok', redis: 'ok', worker: 'stale' });
  });

  it('returns 503 with the failing dependency when not ready', async () => {
    const base = await start({ ...healthy, database: async () => 'schema_outdated' });
    const response = await fetch(`${base}/readyz`);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: 'not_ready', database: 'schema_outdated', redis: 'ok', worker: 'ok' });
  });

  it('answers unknown routes with 404', async () => {
    const base = await start(healthy);
    expect((await fetch(`${base}/api/unknown`)).status).toBe(404);
  });
});
