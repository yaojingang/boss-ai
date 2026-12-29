import { Body, Controller, Get, HttpCode, Param, Post, Req } from '@nestjs/common';
import { valueModelActivateSchema } from '../../../../packages/contracts/src/value-models.js';
import { fail } from '../../../../packages/iam/src/errors.js';
import type { ValueModelService } from '../../../../packages/work/src/value-models.js';
import type { HttpRequest, RequestAuth } from './request-auth.js';

export function createValueModelsController({ valueModels, request }: { valueModels: ValueModelService; request: RequestAuth }) {
  @Controller('api/value-models')
  class ValueModelsController {
    @Get()
    async view(@Req() req: HttpRequest) {
      const { actor } = await request.require(req, { scope: 'admin:data:read' });
      return valueModels.view(actor);
    }

    @Post()
    async create(@Req() req: HttpRequest, @Body() body: unknown) {
      const { actor } = await request.require(req, { csrf: true, scope: 'admin:site:write' });
      return valueModels.create(actor, body);
    }

    @Post(':version/activate')
    @HttpCode(200)
    async activate(@Req() req: HttpRequest, @Param('version') version: string, @Body() body: unknown) {
      const { actor } = await request.require(req, { csrf: true, scope: 'admin:site:write' });
      const input = valueModelActivateSchema.safeParse(body);
      if (!input.success) throw fail('VALIDATION', input.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message })));
      return valueModels.activate(actor, version, input.data.baseVersion);
    }
  }
  return ValueModelsController;
}
