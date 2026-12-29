import { Body,Controller,Get,HttpCode,Param,Post,Req } from '@nestjs/common';
import { z } from 'zod';
import type { LiekanService } from '../../../../packages/integrations/src/liekan/service.js';
import { fail } from '../../../../packages/iam/src/errors.js';
import type { HttpRequest,RequestAuth } from './request-auth.js';
export function createLiekanControllers({liekan,request}:{liekan:LiekanService;request:RequestAuth}){
  @Controller('api/integrations/liekan')
  class LiekanController {
    @Get()async status(@Req()req:HttpRequest){return liekan.status((await request.require(req,{scope:'admin:data:read'})).actor);}
    @Get('reconciliation')async reconciliation(@Req()req:HttpRequest){
      const actor=(await request.require(req,{scope:'admin:data:read'})).actor;
      const query=z.object({date:z.iso.date(),limit:z.coerce.number().int().min(1).max(200).default(50),cursor:z.string().min(1).max(1000).optional()}).strict().safeParse(req.query);if(!query.success)throw fail('VALIDATION');
      return liekan.reconciliation(actor,query.data.date,query.data);
    }
    @Post('pull')@HttpCode(200)async pull(@Req()req:HttpRequest,@Body()body:unknown){
      const {actor}=await request.require(req,{csrf:true,scope:'admin:site:write'});const input=z.object({date:z.iso.date().optional()}).strict().safeParse(body);if(!input.success)throw fail('VALIDATION');return liekan.pull(actor,input.data.date);
    }
  }
  @Controller('hooks/liekan')class LiekanHooksController{
    @Post(':source')@HttpCode(200)receive(@Req()req:HttpRequest,@Param('source')source:string,@Body()body:unknown){return liekan.receive(source,req.headers,req.rawBody,body);}
  }
  return[LiekanController,LiekanHooksController];
}
