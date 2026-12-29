import { Body, Controller, Get, HttpCode, Param, Post, Req } from '@nestjs/common';
import { artifactQuerySchema, claimArtifactSchema } from '../../../../packages/contracts/src/evidence.js';
import type { z } from 'zod';
import { fail } from '../../../../packages/iam/src/errors.js';
import type { GitWebhookService } from '../../../../packages/ingest/src/git-webhooks.js';
import type { EvidenceService } from '../../../../packages/work/src/evidence.js';
import type { HttpRequest, RequestAuth } from './request-auth.js';
function parse<T extends z.ZodType>(schema:T,value:unknown):z.infer<T>{const result=schema.safeParse(value);if(!result.success) throw fail('VALIDATION',result.error.issues.map(issue=>({path:issue.path.join('.'),message:issue.message})));return result.data;}
export function createGitControllers({git,evidence,request}:{git:GitWebhookService;evidence:EvidenceService;request:RequestAuth}){
  @Controller('hooks/git')
  class GitController{
    @Post(':source') @HttpCode(200)
    async receive(@Req() req:HttpRequest,@Param('source') source:string,@Body() body:unknown){return git.receive(source,req.headers,req.rawBody,body);}
  }
  @Controller('api/sources')
  class EvidenceController{
    @Get(':source/artifacts')
    async list(@Req() req:HttpRequest,@Param('source') source:string){const {actor}=await request.require(req,{scope:'admin:data:read'});return evidence.list(actor,source,parse(artifactQuerySchema,req.query));}
    @Post(':source/artifacts/:id/claim') @HttpCode(204)
    async claim(@Req() req:HttpRequest,@Param('source') source:string,@Param('id') id:string,@Body() body:unknown){const {actor}=await request.require(req,{csrf:true,scope:'admin:members:write'});await evidence.claim(actor,source,id,parse(claimArtifactSchema,body).memberId);}
  }
  return [GitController,EvidenceController];
}
