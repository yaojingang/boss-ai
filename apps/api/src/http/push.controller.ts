import { Body, Controller, Get, HttpCode, Param, Post, Put, Req } from '@nestjs/common';
import { z } from 'zod';
import { fail } from '../../../../packages/iam/src/errors.js';
import { isUuid } from '../../../../packages/ingest/src/scope.js';
import type { PushService } from '../../../../packages/push/src/service.js';
import type { HttpRequest, RequestAuth } from './request-auth.js';

const ruleSchema = z.object({ enabled: z.boolean().optional(), time: z.string().max(5).optional() }).strict()
  .refine(value => value.enabled !== undefined || value.time !== undefined, { message: 'EMPTY_UPDATE' });
// 单人单日等价成本阈值，单位分；null 表示取消
const budgetSchema = z.object({ limit: z.number().int().positive().max(100_000_000).nullable() }).strict();

function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const result = schema.safeParse(value);
  if (!result.success) throw fail('VALIDATION', result.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message })));
  return result.data;
}

/** 推送与总结：规则、预算阈值、测试发送与人工重发。权限在服务内判定，只有系统管理员可用。 */
export function createPushController({ push, request }: { push: PushService; request: RequestAuth }) {
  @Controller('api/push')
  class PushController {
    @Get()
    async view(@Req() req: HttpRequest) {
      const { actor } = await request.require(req, { scope: 'admin:data:read' });
      return push.view(actor);
    }

    @Put('rules/:kind')
    @HttpCode(204)
    async rule(@Req() req: HttpRequest, @Param('kind') kind: string, @Body() body: unknown) {
      const { actor } = await request.require(req, { csrf: true, scope: 'admin:site:write' });
      await push.updateRule(actor, kind, parse(ruleSchema, body));
    }

    @Put('budget')
    @HttpCode(204)
    async budget(@Req() req: HttpRequest, @Body() body: unknown) {
      const { actor } = await request.require(req, { csrf: true, scope: 'admin:site:write' });
      await push.setBudget(actor, parse(budgetSchema, body).limit);
    }

    @Post('test')
    @HttpCode(200)
    async test(@Req() req: HttpRequest) {
      const { actor } = await request.require(req, { csrf: true, scope: 'admin:site:write' });
      return push.sendTest(actor);
    }

    @Post('outbox/:id/retry')
    @HttpCode(200)
    async retry(@Req() req: HttpRequest, @Param('id') id: string) {
      const { actor } = await request.require(req, { csrf: true, scope: 'admin:site:write' });
      if (!isUuid(id)) throw fail('NOT_FOUND');
      return push.retry(actor, id);
    }

    @Post('feishu/sync')
    @HttpCode(200)
    async syncMembers(@Req() req: HttpRequest) {
      const { actor } = await request.require(req, { csrf: true, scope: 'admin:site:write' });
      return push.syncMembers(actor);
    }
  }
  return PushController;
}
