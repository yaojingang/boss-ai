import { Body, Controller, Delete, Get, HttpCode, Param, Post, Req } from '@nestjs/common';
import { z } from 'zod';
import { activityEventSchema, createApiKeySchema, createSourceSchema, idempotencyKeySchema, sourcePageSchema } from '../../../../packages/contracts/src/sources.js';
import { fail } from '../../../../packages/iam/src/errors.js';
import type { SourceService } from '../../../../packages/ingest/src/sources.js';
import { enforce, MemoryRateLimiter, type RateLimiter } from './rate-limit.js';
import type { HttpRequest, RequestAuth } from './request-auth.js';

function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw fail('VALIDATION', parsed.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message })));
  return parsed.data;
}

export function createSourceControllers({ sources, request, limiter = new MemoryRateLimiter() }: { sources: SourceService; request: RequestAuth; limiter?: RateLimiter | undefined }) {
  @Controller('api')
  class SourcesController {
    @Get('sources')
    async list(@Req() req: HttpRequest) {
      const { actor } = await request.require(req, { scope: 'admin:data:read' });
      return sources.list(actor, parse(sourcePageSchema, req.query));
    }

    @Post('sources')
    async create(@Req() req: HttpRequest, @Body() body: unknown) {
      const { actor } = await request.require(req, { csrf: true, scope: 'admin:site:write' });
      return sources.create(actor, parse(createSourceSchema, body));
    }

    @Get('sources/:id/keys')
    async keys(@Req() req: HttpRequest, @Param('id') id: string) {
      const { actor } = await request.require(req, { scope: 'admin:data:read' });
      return sources.keys(actor, id, parse(sourcePageSchema, req.query));
    }

    @Post('sources/:id/keys')
    async issue(@Req() req: HttpRequest, @Param('id') id: string, @Body() body: unknown) {
      const { actor } = await request.require(req, { csrf: true, scope: 'admin:site:write' });
      return sources.issueKey(actor, id, parse(createApiKeySchema, body));
    }

    @Delete('keys/:id')
    @HttpCode(204)
    async revoke(@Req() req: HttpRequest, @Param('id') id: string) {
      const { actor } = await request.require(req, { csrf: true, scope: 'admin:data:delete' });
      await sources.revokeKey(actor, id);
    }
  }

  @Controller('v1/events')
  class EventsController {
    @Post()
    @HttpCode(200)
    async event(@Req() req: HttpRequest, @Body() body: unknown) {
      const bearer = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
      const identity = await sources.authenticate(bearer);
      await enforce(limiter, `api-key:${identity.id}`, 120, 60_000);
      return sources.record(identity, parse(activityEventSchema, body), parse(idempotencyKeySchema, req.headers['idempotency-key']));
    }
  }
  return [SourcesController, EventsController];
}
