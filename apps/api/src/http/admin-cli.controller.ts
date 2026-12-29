import { Body, Controller, Delete, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import { z } from 'zod';
import type { AdminCliService } from '../../../../packages/iam/src/admin-cli.js';
import { fail } from '../../../../packages/iam/src/errors.js';
import { enforce, MemoryRateLimiter, type RateLimiter } from './rate-limit.js';
import type { HttpRequest, RequestAuth } from './request-auth.js';

const tokenPageQuerySchema = z.object({
  cursor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
}).strict();

export interface AdminCliControllerPorts {
  readonly adminCli: AdminCliService;
  readonly request: RequestAuth;
  readonly limiter?: RateLimiter | undefined;
}

export function createAdminCliController({ adminCli, request, limiter = new MemoryRateLimiter() }: AdminCliControllerPorts) {
  @Controller('api')
  class AdminCliController {
    @Post('admin-cli/device/start')
    async startDevice(@Req() req: HttpRequest, @Body() body: unknown) {
      await enforce(limiter, `cli-device-start:${req.ip ?? 'unknown'}`, 20, 60_000);
      return adminCli.startDeviceAuth(body);
    }

    @Get('admin-cli/device/:code')
    async inspectDevice(@Req() req: HttpRequest, @Param('code') code: string) {
      const { actor } = await request.require(req);
      return adminCli.inspectDeviceAuth(actor, code);
    }

    @Post('admin-cli/device/approve')
    @HttpCode(204)
    async approveDevice(@Req() req: HttpRequest, @Body() body: unknown) {
      const { actor } = await request.require(req, { csrf: true });
      await adminCli.approveDeviceAuth(actor, body);
    }

    @Post('admin-cli/device/poll')
    @HttpCode(200)
    async pollDevice(@Req() req: HttpRequest, @Body() body: unknown) {
      await enforce(limiter, `cli-device-poll:${req.ip ?? 'unknown'}`, 60, 60_000);
      return adminCli.pollDeviceAuth(body);
    }

    @Get('admin-cli/tokens')
    async listTokens(@Req() req: HttpRequest, @Query() query: unknown) {
      const { actor, authKind, scopes } = await request.require(req, { scope: 'admin:self' });
      const parsed = tokenPageQuerySchema.safeParse(query);
      if (!parsed.success) throw fail('VALIDATION');
      const orgWide = authKind === 'session' || Boolean(scopes?.includes('admin:members:read'));
      return adminCli.listTokens(actor, parsed.data, { orgWide });
    }

    @Post('admin-cli/tokens')
    async issueToken(@Req() req: HttpRequest, @Body() body: unknown) {
      // 仅允许已登录浏览器会话签发新 CLI 令牌，防止受限 CLI 令牌自我提权或延长有效期。
      const { actor } = await request.require(req, { csrf: true });
      return adminCli.issueToken(actor, body);
    }

    @Delete('admin-cli/tokens/:id')
    @HttpCode(204)
    async revokeToken(@Req() req: HttpRequest, @Param('id') id: string) {
      const { actor, authKind, scopes } = await request.require(req, { csrf: true, scope: 'admin:self' });
      const orgWide = authKind === 'session' || Boolean(scopes?.includes('admin:members:write'));
      await adminCli.revokeToken(actor, id, { orgWide });
    }

    @Get('audit-events')
    async listAuditEvents(@Req() req: HttpRequest, @Query() query: unknown) {
      const { actor } = await request.require(req, { scope: 'admin:data:read' });
      return adminCli.listAuditEvents(actor, query);
    }
  }
  return AdminCliController;
}
