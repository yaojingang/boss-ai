import { Body, Controller, Get, HttpCode, Param, Patch, Post, Put, Req } from '@nestjs/common';
import { z } from 'zod';
import { businessDateSchema, businessMonthSchema, TASK_TYPES } from '../../../../packages/contracts/src/tasks.js';
import { fail } from '../../../../packages/iam/src/errors.js';
import type { DigestService } from '../../../../packages/work/src/digests.js';
import { enforce, type RateLimiter } from './rate-limit.js';
import type { HttpRequest, RequestAuth } from './request-auth.js';

const date = businessDateSchema;
const viewSchema = z.object({ date: date.optional(), member: z.string().max(64).optional() });
const targetSchema = z.object({ date, memberId: z.string().max(64).optional(), onlyPending: z.boolean().optional() }).strict();
const regenerateRecentSchema = z.object({ days: z.number().int().min(1).max(14).default(7) }).strict();
const todoBodySchema = z.object({ date, todo: z.unknown() }).strict();
const ledgerSchema = z.object({
  days: z.enum(['7', '30']).optional().transform(value => (value ? Number(value) as 7 | 30 : undefined)),
  month: businessMonthSchema.optional(),
  grade: z.enum(['A', 'B', 'C', 'D']).optional(),
  status: z.enum(['done', 'doing']).optional(),
  type: z.enum(TASK_TYPES).optional(),
  project: z.string().trim().min(1).max(200).regex(/^[^\u0000-\u001f\u007f]+$/).optional(),
  memberKind: z.enum(['human', 'agent']).optional(),
  member: z.string().max(64).optional(),
  cursor: z.string().max(512).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
}).strict().refine(value => !(value.days !== undefined && value.month !== undefined), { message: 'DAYS_AND_MONTH_CONFLICT', path: ['month'] });

function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const result = schema.safeParse(value);
  if (!result.success) throw fail('VALIDATION', result.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message })));
  return result.data;
}

/** 员工日报与任务台账。生成会调用模型，按成员限流。 */
export function createDigestsController({ digests, request, limiter }: { digests: DigestService; request: RequestAuth; limiter?: RateLimiter | undefined }) {
  @Controller('api')
  class DigestsController {
    @Get('digests')
    async view(@Req() req: HttpRequest) {
      const { actor } = await request.require(req, { scope: 'admin:data:read' });
      const query = parse(viewSchema, req.query);
      return digests.view(actor, { memberId: query.member, date: query.date });
    }

    @Post('digests/generate')
    @HttpCode(200)
    async generate(@Req() req: HttpRequest, @Body() body: unknown) {
      const { actor } = await request.require(req, { csrf: true, scope: 'admin:members:write' });
      await enforce(limiter, `digest:${actor.memberId}`, 10, 60_000);
      return digests.generate(actor, parse(targetSchema, body));
    }

    @Post('digests/regenerate-recent')
    @HttpCode(200)
    async regenerateRecent(@Req() req: HttpRequest, @Body() body: unknown) {
      const { actor } = await request.require(req, { csrf: true, scope: 'admin:members:write' });
      await enforce(limiter, `digest-batch:${actor.memberId}`, 3, 60_000);
      const parsed = parse(regenerateRecentSchema, body ?? {});
      return digests.regenerateRecent(actor, parsed.days);
    }

    @Put('digests/todo')
    @HttpCode(204)
    async todo(@Req() req: HttpRequest, @Body() body: unknown) {
      const { actor } = await request.require(req, { csrf: true, scope: 'admin:members:write' });
      const input = parse(todoBodySchema, body);
      await digests.updateTodo(actor, { date: input.date }, input.todo);
    }

    @Post('digests/confirm')
    @HttpCode(204)
    async confirm(@Req() req: HttpRequest, @Body() body: unknown) {
      const { actor } = await request.require(req, { csrf: true, scope: 'admin:members:write' });
      await digests.confirm(actor, parse(targetSchema, body));
    }

    @Get('tasks')
    async ledger(@Req() req: HttpRequest) {
      const { actor } = await request.require(req, { scope: 'admin:data:read' });
      const query = parse(ledgerSchema, req.query);
      return digests.ledger(actor, {
        days: query.month ? undefined : (query.days ?? 7),
        month: query.month,
        grade: query.grade,
        status: query.status,
        type: query.type,
        project: query.project,
        memberKind: query.memberKind,
        memberId: query.member,
        limit: query.limit,
        cursor: query.cursor,
      });
    }

    @Get('tasks/:id/sessions')
    async sessions(@Req() req: HttpRequest, @Param('id') id: string) {
      const { actor } = await request.require(req, { scope: 'admin:data:read' });
      return digests.taskSessions(actor, id);
    }

    @Patch('tasks/:id')
    @HttpCode(204)
    async edit(@Req() req: HttpRequest, @Param('id') id: string, @Body() body: unknown) {
      const { actor } = await request.require(req, { csrf: true, scope: 'admin:members:write' });
      await digests.editTask(actor, id, body);
    }

    @Put('tasks/:id/review')
    @HttpCode(204)
    async review(@Req() req: HttpRequest, @Param('id') id: string, @Body() body: unknown) {
      const { actor } = await request.require(req, { csrf: true, scope: 'admin:members:write' });
      await digests.review(actor, id, body);
    }

    @Get('tasks/:id/reviews')
    async reviews(@Req() req: HttpRequest, @Param('id') id: string) {
      const { actor } = await request.require(req, { scope: 'admin:data:read' });
      return digests.reviews(actor, id, req.query);
    }
  }
  return DigestsController;
}
