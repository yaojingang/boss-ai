import { Body, Controller, Get, HttpCode, Post, Put, Req, Res } from '@nestjs/common';
import type { AuthService } from '../../../../packages/authn/src/auth-service.js';
import { changePasswordSchema, loginSchema } from '../../../../packages/contracts/src/members.js';
import { fail } from '../../../../packages/iam/src/errors.js';
import type { MemberService } from '../../../../packages/iam/src/members.js';
import { InvalidCredentials } from './errors.js';
import { enforce, MemoryRateLimiter, type RateLimiter } from './rate-limit.js';
import { clearedCookies, sessionCookies, type HttpRequest, type HttpResponse, type RequestAuth } from './request-auth.js';
import type { LiekanOidc } from '../../../../packages/integrations/src/liekan/oidc.js';

export interface AuthControllerPorts {
  readonly auth: AuthService;
  readonly members: MemberService;
  readonly request: RequestAuth;
  readonly now?: () => Date;
  readonly oidc?: LiekanOidc | undefined;
  readonly limiter?: RateLimiter | undefined;
}

export function createAuthController(ports: AuthControllerPorts) {
  const now = ports.now ?? (() => new Date());
  const limiter = ports.limiter ?? new MemoryRateLimiter();

  @Controller('api')
  class AuthController {
    @Get('auth/login-options')
    options() {
      // 不在未登录接口暴露自定义 adminPath，避免泄露已隐藏的管理后台入口路径。
      return { liekan: ports.oidc?.options().enabled ?? false };
    }

    @Put('auth/password')
    @HttpCode(204)
    async changePassword(@Req() request: HttpRequest, @Body() body: unknown, @Res({ passthrough: true }) response: HttpResponse) {
      const { actor, authKind, credentialId } = await ports.request.require(request, { csrf: true, scope: 'admin:self', renew: false });
      const parsed = changePasswordSchema.safeParse(body);
      if (!parsed.success) throw fail('VALIDATION', parsed.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message })));
      await enforce(limiter, `pwd:${actor.memberId}`, 5, 15 * 60_000);
      const result = await ports.auth.changePassword(
        { orgId: actor.orgId, memberId: actor.memberId },
        parsed.data.currentPassword,
        parsed.data.newPassword,
        { rotateSession: authKind !== 'admin_cli' },
      );
      if (!result.ok) throw fail(result.reason === 'NO_LOCAL_PASSWORD' ? 'LOCAL_PASSWORD_NOT_SET' : 'INVALID_CURRENT_PASSWORD');
      await ports.members.recordPasswordChange(actor, credentialId);
      if (result.session) {
        const maxAge = Math.max(0, Math.floor((result.session.session.expiresAt.getTime() - now().getTime()) / 1000));
        response.setHeader('Set-Cookie', sessionCookies(ports.request.names, result.session.sessionToken, result.session.csrfToken, maxAge));
      }
    }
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
      const { session } = await ports.request.require(request, { csrf: true, renew: false });
      if (session) await ports.auth.logout(session.sessionId);
      response.setHeader('Set-Cookie', clearedCookies(ports.request.names));
    }

    @Get('me')
    async me(@Req() request: HttpRequest) {
      const { actor } = await ports.request.require(request, { scope: 'admin:self' });
      return ports.members.profile(actor);
    }
  }
  return AuthController;
}
