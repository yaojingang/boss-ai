import type { PersonalTokenCredentials } from '../../authn/src/personal-tokens.js';
import type { Actor } from '../../authz/src/index.js';
import type { Page } from '../../contracts/src/members.js';
import type { PersonalTokenInput, ReportSubject } from '../../contracts/src/skills.js';
import type { SourcePageQuery } from '../../contracts/src/sources.js';
import { withOrgTransaction, type ConnectionPool } from '../../database/src/transactions.js';
import { isUuid } from '../../ingest/src/scope.js';
import { fail } from './errors.js';

export class PersonalAccessService {
  constructor(private readonly pool: ConnectionPool, private readonly credentials: PersonalTokenCredentials, private readonly now: () => Date = () => new Date()) {}

  async subjects(actor: Actor, query: SourcePageQuery): Promise<Page<ReportSubject>> {
    return withOrgTransaction(this.pool, actor, async ({ client }) => {
      const rows = (await client.query<ReportSubject>(`SELECT id,name,kind FROM boss.members WHERE status='active'
        AND (id=$1 OR (kind='agent' AND owner_member_id=$1)) AND ($2::uuid IS NULL OR id>$2) ORDER BY id LIMIT $3`, [actor.memberId,query.cursor ?? null,query.limit+1])).rows;
      return { items: rows.slice(0,query.limit), nextCursor: rows.length>query.limit ? rows[query.limit-1]!.id : null };
    });
  }

  async issue(actor: Actor, input: PersonalTokenInput) {
    const memberId = input.memberId ?? actor.memberId;
    const expiresAt = input.expiresAt ?? new Date(this.now().getTime()+90*86_400_000).toISOString();
    if (Date.parse(expiresAt)<=this.now().getTime()) throw fail('VALIDATION', [{ path: 'expiresAt', message: '有效期必须晚于当前时间' }]);
    await withOrgTransaction(this.pool, actor, async ({ client }) => {
      if (!(await client.query("SELECT id FROM boss.members WHERE id=$1 AND status='active' AND (id=$2 OR (kind='agent' AND owner_member_id=$2))", [memberId,actor.memberId])).rowCount) throw fail('NOT_FOUND');
    });
    return this.credentials.issue(actor.orgId,actor.memberId,memberId,input.name,expiresAt);
  }

  list(actor: Actor, query: SourcePageQuery) { return this.credentials.list(actor.orgId,actor.memberId,query); }
  async revoke(actor: Actor, id: string) { if (!isUuid(id)) throw fail('NOT_FOUND'); await this.credentials.revoke(actor.orgId,actor.memberId,id); }

  async authenticate(token: unknown): Promise<Actor & { credentialId: string }> {
    const identity = await this.credentials.authenticate(token);
    return withOrgTransaction(this.pool, identity, async ({ client }) => {
      const row = (await client.query<{ department_id: string | null }>(`SELECT m.department_id FROM boss.members m JOIN boss.members issuer ON issuer.org_id=m.org_id AND issuer.id=$2
        WHERE m.id=$1 AND m.status='active' AND issuer.status='active' AND (m.id=issuer.id OR (m.kind='agent' AND m.owner_member_id=issuer.id))`, [identity.memberId,identity.issuedBy])).rows[0];
      if (!row) throw fail('UNAUTHENTICATED');
      return { orgId: identity.orgId, memberId: identity.memberId, departmentId: row.department_id, grants: [], credentialId: identity.id };
    });
  }
}
