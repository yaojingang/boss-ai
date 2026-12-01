import type { ApiKeyInput, ApiKeysPage, ApiKeyView, SourcePageQuery } from '../../contracts/src/sources.js';
import { withConnectionTransaction, withOrgTransaction, type ConnectionPool } from '../../database/src/transactions.js';
import { fail } from '../../iam/src/errors.js';
import { digestToken, newToken } from './tokens.js';

interface KeyRow {
  id: string; org_id: string; source_id: string; prefix: string; scopes: string[]; allowed_member_ids: string[];
  expires_at: Date | null; revoked_at: Date | null; created_at: Date;
}
const columns = 'id, org_id, source_id, prefix, scopes, allowed_member_ids, expires_at, revoked_at, created_at';
const view = (row: KeyRow): ApiKeyView => ({ id: row.id, prefix: row.prefix, scopes: row.scopes, allowedMemberIds: row.allowed_member_ids,
  expiresAt: row.expires_at?.toISOString() ?? null, revokedAt: row.revoked_at?.toISOString() ?? null, createdAt: row.created_at.toISOString() });
export interface ApiKeyIdentity {
  readonly id: string; readonly orgId: string; readonly sourceId: string; readonly scopes: readonly string[]; readonly allowedMemberIds: readonly string[];
}

/** 只有凭据池访问 API Key；业务模块获得权限元数据，明文仅在创建时返回。 */
export class ApiKeyCredentials {
  constructor(private readonly pool: ConnectionPool, private readonly now: () => Date = () => new Date()) {}

  async issue(orgId: string, sourceId: string, input: ApiKeyInput, actorId: string): Promise<ApiKeyView & { token: string }> {
    const token = `boss_${newToken()}`;
    return withOrgTransaction(this.pool, { orgId }, async ({ client }) => {
      const { rows } = await client.query<KeyRow>(
        `INSERT INTO boss_auth.api_keys (org_id, source_id, prefix, digest, scopes, allowed_member_ids, expires_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING ${columns}`,
        [orgId, sourceId, token.slice(0, 13), digestToken(token), [...new Set(input.scopes)], [...new Set(input.allowedMemberIds)], input.expiresAt ?? null, this.now()]);
      const metadata = view(rows[0]!);
      await client.query("INSERT INTO boss.audit_events (org_id, actor_member_id, action, target_kind, target_id, detail) VALUES ($1, $2, 'source.key.created', 'source', $3, $4)",
        [orgId, actorId, sourceId, JSON.stringify({ keyId: metadata.id, scopes: metadata.scopes, allowedMemberIds: metadata.allowedMemberIds })]);
      return { ...metadata, token };
    });
  }

  async list(orgId: string, sourceId: string, query: SourcePageQuery): Promise<ApiKeysPage> {
    const { rows } = await withConnectionTransaction(this.pool, client => client.query<KeyRow>(
      `SELECT ${columns} FROM boss_auth.api_keys WHERE org_id = $1 AND source_id = $2 AND ($3::uuid IS NULL OR id > $3) ORDER BY id LIMIT $4`,
      [orgId, sourceId, query.cursor ?? null, query.limit + 1]));
    return { items: rows.slice(0, query.limit).map(view), nextCursor: rows.length > query.limit ? rows[query.limit - 1]!.id : null };
  }

  async find(orgId: string, id: string): Promise<{ sourceId: string } | null> {
    const { rows } = await withConnectionTransaction(this.pool, client => client.query<{ source_id: string }>(
      'SELECT source_id FROM boss_auth.api_keys WHERE org_id = $1 AND id = $2', [orgId, id]));
    return rows[0] ? { sourceId: rows[0].source_id } : null;
  }

  async revoke(orgId: string, id: string, actorId: string): Promise<void> {
    await withOrgTransaction(this.pool, { orgId }, async ({ client }) => {
      const { rows } = await client.query<{ source_id: string }>(
        'UPDATE boss_auth.api_keys SET revoked_at = $3 WHERE org_id = $1 AND id = $2 AND revoked_at IS NULL RETURNING source_id', [orgId, id, this.now()]);
      if (rows[0]) await client.query("INSERT INTO boss.audit_events (org_id, actor_member_id, action, target_kind, target_id, detail) VALUES ($1, $2, 'source.key.revoked', 'source', $3, $4)",
        [orgId, actorId, rows[0].source_id, JSON.stringify({ keyId: id })]);
    });
  }

  async authenticate(token: unknown): Promise<ApiKeyIdentity> {
    if (typeof token !== 'string' || !/^boss_[A-Za-z0-9_-]{43}$/.test(token)) throw fail('UNAUTHENTICATED');
    const { rows } = await withConnectionTransaction(this.pool, client => client.query<KeyRow>(
      `SELECT ${columns} FROM boss_auth.api_keys WHERE digest = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $2)`, [digestToken(token), this.now()]));
    const row = rows[0];
    if (!row) throw fail('UNAUTHENTICATED');
    return { id: row.id, orgId: row.org_id, sourceId: row.source_id, scopes: row.scopes, allowedMemberIds: row.allowed_member_ids };
  }
}
