import { Controller,Get,Req,Res } from '@nestjs/common';
import type { AuthService } from '../../../../packages/authn/src/auth-service.js';
import { buildAdminUrl } from '../../../../packages/contracts/src/site.js';
import type { MemberService } from '../../../../packages/iam/src/members.js';
import type { LiekanOidc } from '../../../../packages/integrations/src/liekan/oidc.js';
import { fail } from '../../../../packages/iam/src/errors.js';
import { readCookies,sessionCookies,type HttpRequest,type HttpResponse,type RequestAuth } from './request-auth.js';
import { enforce,MemoryRateLimiter,type RateLimiter } from './rate-limit.js';
export function createOidcController({oidc,auth,members,request,limiter=new MemoryRateLimiter(),adminPath}:{oidc:LiekanOidc;auth:AuthService;members:MemberService;request:RequestAuth;limiter?:RateLimiter|undefined;adminPath?:(()=>Promise<string>)|undefined}){
  const name=request.names.secure?'__Host-boss_oidc':'boss_oidc';
  const cookie=(value:string,age:number)=>`${name}=${value}; Path=/; Max-Age=${age}; HttpOnly; SameSite=Lax${request.names.secure?'; Secure':''}`;
  @Controller('api/auth')class OidcController{
    @Get('oidc/start')async start(@Req()req:HttpRequest,@Res()res:HttpResponse){
      await enforce(limiter,'oidc-start:'+(req.ip??'unknown'),20,60000);
      if(Object.keys(req.query).length)throw fail('VALIDATION');
      const started=await oidc.begin();res.setHeader('Set-Cookie',cookie(started.browserToken,600));res.setHeader('Location',started.url);res.status(302).json({});
    }
    @Get('oidc/callback')async callback(@Req()req:HttpRequest,@Res()res:HttpResponse){
      res.setHeader('Referrer-Policy','no-referrer');res.setHeader('Set-Cookie',cookie('',0));
      const basePath=adminPath?await adminPath():'/';
      try{
        await enforce(limiter,'oidc-callback:'+(req.ip??'unknown'),30,60000);
        const result=await oidc.complete(req.query,readCookies(req.headers).get(name));if(!result.ok)throw fail('UNAUTHENTICATED');
        try{
          const actor=await members.loadActor(result.session.orgId,result.session.memberId);if(!actor)throw fail('UNAUTHENTICATED');
          await members.recordLogin(actor);
          res.setHeader('Set-Cookie',[cookie('',0),...sessionCookies(request.names,result.sessionToken,result.csrfToken,Math.max(0,Math.floor((result.session.expiresAt.getTime()-Date.now())/1000)))]);
        }catch(error){await auth.logout(result.session.sessionId);throw error;}
        res.setHeader('Location',buildAdminUrl('',basePath,'/overview'));
      }catch{res.setHeader('Location',buildAdminUrl('',basePath,'/?login_error=oidc'));}
      res.status(302).json({});
    }
  }
  return OidcController;
}
