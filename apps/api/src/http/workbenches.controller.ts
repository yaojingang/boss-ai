import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Req } from '@nestjs/common';
import type { WorkbenchService } from '../../../../packages/ingest/src/workbenches.js';
import { enforce, type RateLimiter } from './rate-limit.js';
import type { HttpRequest, RequestAuth } from './request-auth.js';

/** 管理员后台“AI 工作台”设置接口：查看 Top 20 与自定义工具、官方文档与更新机制、本机日志获取测试及自定义工具 CRUD。 */
export function createWorkbenchesController({ workbenches, request, limiter }: {
  readonly workbenches: WorkbenchService;
  readonly request: RequestAuth;
  readonly limiter?: RateLimiter | undefined;
}) {
  @Controller('api/workbenches')
  class WorkbenchesController {
    @Get()
    async list(@Req() req: HttpRequest) {
      const { actor } = await request.require(req, { scope: 'admin:data:read' });
      return workbenches.list(actor);
    }

    @Post()
    async create(@Req() req: HttpRequest, @Body() body: unknown) {
      const { actor } = await request.require(req, { csrf: true, scope: 'admin:site:write' });
      await enforce(limiter, `workbenches:write:${actor.orgId}:${actor.memberId}`, 20, 60_000);
      return workbenches.create(actor, body);
    }

    @Patch(':key')
    async update(@Req() req: HttpRequest, @Param('key') key: string, @Body() body: unknown) {
      const { actor } = await request.require(req, { csrf: true, scope: 'admin:site:write' });
      return workbenches.update(actor, key, body);
    }

    @Delete(':key')
    @HttpCode(204)
    async remove(@Req() req: HttpRequest, @Param('key') key: string) {
      const { actor } = await request.require(req, { csrf: true, scope: 'admin:data:delete' });
      await workbenches.remove(actor, key);
    }

    @Post(':key/test')
    @HttpCode(200)
    async test(@Req() req: HttpRequest, @Param('key') key: string) {
      const { actor } = await request.require(req, { csrf: true, scope: 'admin:site:write' });
      await enforce(limiter, `workbenches:test:${actor.orgId}:${actor.memberId}`, 20, 60_000);
      return workbenches.testLocal(actor, key);
    }
  }
  return WorkbenchesController;
}
