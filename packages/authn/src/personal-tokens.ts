import type { Page } from '../../contracts/src/members.js';
import type { PersonalTokenView } from '../../contracts/src/skills.js';
import type { SourcePageQuery } from '../../contracts/src/sources.js';
import { withConnectionTransaction, withOrgTransaction, type ConnectionPool } from '../../database/src/transactions.js';
import { fail } from '../../iam/src/errors.js';
import { digestToken, newToken } from './tokens.js';

interface TokenRow { id: string; org_id: string; member_id: string; issued_by: string; name: string; prefix: string; created_at: Date; expires_at: Date; revoked_at: Date | null }
const columns = 'id,org_id,member_id,issued_by,name,prefix,created_at,expires_at,revoked_at';
const view = (row: TokenRow): PersonalTokenView => ({ id: row.id, name: row.name, memberId: row.member_id, prefix: row.prefix, createdAt: row.created_at.toISOString(), expiresAt: row.expires_at.toISOString(), revokedAt: row.revoked_at?.toISOString() ?? null });

/** 凭据连接池保存摘要，明文仅在创建响应返回。 */
export class PersonalTokenCredentials {
  constructor(private readonly pool: ConnectionPool, private readonly now: () => Date = () => new Date()) {}

  async issue(orgId: string, issuer: string, memberId: string, name: string, expiresAt: string): Promise<PersonalTokenView & { token: string }> {
    const token = 'boss_' + newToken();
    return withOrgTransaction(this.pool, { orgId }, async ({ client }) => {
      const row = (await client.query<TokenRow>(`INSERT INTO boss_auth.personal_tokens (org_id,member_id,issued_by,name,prefix,digest,created_at,expires_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${columns}`, [orgId,memberId,issuer,name,token.slice(0,13),digestToken(token),this.now(),expiresAt])).rows[0]!;
      await client.query("INSERT INTO boss.audit_events (org_id,actor_member_id,action,target_kind,target_id,detail) VALUES ($1,$2,'personal_token.created','member',$3,$4)", [orgId,issuer,memberId,JSON.stringify({ tokenId: row.id })]);
      return { ...view(row), token };
    });
  }

  async list(orgId: string, issuer: string, query: SourcePageQuery): Promise<Page<PersonalTokenView>> {
    const rows = (await withConnectionTransaction(this.pool, client => client.query<TokenRow>(`SELECT ${columns} FROM boss_auth.personal_tokens
      WHERE org_id=$1 AND issued_by=$2 AND ($3::uuid IS NULL OR id>$3) ORDER BY id LIMIT $4`, [orgId,issuer,query.cursor ?? null,query.limit+1]))).rows;
    return { items: rows.slice(0,query.limit).map(view), nextCursor: rows.length>query.limit ? rows[query.limit-1]!.id : null };
  }

  async revoke(orgId: string, issuer: string, id: string): Promise<void> {
    await withOrgTransaction(this.pool, { orgId }, async ({ client }) => {
      const row = (await client.query<{ member_id: string }>('UPDATE boss_auth.personal_tokens SET revoked_at=coalesce(revoked_at,$4) WHERE org_id=$1 AND issued_by=$2 AND id=$3 RETURNING member_id', [orgId,issuer,id,this.now()])).rows[0];
      if (!row) throw fail('NOT_FOUND');
      await client.query("INSERT INTO boss.audit_events (org_id,actor_member_id,action,target_kind,target_id,detail) VALUES ($1,$2,'personal_token.revoked','member',$3,$4)", [orgId,issuer,row.member_id,JSON.stringify({ tokenId: id })]);
    });
  }

  async authenticate(token: unknown): Promise<{ orgId: string; memberId: string; issuedBy: string; id: string }> {
    if (typeof token !== 'string' || !/^boss_[A-Za-z0-9_-]{43}$/.test(token)) throw fail('UNAUTHENTICATED');
    const row = (await withConnectionTransaction(this.pool, client => client.query<TokenRow>(`SELECT ${columns} FROM boss_auth.personal_tokens WHERE digest=$1 AND revoked_at IS NULL AND expires_at>$2`, [digestToken(token),this.now()]))).rows[0];
    if (!row) throw fail('UNAUTHENTICATED');
    return { orgId: row.org_id, memberId: row.member_id, issuedBy: row.issued_by, id: row.id };
  }
}
