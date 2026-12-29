import type { PoolClient } from 'pg';
import { withConnectionTransaction, type ConnectionPool } from '../../database/src/transactions.js';
import { DUMMY_PASSWORD_HASH, hashPassword, verifyPassword } from './password.js';
import { digestToken, isTokenFormat, newToken, sameDigest } from './tokens.js';

export interface AuthSettings {
  /** 绝对有效期，到期必须重新登录（启用 sliding 后每次活跃续期自动顺延此窗口）。 */
  readonly absoluteMs: number;
  /** 空闲超时，超过即失效。 */
  readonly idleMs: number;
  readonly maxFailures: number;
  readonly lockMs: number;
  /** 启用滑动持久会话：活跃访问间隔超过 renewAfterMs 时顺延 expires_at。 */
  readonly sliding?: boolean;
  readonly renewAfterMs?: number;
}

export const DEFAULT_AUTH_SETTINGS: AuthSettings = { absoluteMs: 8 * 3600_000, idleMs: 30 * 60_000, maxFailures: 5, lockMs: 15 * 60_000 };

export interface SessionContext {
  readonly sessionId: string;
  readonly accountId: string;
  readonly orgId: string;
  readonly memberId: string;
  readonly csrfDigest: Buffer;
  readonly expiresAt: Date;
  readonly renewed?: boolean;
}

export type LoginResult =
  | { readonly ok: true; readonly sessionToken: string; readonly csrfToken: string; readonly session: SessionContext }
  | { readonly ok: false };

export type ChangePasswordResult =
  | { readonly ok: true; readonly session?: Extract<LoginResult, { ok: true }> }
  | { readonly ok: false; readonly reason: 'NO_LOCAL_PASSWORD' | 'INVALID_CURRENT_PASSWORD' };

const TOUCH_AFTER_MS = 60_000;
const normalizeEmail = (email: string) => email.trim().toLowerCase();

interface AccountRow {
  id: string;
  org_id: string;
  member_id: string;
  password_hash: string;
  status: string;
  failed_attempts: number;
  locked_until: Date | null;
}

/** 凭据服务：只使用 boss_auth_runtime 连接池，不接触业务表。成员状态与授权由业务侧每次请求重新判定。 */
export class AuthService {
  constructor(
    private readonly pool: ConnectionPool,
    private readonly settings: AuthSettings = DEFAULT_AUTH_SETTINGS,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async login(email: string, password: string): Promise<LoginResult> {
    return withConnectionTransaction(this.pool, async client => {
      const now = this.now();
      const { rows } = await client.query<AccountRow>(
        'SELECT id, org_id, member_id, password_hash, status, failed_attempts, locked_until FROM boss_auth.accounts WHERE lower(email) = $1 FOR UPDATE',
        [normalizeEmail(email)],
      );
      const account = rows[0];
      const usable = account && account.status === 'active' && !(account.locked_until && account.locked_until > now);
      const valid = await verifyPassword(password, usable ? account.password_hash : DUMMY_PASSWORD_HASH);
      if (!account || !usable) return { ok: false };
      if (!valid) {
        const failures = account.failed_attempts + 1;
        const locked = failures >= this.settings.maxFailures;
        await client.query('UPDATE boss_auth.accounts SET failed_attempts = $2, locked_until = $3 WHERE id = $1', [
          account.id, locked ? 0 : failures, locked ? new Date(now.getTime() + this.settings.lockMs) : null,
        ]);
        return { ok: false };
      }
      await client.query('UPDATE boss_auth.accounts SET failed_attempts = 0, locked_until = NULL WHERE id = $1', [account.id]);
      return this.createSession(client,account,now);
    });
  }


  private async createSession(client:PoolClient,account:Pick<AccountRow,'id'|'org_id'|'member_id'>,now:Date):Promise<LoginResult>{
      const sessionToken = newToken();
      const csrfToken = newToken();
      const csrfDigest = digestToken(csrfToken);
      const expiresAt = new Date(now.getTime() + this.settings.absoluteMs);
      const inserted = await client.query<{ id: string }>(
        'INSERT INTO boss_auth.sessions (account_id, token_digest, csrf_digest, created_at, last_seen_at, expires_at) VALUES ($1, $2, $3, $4, $4, $5) RETURNING id',
        [account.id, digestToken(sessionToken), csrfDigest, now, expiresAt],
      );
      return {
        ok: true, sessionToken, csrfToken,
        session: { sessionId: inserted.rows[0]!.id, accountId: account.id, orgId: account.org_id, memberId: account.member_id, csrfDigest, expiresAt },
      };
  }

  /** 仅接受已完成 OIDC 校验的受信服务调用；首次按邮箱绑定既有账号。 */
  async federatedLogin(identity:{orgId:string;issuer:string;subject:string;email:string}):Promise<LoginResult>{
    return withConnectionTransaction(this.pool,async client=>{
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`oidc:${identity.issuer}:${normalizeEmail(identity.email)}`]);
      const binding=(await client.query<{account_id:string}>('SELECT account_id FROM boss_auth.oidc_identities WHERE issuer=$1 AND subject=$2',[identity.issuer,identity.subject])).rows[0];
      const account=(await client.query<AccountRow>(`SELECT * FROM boss_auth.accounts WHERE org_id=$1 AND (($2::uuid IS NOT NULL AND id=$2) OR ($2::uuid IS NULL AND lower(email)=$3)) FOR UPDATE`,[identity.orgId,binding?.account_id??null,normalizeEmail(identity.email)])).rows[0];
      if(!account||account.status!=='active')return{ok:false};
      if(!binding){
        await client.query('INSERT INTO boss_auth.oidc_identities(issuer,subject,account_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[identity.issuer,identity.subject,account.id]);
        const linked=(await client.query<{account_id:string}>('SELECT account_id FROM boss_auth.oidc_identities WHERE issuer=$1 AND subject=$2',[identity.issuer,identity.subject])).rows[0];
        if(linked?.account_id!==account.id)return{ok:false};
      }
      return this.createSession(client,account,this.now());
    });
  }

  async authenticate(token: unknown): Promise<SessionContext | null> {
    if (!isTokenFormat(token)) return null;
    return withConnectionTransaction(this.pool, async client => {
      const now = this.now();
      const { rows } = await client.query<{
        id: string; account_id: string; org_id: string; member_id: string; csrf_digest: Buffer;
        last_seen_at: Date; expires_at: Date; revoked_at: Date | null; status: string;
      }>(
        `SELECT s.id, s.account_id, a.org_id, a.member_id, s.csrf_digest, s.last_seen_at, s.expires_at, s.revoked_at, a.status
           FROM boss_auth.sessions s JOIN boss_auth.accounts a ON a.id = s.account_id
          WHERE s.token_digest = $1`,
        [digestToken(token)],
      );
      const row = rows[0];
      if (!row || row.revoked_at || row.status !== 'active') return null;
      if (row.expires_at <= now || row.last_seen_at.getTime() + this.settings.idleMs <= now.getTime()) {
        await client.query('UPDATE boss_auth.sessions SET revoked_at = $2 WHERE id = $1 AND revoked_at IS NULL', [row.id, now]);
        return null;
      }
      let expiresAt = row.expires_at;
      let renewed = false;
      if (this.settings.sliding) {
        const renewAfterMs = this.settings.renewAfterMs ?? 24 * 3600_000;
        const targetExpiresAt = new Date(now.getTime() + this.settings.absoluteMs);
        if (targetExpiresAt.getTime() - row.expires_at.getTime() >= renewAfterMs) {
          await client.query('UPDATE boss_auth.sessions SET last_seen_at = $2, expires_at = $3 WHERE id = $1 AND revoked_at IS NULL', [row.id, now, targetExpiresAt]);
          expiresAt = targetExpiresAt;
          renewed = true;
        }
      }
      if (!renewed && now.getTime() - row.last_seen_at.getTime() >= TOUCH_AFTER_MS) {
        await client.query('UPDATE boss_auth.sessions SET last_seen_at = $2 WHERE id = $1', [row.id, now]);
      }
      return { sessionId: row.id, accountId: row.account_id, orgId: row.org_id, memberId: row.member_id, csrfDigest: row.csrf_digest, expiresAt, renewed };
    });
  }

  checkCsrf(session: SessionContext, token: unknown): boolean {
    return isTokenFormat(token) && sameDigest(digestToken(token), session.csrfDigest);
  }

  async logout(sessionId: string): Promise<void> {
    await this.pool.connect().then(async client => {
      try {
        await client.query('UPDATE boss_auth.sessions SET revoked_at = $2 WHERE id = $1 AND revoked_at IS NULL', [sessionId, this.now()]);
      } finally {
        client.release();
      }
    });
  }

  async emailTaken(email: string): Promise<boolean> {
    return withConnectionTransaction(this.pool, async client =>
      (await client.query('SELECT 1 FROM boss_auth.accounts WHERE lower(email) = $1', [normalizeEmail(email)])).rowCount === 1);
  }

  /** 校验原密码后修改本人密码，吊销该账号全部旧会话，并按需为当前终端轮换新会话。 */
  async changePassword(
    member: { orgId: string; memberId: string },
    currentPassword: string,
    newPassword: string,
    options: { rotateSession?: boolean } = {},
  ): Promise<ChangePasswordResult> {
    return withConnectionTransaction(this.pool, async client => {
      const now = this.now();
      const { rows } = await client.query<AccountRow>(
        'SELECT id, org_id, member_id, password_hash, status, failed_attempts, locked_until FROM boss_auth.accounts WHERE org_id = $1 AND member_id = $2 FOR UPDATE',
        [member.orgId, member.memberId],
      );
      const account = rows[0];
      if (!account) {
        await verifyPassword(currentPassword, DUMMY_PASSWORD_HASH);
        return { ok: false, reason: 'NO_LOCAL_PASSWORD' };
      }
      const usable = account.status === 'active' && !(account.locked_until && account.locked_until > now);
      const valid = await verifyPassword(currentPassword, usable ? account.password_hash : DUMMY_PASSWORD_HASH);
      if (!usable) return { ok: false, reason: 'INVALID_CURRENT_PASSWORD' };
      if (!valid) {
        const failures = account.failed_attempts + 1;
        const locked = failures >= this.settings.maxFailures;
        await client.query('UPDATE boss_auth.accounts SET failed_attempts = $2, locked_until = $3 WHERE id = $1', [
          account.id, locked ? 0 : failures, locked ? new Date(now.getTime() + this.settings.lockMs) : null,
        ]);
        return { ok: false, reason: 'INVALID_CURRENT_PASSWORD' };
      }
      const hash = await hashPassword(newPassword);
      await client.query(
        'UPDATE boss_auth.accounts SET password_hash = $2, password_changed_at = $3, failed_attempts = 0, locked_until = NULL WHERE id = $1',
        [account.id, hash, now],
      );
      await client.query('UPDATE boss_auth.sessions SET revoked_at = $2 WHERE account_id = $1 AND revoked_at IS NULL', [account.id, now]);
      if (!options.rotateSession) return { ok: true };
      const rotated = await this.createSession(client, account, now);
      if (!rotated.ok) return { ok: true };
      return { ok: true, session: rotated };
    });
  }

  /** 创建或重置账号密码，并吊销该账号的全部会话。邮箱已被其他账号占用时抛出 EMAIL_TAKEN。 */
  async setPassword(member: { orgId: string; memberId: string; email: string }, password: string): Promise<void> {
    const hash = await hashPassword(password);
    await withConnectionTransaction(this.pool, async client => {
      const now = this.now();
      try {
        const { rows } = await client.query<{ id: string }>(
          `INSERT INTO boss_auth.accounts (org_id, member_id, email, password_hash, password_changed_at)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (member_id) DO UPDATE SET password_hash = EXCLUDED.password_hash, password_changed_at = EXCLUDED.password_changed_at,
             failed_attempts = 0, locked_until = NULL
           RETURNING id`,
          [member.orgId, member.memberId, normalizeEmail(member.email), hash, now],
        );
        await client.query('UPDATE boss_auth.sessions SET revoked_at = $2 WHERE account_id = $1 AND revoked_at IS NULL', [rows[0]!.id, now]);
      } catch (error) {
        if ((error as { constraint?: string }).constraint === 'accounts_email_unique') throw new Error('EMAIL_TAKEN');
        throw error;
      }
    });
  }

  /** 停用时同时吊销会话；没有账号的成员不受影响。 */
  async setAccountStatus(memberId: string, status: 'active' | 'disabled'): Promise<void> {
    await withConnectionTransaction(this.pool, async client => {
      const { rows } = await client.query<{ id: string }>('UPDATE boss_auth.accounts SET status = $2 WHERE member_id = $1 RETURNING id', [memberId, status]);
      if (status === 'disabled' && rows[0]) {
        await client.query('UPDATE boss_auth.sessions SET revoked_at = $2 WHERE account_id = $1 AND revoked_at IS NULL', [rows[0].id, this.now()]);
      }
    });
  }

  async accountsFor(memberIds: readonly string[]): Promise<Map<string, { status: 'active' | 'disabled' }>> {
    if (!memberIds.length) return new Map();
    return withConnectionTransaction(this.pool, async client => {
      const { rows } = await client.query<{ member_id: string; status: 'active' | 'disabled' }>(
        'SELECT member_id, status FROM boss_auth.accounts WHERE member_id = ANY($1::uuid[])', [memberIds]);
      return new Map(rows.map(row => [row.member_id, { status: row.status }]));
    });
  }

  /** 仅删除从未登录、无 OIDC 绑定、无令牌/配对码且无会话记录的空账号；存在历史痕迹时返回 false 拒绝删除。 */
  async deleteUnusedAccount(memberId: string): Promise<boolean> {
    return withConnectionTransaction(this.pool, async client => {
      const account = (await client.query<{ id: string }>('SELECT id FROM boss_auth.accounts WHERE member_id = $1 FOR UPDATE', [memberId])).rows[0];
      const authRefs = [
        'SELECT 1 FROM boss_auth.pairing_codes WHERE member_id = $1 LIMIT 1',
        'SELECT 1 FROM boss_auth.personal_tokens WHERE member_id = $1 OR issued_by = $1 LIMIT 1',
        'SELECT 1 FROM boss_auth.admin_cli_tokens WHERE member_id = $1 LIMIT 1',
      ];
      for (const sql of authRefs) {
        if ((await client.query(sql, [memberId])).rowCount) return false;
      }
      if (!account) return true;
      const sessions = (await client.query('SELECT 1 FROM boss_auth.sessions WHERE account_id = $1 LIMIT 1', [account.id])).rowCount;
      if (sessions) return false;
      const oidc = (await client.query('SELECT 1 FROM boss_auth.oidc_identities WHERE account_id = $1 LIMIT 1', [account.id])).rowCount;
      if (oidc) return false;
      await client.query('DELETE FROM boss_auth.accounts WHERE id = $1', [account.id]);
      return true;
    });
  }
}
