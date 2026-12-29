import { Body, Controller, Get, Post, Req } from '@nestjs/common';
import type { ReassessmentService } from '../../../../packages/work/src/reassessments.js';
import { enforce, type RateLimiter } from './rate-limit.js';
import type { HttpRequest, RequestAuth } from './request-auth.js';

export function createReassessmentsController({ reassessments, request, limiter }: { reassessments: ReassessmentService; request: RequestAuth; limiter?: RateLimiter | undefined }) {
  @Controller('api/value-models/reassessments')
  class ReassessmentsController {
    @Get()
    async view(@Req() req: HttpRequest) {
      return reassessments.view((await request.require(req, { scope: 'admin:data:read' })).actor);
    }
    @Post()
    async create(@Req() req: HttpRequest, @Body() body: unknown) {
      const { actor } = await request.require(req, { csrf: true, scope: 'admin:site:write' });
      await enforce(limiter, 'reassessment:' + actor.memberId, 5, 60_000);
      return reassessments.create(actor, body);
    }
  }
  return ReassessmentsController;
}
