import { Controller, Get, Req } from '@nestjs/common';
import { z } from 'zod';
import type { DashboardService } from '../../../../packages/analytics/src/dashboard.js';
import type { OverviewService } from '../../../../packages/analytics/src/overview.js';
import { fail } from '../../../../packages/iam/src/errors.js';
import type { HttpRequest, RequestAuth } from './request-auth.js';

const membersParam = z.string().max(2000).optional().transform(value => (value ? value.split(',').filter(Boolean).slice(0, 200) : undefined));

const summarySchema = z.object({
  days: z.enum(['7', '14', '30']).default('7').transform(value => Number(value) as 7 | 14 | 30),
  members: membersParam,
});
const hourlySchema = z.object({ members: membersParam });

function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const result = schema.safeParse(value);
  if (!result.success) throw fail('VALIDATION', result.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message })));
  return result.data;
}

/** 数据看板与团队总览共用：汇总读日汇总表，分时读小时用量表；成员范围在服务内按授权过滤。 */
export function createDashboardController({ dashboard, request }: { dashboard: DashboardService; request: RequestAuth }) {
  @Controller('api/dashboard')
  class DashboardController {
    @Get()
    async summary(@Req() req: HttpRequest) {
      const { actor } = await request.require(req);
      const query = parse(summarySchema, req.query);
      return dashboard.summary(actor, { days: query.days, memberIds: query.members });
    }

    @Get('tasks')
    async tasks(@Req() req: HttpRequest) {
      const { actor } = await request.require(req);
      const query = parse(summarySchema, req.query);
      return dashboard.tasks(actor, { days: query.days, memberIds: query.members });
    }

    @Get('hourly')
    async hourly(@Req() req: HttpRequest) {
      const { actor } = await request.require(req);
      return dashboard.hourly(actor, { days: 7, memberIds: parse(hourlySchema, req.query).members });
    }
  }
  return DashboardController;
}

/** 团队总览补充数据：推送时间、采集接入状态与需要关注事项；成员范围按授权过滤。 */
export function createOverviewController({ overview, request }: { overview: OverviewService; request: RequestAuth }) {
  @Controller('api/overview')
  class OverviewController {
    @Get()
    async overview(@Req() req: HttpRequest) {
      const { actor } = await request.require(req);
      return overview.overview(actor);
    }
  }
  return OverviewController;
}
