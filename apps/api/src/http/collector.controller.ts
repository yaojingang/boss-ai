import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Req } from '@nestjs/common';
import { z } from 'zod';
import { anyUsageToolSchema, sessionsBatchSchema, collectorDiagnosticsSchema, collectorPrivacySchema } from '../../../../packages/contracts/src/collector.js';
import { fail } from '../../../../packages/iam/src/errors.js';
import type { DeviceContext, DeviceService } from '../../../../packages/ingest/src/devices.js';
import type { IngestService } from '../../../../packages/ingest/src/ingest.js';
import type { UsageService } from '../../../../packages/ingest/src/usage.js';
import type { SessionSummarizerService } from '../../../../packages/work/src/session-summarizer.js';
import { enforce, type RateLimiter } from './rate-limit.js';
import type { HttpRequest, RequestAuth } from './request-auth.js';

export interface CollectorControllerPorts {
  readonly devices: DeviceService;
  readonly ingest: IngestService;
  readonly usage: UsageService;
  readonly sessionSummarizer?: SessionSummarizerService | undefined;
  readonly request: RequestAuth;
  readonly limiter?: RateLimiter;
}

const usageQuerySchema = z.object({
  memberId: z.string().max(64).optional(),
  days: z.enum(['7', '30']).default('7').transform(value => Number(value) as 7 | 30),
  tool: anyUsageToolSchema.optional(),
});

const sessionsQuerySchema = usageQuerySchema.extend({
  q: z.string().trim().max(60).optional(),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});

function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const result = schema.safeParse(value);
  if (!result.success) throw fail('VALIDATION', result.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message })));
  return result.data;
}

const MINUTE = 60_000;

/** 采集器接口（设备令牌）与“AI 工作台采集”“Token 用量”页接口（会话 Cookie）。 */
export function createCollectorControllers({ devices, ingest, usage, sessionSummarizer, request, limiter }: CollectorControllerPorts) {
  async function requireDevice(req: HttpRequest): Promise<DeviceContext> {
    const header = req.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : null;
    const device = token ? await devices.authenticate(token) : null;
    if (!device) throw fail('UNAUTHENTICATED');
    await enforce(limiter, `device:${device.deviceId}`, 30, MINUTE);
    return device;
  }

  @Controller('v1')
  class IngestController {
    @Post('devices/pair')
    async pair(@Req() req: HttpRequest, @Body() body: unknown) {
      await enforce(limiter, `pair:${req.ip ?? req.socket?.remoteAddress ?? 'unknown'}`, 10, MINUTE);
      return devices.pair(body);
    }

    @Post('sessions')
    @HttpCode(200)
    async sessions(@Req() req: HttpRequest, @Body() body: unknown) {
      const device = await requireDevice(req);
      const batch = parse(sessionsBatchSchema, body);
      return { results: await ingest.recordSessions(device, batch.sessions) };
    }

    @Post('devices/status')
    @HttpCode(200)
    async status(@Req() req: HttpRequest, @Body() body: unknown) {
      return devices.reportStatus(await requireDevice(req), parse(collectorDiagnosticsSchema, body));
    }

    @Post('collector/summarize-sessions')
    @HttpCode(200)
    async summarizeSessions(@Req() req: HttpRequest, @Body() body: unknown) {
      const device = await requireDevice(req);
      if (!sessionSummarizer) return { enabled: false, reason: 'disabled', summaries: [] };
      return sessionSummarizer.summarizeForOrg(device.orgId, body);
    }


  }

  @Controller('api')
  class UsageController {
    @Patch('collector/privacy')
    @HttpCode(204)
    async privacy(@Req() req: HttpRequest, @Body() body: unknown) {
      const { actor } = await request.require(req, { csrf: true, scope: 'admin:site:write' });
      await devices.setPrivacy(actor, parse(collectorPrivacySchema, body).uploadPrompts);
    }
    @Get('collector')
    async collector(@Req() req: HttpRequest) {
      const { actor } = await request.require(req, { scope: 'admin:data:read' });
      return devices.collector(actor, parse(z.object({ memberId: z.string().max(64).optional() }), req.query).memberId);
    }

    @Post('devices/pairing-codes')
    async pairingCode(@Req() req: HttpRequest) {
      const { actor } = await request.require(req, { csrf: true, scope: 'admin:site:write' });
      return devices.createPairingCode(actor);
    }

    @Patch('devices/:id/policy')
    async updatePolicy(@Req() req: HttpRequest, @Param('id') id: string, @Body() body: unknown) {
      const { actor } = await request.require(req, { csrf: true, scope: 'admin:site:write' });
      return devices.updatePolicy(actor, id, body);
    }

    @Delete('devices/:id')
    @HttpCode(204)
    async revoke(@Req() req: HttpRequest, @Param('id') id: string) {
      const { actor } = await request.require(req, { csrf: true, scope: 'admin:data:delete' });
      await devices.revoke(actor, id);
    }

    @Get('usage')
    async overview(@Req() req: HttpRequest) {
      const { actor } = await request.require(req, { scope: 'admin:data:read' });
      return usage.overview(actor, parse(usageQuerySchema, req.query));
    }

    @Get('usage/sessions')
    async sessions(@Req() req: HttpRequest) {
      const { actor } = await request.require(req, { scope: 'admin:data:read' });
      return usage.sessions(actor, parse(sessionsQuerySchema, req.query));
    }
  }

  return [IngestController, UsageController];
}
