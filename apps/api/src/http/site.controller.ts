import { Body, Controller, Get, Put, Req } from '@nestjs/common';
import type { SiteSettingsService } from '../../../../packages/iam/src/site-settings.js';
import type { HttpRequest, RequestAuth } from './request-auth.js';

export interface SiteControllerPorts {
  readonly site: SiteSettingsService;
  readonly request: RequestAuth;
}

/** 站点管理后台路径配置：仅 system_admin 可读可改；修改要求 CSRF 并记录审计。 */
export function createSiteController({ site, request }: SiteControllerPorts) {
  @Controller('api/site')
  class SiteController {
    @Get()
    async read(@Req() req: HttpRequest) {
      const { actor } = await request.require(req, { scope: 'admin:data:read' });
      return site.read(actor);
    }

    @Put('admin-path')
    async updateAdminPath(@Req() req: HttpRequest, @Body() body: unknown) {
      const { actor } = await request.require(req, { csrf: true, scope: 'admin:site:write' });
      return site.update(actor, body);
    }
  }
  return SiteController;
}
