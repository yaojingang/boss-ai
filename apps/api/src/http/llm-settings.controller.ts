import { Body, Controller, Get, HttpCode, Post, Put, Req } from '@nestjs/common';
import type { LlmSettingsService } from '../../../../packages/work/src/llm-settings.js';
import { enforce, type RateLimiter } from './rate-limit.js';
import type { HttpRequest, RequestAuth } from './request-auth.js';

export interface LlmSettingsControllerPorts {
  readonly llmSettings: LlmSettingsService;
  readonly request: RequestAuth;
  readonly limiter?: RateLimiter | undefined;
}

/** 组织级总结模型配置与连通性测试接口。 */
export function createLlmSettingsController({ llmSettings, request, limiter }: LlmSettingsControllerPorts) {
  @Controller('api/llm-settings')
  class LlmSettingsController {
    @Get()
    async view(@Req() req: HttpRequest) {
      const { actor } = await request.require(req, { scope: 'admin:data:read' });
      return llmSettings.view(actor);
    }

    @Put()
    async update(@Req() req: HttpRequest, @Body() body: unknown) {
      const { actor } = await request.require(req, { csrf: true, scope: 'admin:site:write' });
      return llmSettings.update(actor, body);
    }

    @Post('test')
    @HttpCode(200)
    async test(@Req() req: HttpRequest, @Body() body: unknown) {
      const { actor } = await request.require(req, { csrf: true, scope: 'admin:site:write' });
      await enforce(limiter, `llm-test:${actor.memberId}`, 10, 60_000);
      return llmSettings.testConnection(actor, body);
    }
  }
  return LlmSettingsController;
}
