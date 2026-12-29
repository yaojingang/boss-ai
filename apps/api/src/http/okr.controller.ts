import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query, Req } from '@nestjs/common';
import { okrDependenciesSchema } from '../../../../packages/contracts/src/okr.js';
import { fail } from '../../../../packages/iam/src/errors.js';
import type { OkrService } from '../../../../packages/okr/src/service.js';
import type { HttpRequest, RequestAuth } from './request-auth.js';
export function createOkrController({ okr, request }: {
    okr: OkrService;
    request: RequestAuth;
}) {
    @Controller('api/okr')
    class OkrController {
        @Get('state')
        async state(
        @Req()
        req: HttpRequest,
        @Query()
        query: unknown) { return okr.read((await request.require(req, { scope: 'admin:data:read' })).actor, query); }
        @Post('objectives')
        async createObjective(
        @Req()
        req: HttpRequest,
        @Body()
        body: unknown) { return okr.createObjective((await request.require(req, { csrf: true, scope: 'admin:members:write' })).actor, body); }
        @Patch('objectives/:id')
        async updateObjective(
        @Req()
        req: HttpRequest,
        @Param('id')
        id: string,
        @Body()
        body: unknown) { return okr.updateObjective((await request.require(req, { csrf: true, scope: 'admin:members:write' })).actor, id, body); }
        @Post('objectives/:id/key-results')
        async createKeyResult(
        @Req()
        req: HttpRequest,
        @Param('id')
        id: string,
        @Body()
        body: unknown) { return okr.createKeyResult((await request.require(req, { csrf: true, scope: 'admin:members:write' })).actor, id, body); }
        @Patch('key-results/:id')
        async updateKeyResult(
        @Req()
        req: HttpRequest,
        @Param('id')
        id: string,
        @Body()
        body: unknown) { return okr.updateKeyResult((await request.require(req, { csrf: true, scope: 'admin:members:write' })).actor, id, body); }
        @Post('key-results/:id/check-ins')
        @HttpCode(200)
        async checkIn(
        @Req()
        req: HttpRequest,
        @Param('id')
        id: string,
        @Body()
        body: unknown) { return okr.checkIn((await request.require(req, { csrf: true, scope: 'admin:members:write' })).actor, id, body); }
        @Post('projects')
        async createProject(
        @Req()
        req: HttpRequest,
        @Body()
        body: unknown) { return okr.createProject((await request.require(req, { csrf: true, scope: 'admin:members:write' })).actor, body); }
        @Patch('projects/:id')
        async updateProject(
        @Req()
        req: HttpRequest,
        @Param('id')
        id: string,
        @Body()
        body: unknown) { return okr.updateProject((await request.require(req, { csrf: true, scope: 'admin:members:write' })).actor, id, body); }
        @Put('projects/:id/members')
        async members(
        @Req()
        req: HttpRequest,
        @Param('id')
        id: string,
        @Body()
        body: unknown) { return okr.updateMembers((await request.require(req, { csrf: true, scope: 'admin:members:write' })).actor, id, body); }
        @Post('tasks')
        async createTask(
        @Req()
        req: HttpRequest,
        @Body()
        body: unknown) { return okr.createTask((await request.require(req, { csrf: true, scope: 'admin:members:write' })).actor, body); }
        @Patch('tasks/:id')
        async updateTask(
        @Req()
        req: HttpRequest,
        @Param('id')
        id: string,
        @Body()
        body: unknown) { return okr.updateTask((await request.require(req, { csrf: true, scope: 'admin:members:write' })).actor, id, body); }
        @Put('tasks/:id/dependencies')
        async dependencies(
        @Req()
        req: HttpRequest,
        @Param('id')
        id: string,
        @Body()
        body: unknown) {
            const { actor } = await request.require(req, { csrf: true, scope: 'admin:members:write' }), value = okrDependenciesSchema.safeParse(body);
            if (!value.success)
                throw fail('VALIDATION', value.error.issues.map(i => ({ path: i.path.join('.'), message: i.message })));
            return okr.updateTask(actor, id, value.data);
        }
        @Get('tasks/:id/work-candidates')
        async candidates(
        @Req()
        req: HttpRequest,
        @Param('id')
        id: string,
        @Query()
        query: unknown) { return okr.candidates((await request.require(req, { scope: 'admin:data:read' })).actor, id, query); }
        @Post('tasks/:id/work-links')
        @HttpCode(200)
        async linkWork(
        @Req()
        req: HttpRequest,
        @Param('id')
        id: string,
        @Body()
        body: unknown) { return okr.linkWork((await request.require(req, { csrf: true, scope: 'admin:members:write' })).actor, id, body); }
        @Delete('tasks/:id/work-links/:workId')
        async unlinkWork(
        @Req()
        req: HttpRequest,
        @Param('id')
        id: string,
        @Param('workId')
        workId: string,
        @Body()
        body: unknown) { return okr.unlinkWork((await request.require(req, { csrf: true, scope: 'admin:members:write' })).actor, id, workId, body); }
    }
    return OkrController;
}
