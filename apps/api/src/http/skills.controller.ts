import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Req, Res } from '@nestjs/common';
import type { z } from 'zod';
import { isSuperAdmin } from '../../../../packages/authz/src/index.js';
import { ownDigestQuerySchema, personalTokenSchema, registerSkillSchema, skillManifestSchema, skillNameSchema, skillRunSchema, taskReportSchema } from '../../../../packages/contracts/src/skills.js';
import { idempotencyKeySchema, sourcePageSchema } from '../../../../packages/contracts/src/sources.js';
import { DomainError, fail } from '../../../../packages/iam/src/errors.js';
import type { PersonalAccessService } from '../../../../packages/iam/src/personal-access.js';
import type { SourceService } from '../../../../packages/ingest/src/sources.js';
import { buildSkillPackage, parseSkillPackageRequest } from '../../../../packages/skills/src/packages.js';
import type { SkillsService } from '../../../../packages/skills/src/service.js';
import type { DigestService } from '../../../../packages/work/src/digests.js';
import type { ReportService } from '../../../../packages/work/src/reports.js';
import { enforce, MemoryRateLimiter, type RateLimiter } from './rate-limit.js';
import type { HttpRequest, RequestAuth } from './request-auth.js';

interface BinaryResponse {
  setHeader(name: string, value: string | readonly string[]): unknown;
  status(code: number): BinaryResponse;
  send(body: Buffer): unknown;
}

function parse<T extends z.ZodType>(schema:T,value:unknown):z.infer<T>{const result=schema.safeParse(value);if(!result.success) throw fail('VALIDATION',result.error.issues.map(issue=>({path:issue.path.join('.'),message:issue.message})));return result.data;}
export function createSkillsControllers({skills,personalAccess:access,reports,sources,digests,request,limiter=new MemoryRateLimiter()}:{skills:SkillsService;personalAccess:PersonalAccessService;reports:ReportService;sources:SourceService;digests:DigestService;request:RequestAuth;limiter?:RateLimiter|undefined}){
  const bearer=(req:HttpRequest)=>req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
  const key=async(req:HttpRequest)=>{const identity=await sources.authenticate(bearer(req));await enforce(limiter,`api-key:${identity.id}`,120,60_000);return identity;};
  @Controller('api')
  class WebSkillsController{
    @Get('skills/packages/:file')
    async downloadPackage(@Req() req: HttpRequest, @Param('file') file: string, @Res() res: BinaryResponse) {
      const parsedReq = parseSkillPackageRequest(file);
      if (!parsedReq) throw fail('NOT_FOUND');
      await enforce(limiter, `skill-pkg:${req.ip ?? req.socket?.remoteAddress ?? 'local'}`, 60, 60_000);
      if (parsedReq.requiresSuperAdmin) {
        const { actor } = await request.require(req, { scope: 'admin:self' });
        if (!isSuperAdmin(actor)) throw fail('FORBIDDEN');
      }
      const pkg = buildSkillPackage(parsedReq.skill, parsedReq.format);
      res.setHeader('Content-Type', pkg.contentType);
      res.setHeader('Content-Disposition', `attachment; filename="${pkg.filename}"`);
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).send(pkg.data);
    }
    @Get('skills') async list(@Req() req:HttpRequest){return skills.list((await request.require(req,{scope:'admin:data:read'})).actor,parse(sourcePageSchema,req.query));}
    @Post('skills') @HttpCode(200) async register(@Req() req:HttpRequest,@Body() body:unknown){const {actor}=await request.require(req,{csrf:true,scope:'admin:site:write'});const input=parse(registerSkillSchema,body);return skills.register(actor,input.sourceId,input.manifest);}
    @Get('skills/:id/runs') async runs(@Req() req:HttpRequest,@Param('id') id:string){return skills.runs((await request.require(req,{scope:'admin:data:read'})).actor,id,parse(sourcePageSchema,req.query));}
    @Get('personal-tokens/subjects') async subjects(@Req() req:HttpRequest){return access.subjects((await request.require(req,{scope:'admin:data:read'})).actor,parse(sourcePageSchema,req.query));}
    @Get('personal-tokens') async tokens(@Req() req:HttpRequest){return access.list((await request.require(req,{scope:'admin:data:read'})).actor,parse(sourcePageSchema,req.query));}
    @Post('personal-tokens') async issue(@Req() req:HttpRequest,@Body() body:unknown){return access.issue((await request.require(req,{csrf:true,scope:'admin:site:write'})).actor,parse(personalTokenSchema,body));}
    @Delete('personal-tokens/:id') @HttpCode(204) async revoke(@Req() req:HttpRequest,@Param('id') id:string){await access.revoke((await request.require(req,{csrf:true,scope:'admin:data:delete'})).actor,id);}
  }
  @Controller('v1')
  class MachineSkillsController{
    @Put('skills/:name') @HttpCode(200) async register(@Req() req:HttpRequest,@Param('name') name:string,@Body() body:unknown){return skills.registerForKey(await key(req),parse(skillNameSchema,name),parse(skillManifestSchema,body));}
    @Post('skill-runs') @HttpCode(200) async run(@Req() req:HttpRequest,@Body() body:unknown){return skills.record(await key(req),parse(skillRunSchema,body),parse(idempotencyKeySchema,req.headers['idempotency-key']));}
    @Post('tasks/report') @HttpCode(200) async report(@Req() req:HttpRequest,@Body() body:unknown){
      const input=parse(taskReportSchema,body);const receipt=parse(idempotencyKeySchema,req.headers['idempotency-key']);
      let actor;
      try{actor=await access.authenticate(bearer(req));}catch(error){if(!(error instanceof DomainError)||error.code!=='UNAUTHENTICATED') throw error;}
      if(actor){await enforce(limiter,`personal-token:${actor.credentialId}`,120,60_000);return reports.report(actor,input,receipt);}
      return reports.reportForKey(await key(req),input,receipt);
    }
    @Get('me/digest') async digest(@Req() req:HttpRequest){const actor=await access.authenticate(bearer(req));await enforce(limiter,`personal-token:${actor.credentialId}`,120,60_000);const query=parse(ownDigestQuerySchema,req.query);return digests.view(actor,{date:query.date});}
  }
  return [WebSkillsController,MachineSkillsController];
}
