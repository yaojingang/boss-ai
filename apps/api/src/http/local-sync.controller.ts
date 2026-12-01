import { Controller, HttpCode, Post, Req } from '@nestjs/common';
import { fail } from '../../../../packages/iam/src/errors.js';
import type { LocalSyncService } from '../../../../packages/ingest/src/local-sync.js';
import { enforce, type RateLimiter } from './rate-limit.js';
import type { HttpRequest, RequestAuth } from './request-auth.js';

/** 仅接受已登录成员在本机页面发起的 CSRF 保护请求。 */
export function createLocalSyncController({ localSync, request, limiter }: { localSync: LocalSyncService; request: RequestAuth; limiter?: RateLimiter | undefined }) {
  @Controller('api/collector')
  class LocalSyncController {
    @Post('sync')
    @HttpCode(200)
    async sync(@Req() req: HttpRequest) {
      const { actor } = await request.require(req, { csrf: true });
      let origin: URL;
      try { origin = new URL(req.headers.origin ?? ''); } catch { throw fail('FORBIDDEN'); }
      if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket?.remoteAddress ?? '')
        || origin.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname)
        || origin.origin !== req.headers.origin || origin.host !== req.headers.host) throw fail('FORBIDDEN');
      await enforce(limiter, `local-sync:${actor.orgId}:${actor.memberId}`, 5, 60_000);
      return localSync.sync(actor);
    }
  }
  return LocalSyncController;
}
