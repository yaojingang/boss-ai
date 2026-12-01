import { Body, Controller, HttpCode, Post, Req } from '@nestjs/common';
import { usageBatchSchema } from '../../../../packages/contracts/src/collector.js';
import { systemUsageBatchSchema } from '../../../../packages/contracts/src/system-usage.js';
import type { DeviceService } from '../../../../packages/ingest/src/devices.js';
import type { IngestService } from '../../../../packages/ingest/src/ingest.js';
import type { SourceService } from '../../../../packages/ingest/src/sources.js';
import type { SystemUsageService } from '../../../../packages/ingest/src/system-usage.js';
import { fail } from '../../../../packages/iam/src/errors.js';
import { enforce, MemoryRateLimiter, type RateLimiter } from './rate-limit.js';
import type { HttpRequest } from './request-auth.js';

export function createUsageIngestController({ devices, ingest, sources, systemUsage, limiter = new MemoryRateLimiter() }: {
  devices?: DeviceService | undefined; ingest?: IngestService | undefined;
  sources?: SourceService | undefined; systemUsage?: SystemUsageService | undefined; limiter?: RateLimiter | undefined;
}) {
  @Controller('v1/usage')
  class UsageIngestController {
    @Post()
    @HttpCode(200)
    async record(@Req() req: HttpRequest, @Body() body: unknown) {
      const token = req.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]+)$/)?.[1];
      if (token && /^boss_[A-Za-z0-9_-]{43}$/.test(token) && sources && systemUsage) {
        const identity = await sources.authenticate(token);
        await enforce(limiter, `api-key:${identity.id}`, 120, 60_000);
        const parsed = systemUsageBatchSchema.safeParse(body);
        if (!parsed.success) throw fail('VALIDATION');
        return { results: await systemUsage.record(identity, parsed.data.usage) };
      }
      const device = token && devices ? await devices.authenticate(token) : null;
      if (!device || !ingest) throw fail('UNAUTHENTICATED');
      await enforce(limiter, `device:${device.deviceId}`, 30, 60_000);
      const parsed = usageBatchSchema.safeParse(body);
      if (!parsed.success) throw fail('VALIDATION');
      return { results: await ingest.recordUsage(device, parsed.data.usage) };
    }
  }
  return UsageIngestController;
}
