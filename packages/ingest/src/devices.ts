import type { Actor } from '../../authz/src/index.js';
import type { DeviceCredentials } from '../../authn/src/devices.js';
import { pairSchema, TOOLS, type Tool, type CollectorDiagnostics } from '../../contracts/src/collector.js';
import { withOrgTransaction, type ConnectionPool } from '../../database/src/transactions.js';
import { fail } from '../../iam/src/errors.js';
import { canManageMembers, dayRange, isUuid, resolveTarget } from './scope.js';

export interface DeviceContext {
  readonly orgId: string;
  readonly memberId: string;
  readonly deviceId: string;
}

export interface DeviceView {
  readonly id: string;
  readonly name: string;
  readonly platform: string;
  readonly pairedAt: string;
  readonly lastSeenAt: string | null;
  readonly lastSyncAt: string | null;
  readonly pendingSessions: number;
  readonly pendingUsageRows: number;
  readonly parseErrors: number;
  readonly lastError: CollectorDiagnostics['lastError'];
  readonly diagnosticsAt: string | null;
}

export interface CollectorStatus {
  readonly privacy: { readonly uploadPrompts: boolean };
  readonly canManagePrivacy: boolean;
  readonly member: { readonly id: string; readonly name: string };
  readonly devices: readonly DeviceView[];
  readonly tools: readonly { readonly tool: Tool; readonly sessionsToday: number; readonly tokensToday: number; readonly lastActivityAt: string | null }[];
}

const TOUCH_AFTER_MS = 60_000;

export class DeviceService {
  constructor(
    private readonly pool: ConnectionPool,
    private readonly credentials: DeviceCredentials,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async reportStatus(device: DeviceContext, status: CollectorDiagnostics): Promise<{ uploadPrompts: boolean }> {
    return withOrgTransaction(this.pool, device, async ({ client }) => {
      const updated = await client.query(`UPDATE boss.devices SET pending_sessions=$3,pending_usage_rows=$4,parse_errors=$5,last_error=$6,diagnostics_at=$7
        WHERE id=$1 AND member_id=$2 AND revoked_at IS NULL RETURNING id`, [device.deviceId, device.memberId, status.pendingSessions, status.pendingUsageRows, status.parseErrors, status.lastError, this.now()]);
      if (!updated.rowCount) throw fail('NOT_FOUND');
      return { uploadPrompts: (await client.query<{ enabled: boolean }>('SELECT upload_prompt_summaries AS enabled FROM boss.orgs WHERE id=$1', [device.orgId])).rows[0]!.enabled };
    });
  }

  async setPrivacy(actor: Actor, uploadPrompts: boolean): Promise<void> {
    if (!canManageMembers(actor)) throw fail('FORBIDDEN');
    await withOrgTransaction(this.pool, actor, async ({ client }) => {
      await client.query('UPDATE boss.orgs SET upload_prompt_summaries=$2 WHERE id=$1', [actor.orgId, uploadPrompts]);
      await client.query("INSERT INTO boss.audit_events(org_id,actor_member_id,action,target_kind,target_id,detail) VALUES($1,$2,'collector.privacy_updated','org',$1,$3)", [actor.orgId, actor.memberId, JSON.stringify({ uploadPrompts })]);
    });
  }

  /** 只能为自己生成配对码：设备令牌只能写入本人数据。 */
  async createPairingCode(actor: Actor): Promise<{ code: string; expiresAt: string }> {
    const result = await this.credentials.createPairingCode(actor.orgId, actor.memberId);
    await withOrgTransaction(this.pool, actor, ({ client }) => client.query(
      "INSERT INTO boss.audit_events (org_id, actor_member_id, action, target_kind, target_id) VALUES ($1, $2, 'device.pairing_code_created', 'member', $2)",
      [actor.orgId, actor.memberId]));
    return { code: result.code, expiresAt: result.expiresAt.toISOString() };
  }

  async pair(input: unknown): Promise<{ deviceId: string; token: string; member: { name: string }; org: { name: string } }> {
    const parsed = pairSchema.safeParse(input);
    if (!parsed.success) throw fail('VALIDATION', parsed.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message })));
    const claim = await this.credentials.claimPairingCode(parsed.data.code);
    if (!claim) throw fail('PAIRING_CODE_INVALID');
    const device = await withOrgTransaction(this.pool, { orgId: claim.orgId }, async ({ client }) => {
      const member = (await client.query<{ name: string }>("SELECT name FROM boss.members WHERE id = $1 AND status = 'active'", [claim.memberId])).rows[0];
      if (!member) throw fail('PAIRING_CODE_INVALID');
      const org = (await client.query<{ name: string }>('SELECT name FROM boss.orgs WHERE id = $1', [claim.orgId])).rows[0]!;
      const { rows } = await client.query<{ id: string }>(
        'INSERT INTO boss.devices (org_id, member_id, name, platform, created_at, last_seen_at) VALUES ($1, $2, $3, $4, $5, $5) RETURNING id',
        [claim.orgId, claim.memberId, parsed.data.name, parsed.data.platform, this.now()],
      );
      await client.query(
        "INSERT INTO boss.audit_events (org_id, actor_member_id, action, target_kind, target_id, detail) VALUES ($1, $2, 'device.paired', 'device', $3, $4)",
        [claim.orgId, claim.memberId, rows[0]!.id, JSON.stringify({ name: parsed.data.name, platform: parsed.data.platform })]);
      return { id: rows[0]!.id, member: member.name, org: org.name };
    });
    const token = await this.credentials.issueToken(claim.orgId, device.id);
    return { deviceId: device.id, token, member: { name: device.member }, org: { name: device.org } };
  }

  /** 每次上报重新判定：令牌有效、设备未吊销、成员在职。 */
  async authenticate(token: unknown): Promise<DeviceContext | null> {
    const credential = await this.credentials.authenticate(token);
    if (!credential) return null;
    return withOrgTransaction(this.pool, { orgId: credential.orgId }, async ({ client }) => {
      const { rows } = await client.query<{ member_id: string; last_seen_at: Date | null }>(
        `SELECT d.member_id, d.last_seen_at FROM boss.devices d JOIN boss.members m ON m.org_id = d.org_id AND m.id = d.member_id
          WHERE d.id = $1 AND d.revoked_at IS NULL AND m.status = 'active'`, [credential.deviceId]);
      const row = rows[0];
      if (!row) return null;
      const now = this.now();
      if (!row.last_seen_at || now.getTime() - row.last_seen_at.getTime() >= TOUCH_AFTER_MS) {
        await client.query('UPDATE boss.devices SET last_seen_at = $2 WHERE id = $1', [credential.deviceId, now]);
      }
      return { orgId: credential.orgId, memberId: row.member_id, deviceId: credential.deviceId };
    });
  }

  /** 本人或系统管理员可吊销；其他能看到该成员的人返回 FORBIDDEN，看不到的返回 NOT_FOUND。 */
  async revoke(actor: Actor, deviceId: string): Promise<void> {
    if (!isUuid(deviceId)) throw fail('NOT_FOUND');
    await withOrgTransaction(this.pool, actor, async ({ client }) => {
      const device = (await client.query<{ member_id: string }>('SELECT member_id FROM boss.devices WHERE id = $1 AND revoked_at IS NULL', [deviceId])).rows[0];
      if (!device) throw fail('NOT_FOUND');
      await resolveTarget(client, actor, device.member_id);
      if (device.member_id !== actor.memberId && !canManageMembers(actor)) throw fail('FORBIDDEN');
      await client.query('UPDATE boss.devices SET revoked_at = $2 WHERE id = $1', [deviceId, this.now()]);
      await client.query("INSERT INTO boss.audit_events (org_id, actor_member_id, action, target_kind, target_id) VALUES ($1, $2, 'device.revoked', 'device', $3)",
        [actor.orgId, actor.memberId, deviceId]);
    });
    await this.credentials.revoke(actor.orgId, deviceId);
  }

  /** “AI 工作台采集”页：设备列表与今日各工具会话、Token。 */
  async collector(actor: Actor, memberId?: string): Promise<CollectorStatus> {
    return withOrgTransaction(this.pool, actor, async ({ client }) => {
      const target = await resolveTarget(client, actor, memberId);
      const org = (await client.query<{ timezone: string; upload_prompt_summaries: boolean }>('SELECT timezone,upload_prompt_summaries FROM boss.orgs WHERE id=$1', [actor.orgId])).rows[0]!;
      const timezone = org.timezone;
      const { to } = dayRange(this.now(), timezone, 1);
      const devices = await client.query<{ id: string; name: string; platform: string; created_at: Date; last_seen_at: Date | null; last_sync_at: Date | null; pending_sessions: number; pending_usage_rows: number; parse_errors: number; last_error: CollectorDiagnostics['lastError']; diagnostics_at: Date | null }>(
        'SELECT id,name,platform,created_at,last_seen_at,last_sync_at,pending_sessions,pending_usage_rows,parse_errors,last_error,diagnostics_at FROM boss.devices WHERE member_id=$1 AND revoked_at IS NULL ORDER BY created_at', [target.id]);
      const today = await client.query<{ tool: Tool; sessions: number; tokens: string }>(
        `SELECT tool, sum(sessions)::int AS sessions, sum(input + output + cache_read + cache_write)::text AS tokens
           FROM (SELECT tool, count(DISTINCT session_id) AS sessions, sum(input) AS input, sum(output) AS output, sum(cache_read) AS cache_read, sum(cache_write) AS cache_write
                   FROM boss.usage_records WHERE member_id = $1 AND (bucket_start AT TIME ZONE $2)::date = $3::date
                    AND bucket_start >= $3::date - interval '1 day' AND bucket_start < $3::date + interval '2 days'
                  GROUP BY tool) t
          GROUP BY tool`, [target.id, timezone, to]);
      const latest = await client.query<{ tool: Tool; at: Date }>('SELECT tool, max(ended_at) AS at FROM boss.ai_sessions WHERE member_id = $1 GROUP BY tool', [target.id]);
      return {
        privacy: { uploadPrompts: org.upload_prompt_summaries }, canManagePrivacy: canManageMembers(actor),
        member: { id: target.id, name: target.name },
        devices: devices.rows.map(row => ({
          id: row.id, name: row.name, platform: row.platform, pairedAt: row.created_at.toISOString(),
          lastSeenAt: row.last_seen_at?.toISOString() ?? null, lastSyncAt: row.last_sync_at?.toISOString() ?? null,
          pendingSessions: row.pending_sessions, pendingUsageRows: row.pending_usage_rows, parseErrors: row.parse_errors, lastError: row.last_error, diagnosticsAt: row.diagnostics_at?.toISOString() ?? null,
        })),
        tools: TOOLS.map(tool => {
          const row = today.rows.find(item => item.tool === tool);
          return { tool, sessionsToday: row?.sessions ?? 0, tokensToday: Number(row?.tokens ?? 0), lastActivityAt: latest.rows.find(item => item.tool === tool)?.at.toISOString() ?? null };
        }),
      };
    }, { isolationLevel: 'repeatable read', readOnly: true });
  }
}
