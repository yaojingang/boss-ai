import type { AdminCliScope, AdminCliTokenView } from '../../contracts/src/admin-cli.js';
import type { Page } from '../../contracts/src/members.js';
import type { SourcePageQuery } from '../../contracts/src/sources.js';
import { withConnectionTransaction, type ConnectionPool } from '../../database/src/transactions.js';
import { fail } from '../../iam/src/errors.js';
import { digestToken, newToken } from './tokens.js';

interface AdminCliTokenRow {
  id: string;
  org_id: string;
  member_id: string;
  name: string;
  prefix: string;
  scopes: AdminCliScope[];
  created_at: Date;
  expires_at: Date | null;
  last_used_at: Date | null;
  revoked_at: Date | null;
}

const COLUMNS = 'id, org_id, member_id, name, prefix, scopes, created_at, expires_at, last_used_at, revoked_at';
const TOUCH_AFTER_MS = 60_000;

const toView = (row: AdminCliTokenRow): AdminCliTokenView => ({
  id: row.id,
  name: row.name,
  memberId: row.member_id,
  prefix: row.prefix,
  scopes: row.scopes,
  createdAt: row.created_at.toISOString(),
  expiresAt: row.expires_at?.toISOString() ?? null,
  lastUsedAt: row.last_used_at?.toISOString() ?? null,
  revokedAt: row.revoked_at?.toISOString() ?? null,
});

export const ADMIN_CLI_TOKEN_REGEX = /^boss_adm_[A-Za-z0-9_-]{43}$/;

/** 管理员 CLI 令牌凭据存储：仅通过 boss_auth_runtime 连接池访问 boss_auth.admin_cli_tokens。 */
export class AdminCliTokenCredentials {
  constructor(private readonly pool: ConnectionPool, private readonly now: () => Date = () => new Date()) {}

  async issue(
    orgId: string,
    memberId: string,
    name: string,
    scopes: readonly AdminCliScope[],
    expiresAt: string | null,
  ): Promise<AdminCliTokenView & { token: string }> {
    const token = `boss_adm_${newToken()}`;
    const prefix = token.slice(0, 16);
    const createdAt = this.now();
    const row = await withConnectionTransaction(this.pool, async client =>
      (await client.query<AdminCliTokenRow>(
        `INSERT INTO boss_auth.admin_cli_tokens (org_id, member_id, name, prefix, digest, scopes, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6::text[], $7, $8) RETURNING ${COLUMNS}`,
        [orgId, memberId, name, prefix, digestToken(token), [...scopes], createdAt, expiresAt],
      )).rows[0]!);
    return { ...toView(row), token };
  }

  async list(orgId: string, memberId: string | null, query: SourcePageQuery): Promise<Page<AdminCliTokenView>> {
    const rows = (await withConnectionTransaction(this.pool, client => client.query<AdminCliTokenRow>(
      `SELECT ${COLUMNS} FROM boss_auth.admin_cli_tokens
        WHERE org_id = $1 AND ($2::uuid IS NULL OR member_id = $2) AND ($3::uuid IS NULL OR id > $3)
        ORDER BY id LIMIT $4`,
      [orgId, memberId, query.cursor ?? null, query.limit + 1],
    ))).rows;
    return {
      items: rows.slice(0, query.limit).map(toView),
      nextCursor: rows.length > query.limit ? rows[query.limit - 1]!.id : null,
    };
  }

  async revoke(orgId: string, memberId: string | null, id: string): Promise<{ memberId: string } | null> {
    const row = (await withConnectionTransaction(this.pool, client => client.query<{ member_id: string }>(
      `UPDATE boss_auth.admin_cli_tokens SET revoked_at = coalesce(revoked_at, $4)
        WHERE org_id = $1 AND id = $2 AND ($3::uuid IS NULL OR member_id = $3)
        RETURNING member_id`,
      [orgId, id, memberId, this.now()],
    ))).rows[0];
    return row ? { memberId: row.member_id } : null;
  }

  async revokeAllForMember(memberId: string, exceptId?: string): Promise<void> {
    await withConnectionTransaction(this.pool, client => client.query(
      'UPDATE boss_auth.admin_cli_tokens SET revoked_at = $2 WHERE member_id = $1 AND revoked_at IS NULL AND ($3::uuid IS NULL OR id <> $3)',
      [memberId, this.now(), exceptId ?? null],
    ));
  }

  async authenticate(token: unknown): Promise<{ id: string; orgId: string; memberId: string; scopes: readonly AdminCliScope[] }> {
    if (typeof token !== 'string' || !ADMIN_CLI_TOKEN_REGEX.test(token)) throw fail('UNAUTHENTICATED');
    const now = this.now();
    const row = await withConnectionTransaction(this.pool, async client => {
      const found = (await client.query<AdminCliTokenRow>(
        `SELECT ${COLUMNS} FROM boss_auth.admin_cli_tokens WHERE digest = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $2)`,
        [digestToken(token), now],
      )).rows[0];
      if (!found) return null;
      if (!found.last_used_at || now.getTime() - found.last_used_at.getTime() >= TOUCH_AFTER_MS) {
        await client.query('UPDATE boss_auth.admin_cli_tokens SET last_used_at = $2 WHERE id = $1', [found.id, now]);
      }
      return found;
    });
    if (!row) throw fail('UNAUTHENTICATED');
    return { id: row.id, orgId: row.org_id, memberId: row.member_id, scopes: row.scopes };
  }
}
