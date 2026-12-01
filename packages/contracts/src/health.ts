import { z } from 'zod';

export const livenessSchema = z.object({ status: z.literal('ok') });

/** status 只取决于 API 自身依赖；worker 状态单独报告，不影响 API 对外服务。 */
export const readinessSchema = z.object({
  status: z.enum(['ready', 'not_ready']),
  database: z.enum(['ok', 'unavailable', 'schema_outdated']),
  redis: z.enum(['ok', 'unavailable']),
  worker: z.enum(['ok', 'stale', 'unknown']),
});

export type Readiness = z.infer<typeof readinessSchema>;

export function readinessOf(parts: Omit<Readiness, 'status'>): Readiness {
  return { status: parts.database === 'ok' && parts.redis === 'ok' ? 'ready' : 'not_ready', ...parts };
}
