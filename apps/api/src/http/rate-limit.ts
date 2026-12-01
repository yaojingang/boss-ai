import type { Redis } from 'ioredis';
import { fail } from '../../../../packages/iam/src/errors.js';

export interface RateLimiter {
  hit(key: string, limit: number, windowMs: number): Promise<{ allowed: boolean; retryAfterMs: number }>;
}

/** 固定窗口限流：Redis INCR + PEXPIRE，多进程共享计数。 */
export class RedisRateLimiter implements RateLimiter {
  constructor(private readonly redis: Redis, private readonly prefix = 'boss:rl:') {}

  async hit(key: string, limit: number, windowMs: number) {
    const name = `${this.prefix}${key}`;
    const count = await this.redis.incr(name);
    if (count === 1) await this.redis.pexpire(name, windowMs);
    if (count <= limit) return { allowed: true, retryAfterMs: 0 };
    const ttl = await this.redis.pttl(name);
    return { allowed: false, retryAfterMs: ttl > 0 ? ttl : windowMs };
  }
}

/** 单进程测试与开发用。 */
export class MemoryRateLimiter implements RateLimiter {
  private readonly windows = new Map<string, { count: number; resetAt: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  async hit(key: string, limit: number, windowMs: number) {
    const now = this.now();
    const current = this.windows.get(key);
    const window = current && current.resetAt > now ? current : { count: 0, resetAt: now + windowMs };
    window.count += 1;
    this.windows.set(key, window);
    return window.count <= limit ? { allowed: true, retryAfterMs: 0 } : { allowed: false, retryAfterMs: window.resetAt - now };
  }
}

export async function enforce(limiter: RateLimiter | undefined, key: string, limit: number, windowMs: number): Promise<void> {
  if (!limiter) return;
  const result = await limiter.hit(key, limit, windowMs);
  if (!result.allowed) throw fail('RATE_LIMITED', { retryAfterSeconds: Math.max(1, Math.ceil(result.retryAfterMs / 1000)) });
}
