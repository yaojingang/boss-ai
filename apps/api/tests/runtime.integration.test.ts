import { GenericContainer, type StartedTestContainer } from 'testcontainers';
import { Redis } from 'ioredis';
import { Queue } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestDatabase, type TestDatabase } from '../../../packages/database/tests/postgres.js';
import { enforce, MemoryRateLimiter, RedisRateLimiter } from '../src/http/rate-limit.js';
import { createReadinessProbes, WORKER_HEARTBEAT_KEY, WORKER_STALE_AFTER_MS } from '../src/readiness.js';
import { startSystemWorker } from '../src/system-worker.js';

let database: TestDatabase;
let redisContainer: StartedTestContainer;
let redis: Redis;

beforeAll(async () => {
  [database, redisContainer] = await Promise.all([
    startTestDatabase(),
    new GenericContainer('redis:8-alpine').withExposedPorts(6379).start(),
  ]);
  redis = new Redis(redisContainer.getMappedPort(6379), redisContainer.getHost(), { maxRetriesPerRequest: null });
});

afterAll(async () => {
  await redis?.quit();
  await Promise.all([database?.close(), redisContainer?.stop()]);
});

describe('runtime readiness', () => {
  it('reports database and redis ok through the runtime role', async () => {
    const probes = createReadinessProbes(database.runtime, redis);
    expect(await probes.database()).toBe('ok');
    expect(await probes.redis()).toBe('ok');
  });

  it('reports the database unavailable when the pool cannot connect', async () => {
    const broken = { connect: async () => { throw new Error('refused'); } };
    expect(await createReadinessProbes(broken, redis).database()).toBe('unavailable');
  });

  it('marks the worker ok after a heartbeat and stale once it ages out', async () => {
    await redis.del(WORKER_HEARTBEAT_KEY);
    expect(await createReadinessProbes(database.runtime, redis).worker()).toBe('unknown');
    const worker = await startSystemWorker(redis, 200);
    try {
      await expect.poll(() => redis.get(WORKER_HEARTBEAT_KEY), { timeout: 10_000 }).not.toBeNull();
    } finally {
      await worker.close();
    }
    expect(await createReadinessProbes(database.runtime, redis).worker()).toBe('ok');
    const later = () => Date.now() + WORKER_STALE_AFTER_MS + 1_000;
    expect(await createReadinessProbes(database.runtime, redis, later).worker()).toBe('stale');
  });
});

describe('scheduled digest refresh', () => {
  it('runs source pulls and removes their scheduler when disabled',async()=>{
    let runs=0;const queue=new Queue('boss-system',{connection:redis});const worker=await startSystemWorker(redis,{sources:{everyMs:100,pull:async()=>{runs++;}}});
    try{await expect.poll(()=>runs,{timeout:3000}).toBeGreaterThan(0);expect(await queue.getJobScheduler('sources.pull')).toBeDefined();}finally{await worker.close();}
    const disabled=await startSystemWorker(redis);
    try{expect(await queue.getJobScheduler('sources.pull')).toBeUndefined();}finally{await disabled.close();await queue.close();}
  });
  it('keeps heartbeats responsive while a reassessment batch waits for its model', async () => {
    let entered = false; let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const worker = await startSystemWorker(redis, { heartbeatEveryMs: 100, reassessments: { everyMs: 100, process: async () => { entered = true; await blocked; } } });
    try {
      await expect.poll(() => entered, { timeout: 3000 }).toBe(true);
      const before = await redis.get(WORKER_HEARTBEAT_KEY);
      await expect.poll(() => redis.get(WORKER_HEARTBEAT_KEY), { timeout: 3000 }).not.toBe(before);
    } finally { release(); await worker.close(); }
  });
  it('runs the refresh job on its schedule', async () => {
    let runs = 0;
    const worker = await startSystemWorker(redis, { heartbeatEveryMs: 60_000, digests: { refresh: async () => { runs += 1; }, everyMs: 200 } });
    try {
      await expect.poll(() => runs, { timeout: 10_000 }).toBeGreaterThan(0);
    } finally {
      await worker.close();
    }
  });
});

describe('rate limiting', () => {
  it('counts per key in Redis and reports when to retry', async () => {
    const limiter = new RedisRateLimiter(redis, `test:${Date.now()}:`);
    for (let i = 0; i < 3; i++) expect((await limiter.hit('device:a', 3, 60_000)).allowed).toBe(true);
    const blocked = await limiter.hit('device:a', 3, 60_000);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterMs).toBeGreaterThan(55_000);
    expect((await limiter.hit('device:b', 3, 60_000)).allowed).toBe(true);
  });

  it('turns a blocked hit into RATE_LIMITED with whole seconds and allows when no limiter is set', async () => {
    let now = 0;
    const limiter = new MemoryRateLimiter(() => now);
    await enforce(limiter, 'k', 1, 1_500);
    await expect(enforce(limiter, 'k', 1, 1_500)).rejects.toMatchObject({ code: 'RATE_LIMITED', details: { retryAfterSeconds: 2 } });
    now = 1_501;
    await expect(enforce(limiter, 'k', 1, 1_500)).resolves.toBeUndefined();
    await expect(enforce(undefined, 'k', 1, 1_500)).resolves.toBeUndefined();
  });
});
