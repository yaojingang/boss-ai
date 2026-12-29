import type { IncomingHttpHeaders } from 'node:http';
import type { Actor } from '../../../../packages/authz/src/index.js';
import type { AuthService, SessionContext } from '../../../../packages/authn/src/auth-service.js';
import type { AdminCliScope } from '../../../../packages/contracts/src/admin-cli.js';
import type { AdminCliService } from '../../../../packages/iam/src/admin-cli.js';
import { fail } from '../../../../packages/iam/src/errors.js';
import type { MemberService } from '../../../../packages/iam/src/members.js';

export interface HttpResponse {
  readonly headersSent?: boolean;
  getHeader?(name: string): unknown;
  setHeader(name: string, value: string | readonly string[]): unknown;
  status(code: number): HttpResponse;
  json(body: unknown): unknown;
}

export interface HttpRequest {
  readonly ip?: string;
  readonly headers: IncomingHttpHeaders;
  readonly query: Record<string, unknown>;
  readonly body?: unknown;
  readonly rawBody?: Buffer;
  readonly socket?: { readonly remoteAddress?: string | undefined };
  readonly res?: HttpResponse;
}

export interface CookieNames {
  readonly session: string;
  readonly csrf: string;
  readonly secure: boolean;
}

/** HTTPS 下使用 __Host- 前缀（要求 Secure、Path=/、无 Domain）；本机 HTTP 开发时去掉前缀与 Secure。 */
export function cookieNames(secure: boolean): CookieNames {
  return secure ? { session: '__Host-boss_session', csrf: '__Host-boss_csrf', secure } : { session: 'boss_session', csrf: 'boss_csrf', secure };
}

export function readCookies(headers: IncomingHttpHeaders): Map<string, string> {
  const result = new Map<string, string>();
  for (const part of (headers.cookie ?? '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0) result.set(part.slice(0, at).trim(), part.slice(at + 1).trim());
  }
  return result;
}

const cookie = (name: string, value: string, maxAge: number, httpOnly: boolean, secure: boolean) =>
  `${name}=${value}; Path=/; Max-Age=${maxAge}; SameSite=Strict${httpOnly ? '; HttpOnly' : ''}${secure ? '; Secure' : ''}`;

export function sessionCookies(names: CookieNames, sessionToken: string, csrfToken: string, maxAge: number): string[] {
  return [cookie(names.session, sessionToken, maxAge, true, names.secure), cookie(names.csrf, csrfToken, maxAge, false, names.secure)];
}

export function clearedCookies(names: CookieNames): string[] {
  return [cookie(names.session, '', 0, true, names.secure), cookie(names.csrf, '', 0, false, names.secure)];
}

export interface Authenticated {
  readonly actor: Actor;
  readonly session: SessionContext | null;
  readonly authKind?: 'session' | 'admin_cli';
  readonly credentialId?: string;
  readonly scopes?: readonly AdminCliScope[];
}

export interface RequireAuthOptions {
  readonly csrf?: boolean;
  readonly scope?: AdminCliScope;
  readonly renew?: boolean;
}

/** 每次请求：支持浏览器 Cookie+CSRF 或管理员 CLI Bearer（boss_adm_，按 scope 复验角色）。 */
export class RequestAuth {
  private readonly now: () => Date;

  constructor(
    private readonly auth: AuthService,
    private readonly members: MemberService,
    readonly names: CookieNames,
    private readonly adminCli?: AdminCliService,
    now: () => Date = () => new Date(),
  ) {
    this.now = now;
  }

  async require(request: HttpRequest, { csrf = false, scope, renew = true }: RequireAuthOptions = {}): Promise<Authenticated> {
    const authHeader = typeof request.headers.authorization === 'string' ? request.headers.authorization.trim() : '';
    if (authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7).trim();
      if (!this.adminCli) throw fail('UNAUTHENTICATED');
      const verified = await this.adminCli.authenticate(token);
      if (!scope || !verified.scopes.includes(scope)) throw fail('INSUFFICIENT_SCOPE');
      return { actor: verified.actor, session: null, authKind: 'admin_cli', credentialId: verified.credentialId, scopes: verified.scopes };
    }
    const cookies = readCookies(request.headers);
    const sessionToken = cookies.get(this.names.session);
    const session = await this.auth.authenticate(sessionToken);
    if (!session) throw fail('UNAUTHENTICATED');
    if (csrf && !this.auth.checkCsrf(session, request.headers['x-csrf-token'])) throw fail('CSRF_INVALID');
    const actor = await this.members.loadActor(session.orgId, session.memberId);
    if (!actor) throw fail('UNAUTHENTICATED');
    if (renew && session.renewed && sessionToken && request.res && !request.res.headersSent) {
      const maxAge = Math.max(0, Math.floor((session.expiresAt.getTime() - this.now().getTime()) / 1000));
      const csrfToken = cookies.get(this.names.csrf);
      const refreshed = csrfToken && this.auth.checkCsrf(session, csrfToken)
        ? sessionCookies(this.names, sessionToken, csrfToken, maxAge)
        : [cookie(this.names.session, sessionToken, maxAge, true, this.names.secure)];
      const existing = request.res.getHeader?.('Set-Cookie');
      const prior = Array.isArray(existing) ? existing.map(String) : existing ? [String(existing)] : [];
      request.res.setHeader('Set-Cookie', [...prior, ...refreshed]);
    }
    return { actor, session, authKind: 'session' };
  }
}
