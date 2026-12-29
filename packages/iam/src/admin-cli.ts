import { randomBytes } from 'node:crypto';
import type { AdminCliTokenCredentials } from '../../authn/src/admin-cli-tokens.js';
import { isSuperAdmin, type Actor } from '../../authz/src/index.js';
import {
  auditListQuerySchema, createAdminCliTokenSchema, deviceAuthApproveSchema, deviceAuthPollSchema, deviceAuthStartSchema,
  type AdminCliScope, type AdminCliTokenView, type AuditEventView,
} from '../../contracts/src/admin-cli.js';
import type { Page } from '../../contracts/src/members.js';
import type { SourcePageQuery } from '../../contracts/src/sources.js';
import { withOrgTransaction, type ConnectionPool } from '../../database/src/transactions.js';
import { isUuid } from '../../ingest/src/scope.js';
import { fail } from './errors.js';
import { loadActiveActor } from './members.js';

export interface DeviceAuthStore {
  put(key: string, value: string, ttlSeconds: number): Promise<void>;
  get(key: string): Promise<string | null>;
  take(key: string): Promise<string | null>;
}

/** 测试或无 Redis 环境用的内存设备码存储。 */
export class MemoryDeviceAuthStore implements DeviceAuthStore {
  private readonly entries = new Map<string, { value: string; expiresAt: number }>();

  async put(key: string, value: string, ttlSeconds: number): Promise<void> {
    this.entries.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
  }

  async get(key: string): Promise<string | null> {
    const entry = this.entries.get(key);
    if (!entry || entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return null;
    }
    return entry.value;
  }

  async take(key: string): Promise<string | null> {
    const value = await this.get(key);
    this.entries.delete(key);
    return value;
  }
}

const USER_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const DEVICE_TTL_SECONDS = 600;

function generateUserCode(): string {
  const bytes = randomBytes(8);
  let out = '';
  for (let i = 0; i < 8; i += 1) {
    if (i === 4) out += '-';
    out += USER_CODE_ALPHABET[bytes[i]! % USER_CODE_ALPHABET.length];
  }
  return out;
}

interface PendingDeviceRecord {
  readonly deviceCode: string;
  readonly userCode: string;
  readonly deviceName: string;
  readonly scopes: readonly AdminCliScope[];
  readonly expiresAt: number;
}

interface ApprovedDeviceRecord {
  readonly status: 'approved';
  readonly id: string;
  readonly token: string;
  readonly prefix: string;
  readonly scopes: readonly AdminCliScope[];
  readonly expiresAt: string | null;
}

export interface AuthenticatedAdminCli {
  readonly actor: Actor;
  readonly credentialId: string;
  readonly scopes: readonly AdminCliScope[];
}

function assertSuperAdminActor(actor: Actor): void {
  // boss-admin CLI 严格限定仅超级管理员（组织级 system_admin）可用，普通员工、部门负责人与纯老板一律拒绝。
  if (!isSuperAdmin(actor)) throw fail('FORBIDDEN');
}

/** 管理员 CLI 令牌签发、设备授权流、令牌鉴权及审计日志查询服务。 */
export class AdminCliService {
  constructor(
    private readonly pool: ConnectionPool,
    private readonly credentials: AdminCliTokenCredentials,
    private readonly store: DeviceAuthStore,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async startDeviceAuth(input: unknown): Promise<{ deviceCode: string; userCode: string; expiresIn: number }> {
    const parsed = deviceAuthStartSchema.safeParse(input);
    if (!parsed.success) throw fail('VALIDATION', parsed.error.issues.map(i => ({ path: i.path.join('.'), message: i.message })));
    const deviceCode = randomBytes(32).toString('base64url');
    const userCode = generateUserCode();
    const record: PendingDeviceRecord = {
      deviceCode,
      userCode,
      deviceName: parsed.data.deviceName,
      scopes: parsed.data.scopes,
      expiresAt: this.now().getTime() + DEVICE_TTL_SECONDS * 1000,
    };
    await this.store.put(`boss:cli:user:${userCode}`, JSON.stringify(record), DEVICE_TTL_SECONDS);
    await this.store.put(`boss:cli:dev:${deviceCode}`, JSON.stringify({ status: 'pending', userCode }), DEVICE_TTL_SECONDS);
    return { deviceCode, userCode, expiresIn: DEVICE_TTL_SECONDS };
  }

  async inspectDeviceAuth(actor: Actor, userCode: string): Promise<{ deviceName: string; scopes: readonly AdminCliScope[] }> {
    const parsed = deviceAuthApproveSchema.safeParse({ userCode: userCode.trim().toUpperCase() });
    if (!parsed.success) throw fail('DEVICE_CODE_INVALID');
    const raw = await this.store.get(`boss:cli:user:${parsed.data.userCode}`);
    if (!raw) throw fail('DEVICE_CODE_INVALID');
    const record = JSON.parse(raw) as PendingDeviceRecord;
    if (record.expiresAt <= this.now().getTime()) throw fail('DEVICE_CODE_INVALID');
    assertSuperAdminActor(actor);
    return { deviceName: record.deviceName, scopes: record.scopes };
  }

  async approveDeviceAuth(actor: Actor, input: unknown): Promise<void> {
    const parsed = deviceAuthApproveSchema.safeParse(input);
    if (!parsed.success) throw fail('DEVICE_CODE_INVALID');
    const preview = await this.store.get(`boss:cli:user:${parsed.data.userCode}`);
    if (!preview) throw fail('DEVICE_CODE_INVALID');
    const peek = JSON.parse(preview) as PendingDeviceRecord;
    if (peek.expiresAt <= this.now().getTime()) throw fail('DEVICE_CODE_INVALID');
    assertSuperAdminActor(actor);
    const raw = await this.store.take(`boss:cli:user:${parsed.data.userCode}`);
    if (!raw) throw fail('DEVICE_CODE_INVALID');
    const record = JSON.parse(raw) as PendingDeviceRecord;
    if (record.expiresAt <= this.now().getTime()) throw fail('DEVICE_CODE_INVALID');
    const expiresAt = parsed.data.expiresInDays != null
      ? new Date(this.now().getTime() + parsed.data.expiresInDays * 86_400_000).toISOString()
      : null;
    const issued = await this.credentials.issue(actor.orgId, actor.memberId, record.deviceName, record.scopes, expiresAt);
    await withOrgTransaction(this.pool, actor, ({ client }) => client.query(
      "INSERT INTO boss.audit_events (org_id, actor_member_id, action, target_kind, target_id, detail) VALUES ($1, $2, 'admin_cli_token.created', 'member', $2, $3)",
      [actor.orgId, actor.memberId, JSON.stringify({ tokenId: issued.id, name: issued.name, scopes: issued.scopes, via: 'device_auth' })],
    ));
    const approved: ApprovedDeviceRecord = {
      status: 'approved',
      id: issued.id,
      token: issued.token,
      prefix: issued.prefix,
      scopes: issued.scopes,
      expiresAt: issued.expiresAt,
    };
    await this.store.put(`boss:cli:dev:${record.deviceCode}`, JSON.stringify(approved), 120);
  }

  async pollDeviceAuth(input: unknown): Promise<{ status: 'pending' } | ApprovedDeviceRecord> {
    const parsed = deviceAuthPollSchema.safeParse(input);
    if (!parsed.success) throw fail('DEVICE_CODE_INVALID');
    const raw = await this.store.get(`boss:cli:dev:${parsed.data.deviceCode}`);
    if (!raw) throw fail('DEVICE_CODE_INVALID');
    const state = JSON.parse(raw) as { status: 'pending' } | ApprovedDeviceRecord;
    if (state.status === 'pending') return { status: 'pending' };
    const consumed = await this.store.take(`boss:cli:dev:${parsed.data.deviceCode}`);
    if (!consumed) throw fail('DEVICE_CODE_INVALID');
    return JSON.parse(consumed) as ApprovedDeviceRecord;
  }

  async issueToken(actor: Actor, input: unknown): Promise<AdminCliTokenView & { token: string }> {
    const parsed = createAdminCliTokenSchema.safeParse(input);
    if (!parsed.success) throw fail('VALIDATION', parsed.error.issues.map(i => ({ path: i.path.join('.'), message: i.message })));
    assertSuperAdminActor(actor);
    const nowMs = this.now().getTime();
    const expiresAt = parsed.data.expiresAt ?? null;
    if (expiresAt !== null && Date.parse(expiresAt) <= nowMs) {
      throw fail('VALIDATION', [{ path: 'expiresAt', message: '有效期必须晚于当前时间' }]);
    }
    const issued = await this.credentials.issue(actor.orgId, actor.memberId, parsed.data.name, parsed.data.scopes, expiresAt);
    await withOrgTransaction(this.pool, actor, ({ client }) => client.query(
      "INSERT INTO boss.audit_events (org_id, actor_member_id, action, target_kind, target_id, detail) VALUES ($1, $2, 'admin_cli_token.created', 'member', $2, $3)",
      [actor.orgId, actor.memberId, JSON.stringify({ tokenId: issued.id, name: issued.name, scopes: issued.scopes, via: 'direct' })],
    ));
    return issued;
  }

  async listTokens(actor: Actor, query: SourcePageQuery, options: { orgWide?: boolean } = {}): Promise<Page<AdminCliTokenView>> {
    if (!isSuperAdmin(actor)) throw fail('FORBIDDEN');
    const allowOrgWide = options.orgWide !== false;
    return this.credentials.list(actor.orgId, allowOrgWide ? null : actor.memberId, query);
  }

  async revokeToken(actor: Actor, id: string, options: { orgWide?: boolean } = {}): Promise<void> {
    if (!isSuperAdmin(actor)) throw fail('FORBIDDEN');
    if (!isUuid(id)) throw fail('NOT_FOUND');
    const allowOrgWide = options.orgWide !== false;
    const revoked = await this.credentials.revoke(actor.orgId, allowOrgWide ? null : actor.memberId, id);
    if (!revoked) throw fail('NOT_FOUND');
    await withOrgTransaction(this.pool, actor, ({ client }) => client.query(
      "INSERT INTO boss.audit_events (org_id, actor_member_id, action, target_kind, target_id, detail) VALUES ($1, $2, 'admin_cli_token.revoked', 'member', $3, $4)",
      [actor.orgId, actor.memberId, revoked.memberId, JSON.stringify({ tokenId: id })],
    ));
  }

  async authenticate(token: unknown): Promise<AuthenticatedAdminCli> {
    const identity = await this.credentials.authenticate(token);
    const actor = await loadActiveActor(this.pool, identity.orgId, identity.memberId);
    if (!actor) throw fail('UNAUTHENTICATED');
    // 每次请求按实时角色复验超级管理员资格：若管理员已被降权，已签发 CLI 令牌立即失效。
    if (!isSuperAdmin(actor) || !identity.scopes.length) throw fail('UNAUTHENTICATED');
    return { actor, credentialId: identity.id, scopes: identity.scopes };
  }

  async listAuditEvents(actor: Actor, rawQuery: unknown): Promise<Page<AuditEventView>> {
    if (!isSuperAdmin(actor)) throw fail('FORBIDDEN');
    const parsed = auditListQuerySchema.safeParse(rawQuery);
    if (!parsed.success) throw fail('VALIDATION', parsed.error.issues.map(i => ({ path: i.path.join('.'), message: i.message })));
    const { action, actorMemberId, limit, cursor } = parsed.data;
    let cursorParts: [string, string] | null = null;
    if (cursor) {
      try {
        const decoded: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
        if (Array.isArray(decoded) && decoded.length === 2 && typeof decoded[0] === 'string' && !Number.isNaN(Date.parse(decoded[0])) && typeof decoded[1] === 'string' && isUuid(decoded[1])) {
          cursorParts = [decoded[0], decoded[1]];
        } else {
          throw new Error('bad');
        }
      } catch {
        throw fail('VALIDATION', [{ path: 'cursor', message: 'INVALID_CURSOR' }]);
      }
    }
    const params: unknown[] = [];
    const where: string[] = ['TRUE'];
    if (action) { params.push(action); where.push(`e.action = $${params.length}`); }
    if (actorMemberId) { params.push(actorMemberId); where.push(`e.actor_member_id = $${params.length}`); }
    if (cursorParts) {
      params.push(cursorParts[0], cursorParts[1]);
      where.push(`(e.occurred_at, e.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
    }
    params.push(limit + 1);
    const rows = await withOrgTransaction(this.pool, actor, async ({ client }) => (await client.query<{
      id: string; action: string; target_kind: string; target_id: string | null;
      actor_member_id: string | null; actor_name: string | null; detail: Record<string, unknown>;
      occurred_at: string;
    }>(
      `SELECT e.id, e.action, e.target_kind, e.target_id, e.actor_member_id, m.name AS actor_name, e.detail,
              to_char(e.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS occurred_at
         FROM boss.audit_events e
         LEFT JOIN boss.members m ON m.org_id = e.org_id AND m.id = e.actor_member_id
        WHERE ${where.join(' AND ')}
        ORDER BY e.occurred_at DESC, e.id DESC
        LIMIT $${params.length}`,
      params,
    )).rows, { isolationLevel: 'read committed', readOnly: true });
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page.map(row => ({
        id: row.id,
        action: row.action,
        targetKind: row.target_kind,
        targetId: row.target_id,
        actor: row.actor_member_id ? { id: row.actor_member_id, name: row.actor_name ?? '已删除成员' } : null,
        detail: row.detail ?? {},
        occurredAt: row.occurred_at,
      })),
      nextCursor: rows.length > limit && last ? Buffer.from(JSON.stringify([last.occurred_at, last.id])).toString('base64url') : null,
    };
  }
}
