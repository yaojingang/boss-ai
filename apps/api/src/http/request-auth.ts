import type { IncomingHttpHeaders } from 'node:http';
import type { Actor } from '../../../../packages/authz/src/index.js';
import type { AuthService, SessionContext } from '../../../../packages/authn/src/auth-service.js';
import { fail } from '../../../../packages/iam/src/errors.js';
import type { MemberService } from '../../../../packages/iam/src/members.js';

export interface HttpRequest {
  readonly ip?: string;
  readonly headers: IncomingHttpHeaders;
  readonly query: Record<string, unknown>;
  readonly body?: unknown;
  readonly rawBody?: Buffer;
  readonly socket?: { readonly remoteAddress?: string | undefined };
}

export interface HttpResponse {
  setHeader(name: string, value: string | readonly string[]): unknown;
  status(code: number): HttpResponse;
  json(body: unknown): unknown;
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
  readonly session: SessionContext;
}

/** 每次请求：校验会话 → 需要时校验 CSRF → 重新加载成员与授权。 */
export class RequestAuth {
  constructor(
    private readonly auth: AuthService,
    private readonly members: MemberService,
    readonly names: CookieNames,
  ) {}

  async require(request: HttpRequest, { csrf = false } = {}): Promise<Authenticated> {
    const session = await this.auth.authenticate(readCookies(request.headers).get(this.names.session));
    if (!session) throw fail('UNAUTHENTICATED');
    if (csrf && !this.auth.checkCsrf(session, request.headers['x-csrf-token'])) throw fail('CSRF_INVALID');
    const actor = await this.members.loadActor(session.orgId, session.memberId);
    if (!actor) throw fail('UNAUTHENTICATED');
    return { actor, session };
  }
}
