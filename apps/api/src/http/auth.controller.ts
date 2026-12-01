import { Body, Controller, Get, HttpCode, Post, Req, Res } from '@nestjs/common';
import type { AuthService } from '../../../../packages/authn/src/auth-service.js';
import { loginSchema } from '../../../../packages/contracts/src/members.js';
import { fail } from '../../../../packages/iam/src/errors.js';
import type { MemberService } from '../../../../packages/iam/src/members.js';
import { InvalidCredentials } from './errors.js';
import { clearedCookies, sessionCookies, type HttpRequest, type HttpResponse, type RequestAuth } from './request-auth.js';
import type { LiekanOidc } from '../../../../packages/integrations/src/liekan/oidc.js';

export interface AuthControllerPorts {
  readonly auth: AuthService;
  readonly members: MemberService;
  readonly request: RequestAuth;
  readonly now?: () => Date;
  readonly oidc?: LiekanOidc|undefined;
}

export function createAuthController(ports: AuthControllerPorts) {
  const now = ports.now ?? (() => new Date());

  @Controller('api')
  class AuthController {
    @Get('auth/login-options')options(){return{liekan:ports.oidc?.options().enabled??false};}
    @Post('auth/login')
    @HttpCode(200)
    async login(@Body() body: unknown, @Res({ passthrough: true }) response: HttpResponse) {
      const parsed = loginSchema.safeParse(body);
      if (!parsed.success) throw fail('VALIDATION', parsed.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message })));
      const result = await ports.auth.login(parsed.data.email, parsed.data.password);
      if (!result.ok) throw new InvalidCredentials();
      const actor = await ports.members.loadActor(result.session.orgId, result.session.memberId);
      if (!actor) {
        await ports.auth.logout(result.session.sessionId);
        throw new InvalidCredentials();
      }
      await ports.members.recordLogin(actor);
      const maxAge = Math.max(0, Math.floor((result.session.expiresAt.getTime() - now().getTime()) / 1000));
      response.setHeader('Set-Cookie', sessionCookies(ports.request.names, result.sessionToken, result.csrfToken, maxAge));
      return ports.members.profile(actor);
    }

    @Post('auth/logout')
    @HttpCode(204)
    async logout(@Req() request: HttpRequest, @Res({ passthrough: true }) response: HttpResponse) {
      const { session } = await ports.request.require(request, { csrf: true });
      await ports.auth.logout(session.sessionId);
      response.setHeader('Set-Cookie', clearedCookies(ports.request.names));
    }

    @Get('me')
    async me(@Req() request: HttpRequest) {
      const { actor } = await ports.request.require(request);
      return ports.members.profile(actor);
    }
  }
  return AuthController;
}
