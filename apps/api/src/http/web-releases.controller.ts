import { Body, Controller, Get, HttpCode, Param, Post, Put, Query, Req } from '@nestjs/common';
import { z } from 'zod';
import { rollbackWebReleaseSchema, webReleaseDiffQuerySchema } from '../../../../packages/contracts/src/web-releases.js';
import { fail } from '../../../../packages/iam/src/errors.js';
import type { WebReleaseService } from '../../../../packages/iam/src/web-releases.js';
import { enforce, MemoryRateLimiter, type RateLimiter } from './rate-limit.js';
import type { HttpRequest, RequestAuth } from './request-auth.js';

const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(30),
}).strict();

const chunkQuerySchema = z.object({
  chunk: z.coerce.number().int().min(0).max(64).optional(),
  chunks: z.coerce.number().int().min(1).max(64).optional(),
}).strict();

export interface WebReleasesControllerPorts {
  readonly webReleases: WebReleaseService;
  readonly request: RequestAuth;
  readonly limiter?: RateLimiter | undefined;
}

export function createWebReleasesController({ webReleases, request, limiter = new MemoryRateLimiter() }: WebReleasesControllerPorts) {
  @Controller('api/admin/web-releases')
  class WebReleasesController {
    @Get('status')
    async status(@Req() req: HttpRequest) {
      const { actor } = await request.require(req, { scope: 'admin:data:read' });
      await enforce(limiter, `web-rel-read:${actor.memberId}`, 120, 60_000);
      return webReleases.status(actor);
    }

    @Get('diff')
    async diff(@Req() req: HttpRequest, @Query() query: unknown) {
      const { actor } = await request.require(req, { scope: 'admin:data:read' });
      await enforce(limiter, `web-rel-read:${actor.memberId}`, 120, 60_000);
      const parsed = webReleaseDiffQuerySchema.safeParse(query);
      if (!parsed.success) throw fail('VALIDATION');
      return webReleases.diff(actor, parsed.data.from, parsed.data.to);
    }

    @Get()
    async list(@Req() req: HttpRequest, @Query() query: unknown) {
      const { actor } = await request.require(req, { scope: 'admin:data:read' });
      await enforce(limiter, `web-rel-read:${actor.memberId}`, 120, 60_000);
      const parsed = listQuerySchema.safeParse(query ?? {});
      if (!parsed.success) throw fail('VALIDATION');
      return webReleases.list(actor, parsed.data.limit);
    }

    @Get(':ref')
    async inspect(@Req() req: HttpRequest, @Param('ref') ref: string) {
      const { actor } = await request.require(req, { scope: 'admin:data:read' });
      await enforce(limiter, `web-rel-read:${actor.memberId}`, 120, 60_000);
      return webReleases.inspect(actor, ref);
    }

    @Post('prepare')
    @HttpCode(200)
    async prepare(@Req() req: HttpRequest, @Body() body: unknown) {
      const { actor } = await request.require(req, { csrf: true, scope: 'admin:deploy' });
      await enforce(limiter, `web-rel-write:${actor.memberId}`, 60, 60_000);
      return webReleases.prepare(actor, body);
    }

    @Put('uploads/:uploadId/blobs/:sha256')
    async uploadBlob(
      @Req() req: HttpRequest,
      @Param('uploadId') uploadId: string,
      @Param('sha256') sha256: string,
      @Query() query: unknown,
      @Body() body: unknown,
    ) {
      const { actor } = await request.require(req, { csrf: true, scope: 'admin:deploy' });
      await enforce(limiter, `web-rel-blob:${actor.memberId}`, 600, 60_000);
      const parsedQuery = chunkQuerySchema.safeParse(query ?? {});
      if (!parsedQuery.success) throw fail('VALIDATION');
      const data = Buffer.isBuffer(body) ? body : (req.rawBody ?? Buffer.alloc(0));
      const chunk = parsedQuery.data.chunks !== undefined
        ? { index: parsedQuery.data.chunk ?? 0, count: parsedQuery.data.chunks }
        : undefined;
      return webReleases.uploadBlob(actor, uploadId, sha256, data, chunk);
    }

    @Post('commit')
    async commit(@Req() req: HttpRequest, @Body() body: unknown) {
      const { actor } = await request.require(req, { csrf: true, scope: 'admin:deploy' });
      await enforce(limiter, `web-rel-write:${actor.memberId}`, 60, 60_000);
      return webReleases.commit(actor, body);
    }

    @Post(':ref/preview-token')
    @HttpCode(200)
    async previewToken(@Req() req: HttpRequest, @Param('ref') ref: string) {
      const { actor } = await request.require(req, { csrf: true, scope: 'admin:deploy' });
      await enforce(limiter, `web-rel-write:${actor.memberId}`, 60, 60_000);
      return webReleases.createPreviewToken(actor, ref);
    }

    @Post(':ref/promote')
    @HttpCode(200)
    async promote(@Req() req: HttpRequest, @Param('ref') ref: string, @Body() body: unknown) {
      const { actor } = await request.require(req, { csrf: true, scope: 'admin:deploy' });
      await enforce(limiter, `web-rel-write:${actor.memberId}`, 60, 60_000);
      return webReleases.promote(actor, ref, body);
    }

    @Post('rollback')
    @HttpCode(200)
    async rollback(@Req() req: HttpRequest, @Body() body: unknown) {
      const { actor } = await request.require(req, { csrf: true, scope: 'admin:deploy' });
      await enforce(limiter, `web-rel-write:${actor.memberId}`, 60, 60_000);
      const parsed = rollbackWebReleaseSchema.safeParse(body ?? {});
      if (!parsed.success) throw fail('VALIDATION');
      return webReleases.rollback(actor, parsed.data.releaseId);
    }

    @Post('prune')
    @HttpCode(200)
    async prune(@Req() req: HttpRequest, @Body() body: unknown) {
      const { actor } = await request.require(req, { csrf: true, scope: 'admin:deploy' });
      await enforce(limiter, `web-rel-prune:${actor.memberId}`, 20, 60_000);
      return webReleases.prune(actor, body);
    }

    @Post()
    async publish(@Req() req: HttpRequest, @Body() body: unknown) {
      const { actor } = await request.require(req, { csrf: true, scope: 'admin:deploy' });
      await enforce(limiter, `web-rel-write:${actor.memberId}`, 60, 60_000);
      const archive = Buffer.isBuffer(body) ? body : req.rawBody;
      if (!archive || !archive.length) throw fail('ARCHIVE_INVALID', { reason: 'EMPTY_BODY' });
      const sha256 = typeof req.headers['x-boss-release-sha256'] === 'string' ? req.headers['x-boss-release-sha256'].trim().toLowerCase() : '';
      const rawNote = typeof req.headers['x-boss-release-note'] === 'string' ? req.headers['x-boss-release-note'] : '';
      let note = rawNote;
      try { note = decodeURIComponent(rawNote); } catch { /* 保留原始文本 */ }
      return webReleases.publish(actor, archive, sha256, note);
    }
  }
  return WebReleasesController;
}
