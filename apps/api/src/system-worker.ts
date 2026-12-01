import { Queue, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import { WORKER_HEARTBEAT_KEY } from './readiness.js';

export const SYSTEM_QUEUE = 'boss-system';
export const HEARTBEAT_EVERY_MS = 60_000;
export const DIGEST_EVERY_MS = 30 * 60_000;
export const PUSH_EVERY_MS = 60_000;
export const REASSESSMENT_QUEUE = 'boss-reassessment';

export interface SystemWorker {
  close(): Promise<void>;
}

export interface SystemWorkerOptions {
  readonly heartbeatEveryMs?: number;
  /** 定时刷新员工日报；不传则只写心跳。 */
  readonly digests?: { readonly refresh: () => Promise<unknown>; readonly everyMs?: number };
  /** 推送：到点写入发件箱并发送到期消息；不传则不推送。 */
  readonly push?: { readonly cycle: () => Promise<unknown>; readonly everyMs?: number };
  readonly reassessments?: { readonly process: () => Promise<unknown>; readonly everyMs?: number };
  readonly sources?: {readonly pull:()=>Promise<unknown>;readonly everyMs?:number};
}

/** 系统队列：worker 心跳、员工日报定时刷新与推送。同一队列单并发，避免两轮刷新重叠。 */
export async function startSystemWorker(connection: Redis, options: SystemWorkerOptions | number = {}): Promise<SystemWorker> {
  const settings = typeof options === 'number' ? { heartbeatEveryMs: options } : options;
  const heartbeatEveryMs = settings.heartbeatEveryMs ?? HEARTBEAT_EVERY_MS;
  const queue = new Queue(SYSTEM_QUEUE, { connection });
  await queue.upsertJobScheduler('system.heartbeat', { every: heartbeatEveryMs }, { name: 'heartbeat', opts: { removeOnComplete: 10, removeOnFail: 50 } });
  if (settings.digests) {
    await queue.upsertJobScheduler('digest.refresh', { every: settings.digests.everyMs ?? DIGEST_EVERY_MS }, { name: 'digest.refresh', opts: { removeOnComplete: 10, removeOnFail: 50 } });
  } else {
    await queue.removeJobScheduler('digest.refresh');
  }
  if (settings.push) {
    await queue.upsertJobScheduler('push.cycle', { every: settings.push.everyMs ?? PUSH_EVERY_MS }, { name: 'push.cycle', opts: { removeOnComplete: 10, removeOnFail: 50 } });
  } else {
    await queue.removeJobScheduler('push.cycle');
  }
  const worker = new Worker(SYSTEM_QUEUE, async job => {
    if (job.name === 'heartbeat') await connection.set(WORKER_HEARTBEAT_KEY, String(Date.now()), 'PX', heartbeatEveryMs * 10);
    if (job.name === 'digest.refresh' && settings.digests) return settings.digests.refresh();
    if (job.name === 'push.cycle' && settings.push) return settings.push.cycle();
    if(job.name==='sources.pull'&&settings.sources)return settings.sources.pull();
    return undefined;
  }, { connection, concurrency: 1 });
  if(settings.sources)await queue.upsertJobScheduler('sources.pull',{every:settings.sources.everyMs??60000},{name:'sources.pull',opts:{removeOnComplete:10,removeOnFail:50}});
  else await queue.removeJobScheduler('sources.pull');
  await worker.waitUntilReady();
  await connection.set(WORKER_HEARTBEAT_KEY, String(Date.now()), 'PX', heartbeatEveryMs * 10);
  let assessmentQueue: Queue | undefined;
  let assessmentWorker: Worker | undefined;
  try {
    if (settings.reassessments) {
      assessmentQueue = new Queue(REASSESSMENT_QUEUE, { connection });
      await assessmentQueue.upsertJobScheduler('assessment.process', { every: settings.reassessments.everyMs ?? 5000 }, { name: 'assessment.process', opts: { removeOnComplete: 10, removeOnFail: 50 } });
      assessmentWorker = new Worker(REASSESSMENT_QUEUE, () => settings.reassessments!.process(), { connection, concurrency: 1 });
      await assessmentWorker.waitUntilReady();
    }
  } catch (error) {
    await assessmentWorker?.close();
    await assessmentQueue?.close();
    await worker.close(); await queue.close();
    throw error;
  }
  return {
    async close() {
      await assessmentWorker?.close();
      await worker.close();
      await assessmentQueue?.close();
      await queue.close();
    },
  };
}
