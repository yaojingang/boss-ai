import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Req } from '@nestjs/common';
import { VISIBILITY } from '../../../../packages/authz/src/index.js';
import { listMembersQuerySchema } from '../../../../packages/contracts/src/members.js';
import { fail } from '../../../../packages/iam/src/errors.js';
import type { MemberService } from '../../../../packages/iam/src/members.js';
import type { HttpRequest, RequestAuth } from './request-auth.js';

export interface MembersControllerPorts {
  readonly members: MemberService;
  readonly request: RequestAuth;
}

/** 成员与权限：读取不需要 CSRF；所有修改都要求 CSRF，并在服务内重新判定权限与范围。 */
export function createMembersController({ members, request }: MembersControllerPorts) {
  @Controller('api')
  class MembersController {
    @Get('roles')
    async roles(@Req() req: HttpRequest) {
      await request.require(req);
      return VISIBILITY;
    }

    @Get('members')
    async list(@Req() req: HttpRequest) {
      const { actor } = await request.require(req);
      const query = listMembersQuerySchema.safeParse(req.query);
      if (!query.success) throw fail('VALIDATION', query.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message })));
      return members.listMembers(actor, query.data);
    }

    @Post('members')
    async create(@Req() req: HttpRequest, @Body() body: unknown) {
      const { actor } = await request.require(req, { csrf: true });
      return members.createMember(actor, body);
    }

    @Patch('members/:id')
    async update(@Req() req: HttpRequest, @Param('id') id: string, @Body() body: unknown) {
      const { actor } = await request.require(req, { csrf: true });
      return members.updateMember(actor, id, body);
    }

    @Put('members/:id/password')
    @HttpCode(204)
    async password(@Req() req: HttpRequest, @Param('id') id: string, @Body() body: unknown) {
      const { actor } = await request.require(req, { csrf: true });
      await members.setPassword(actor, id, body);
    }

    @Get('members/:id/grants')
    async grants(@Req() req: HttpRequest, @Param('id') id: string) {
      const { actor } = await request.require(req);
      return members.listGrants(actor, id);
    }

    @Post('members/:id/grants')
    async grant(@Req() req: HttpRequest, @Param('id') id: string, @Body() body: unknown) {
      const { actor } = await request.require(req, { csrf: true });
      return members.createGrant(actor, id, body);
    }

    @Delete('grants/:id')
    @HttpCode(204)
    async revoke(@Req() req: HttpRequest, @Param('id') id: string) {
      const { actor } = await request.require(req, { csrf: true });
      await members.revokeGrant(actor, id);
    }

    @Get('departments')
    async departments(@Req() req: HttpRequest) {
      const { actor } = await request.require(req);
      return members.listDepartments(actor);
    }

    @Post('departments')
    async createDepartment(@Req() req: HttpRequest, @Body() body: unknown) {
      const { actor } = await request.require(req, { csrf: true });
      return members.createDepartment(actor, body);
    }
  }
  return MembersController;
}
