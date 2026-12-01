import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { ApiKeyCredentials, ApiKeyIdentity } from '../../authn/src/api-keys.js';
import { reachFor, type Actor } from '../../authz/src/index.js';
import type { ActivityEventInput, ApiKeyInput, SourceInput, SourcePageQuery, SourcesPage, SourceView } from '../../contracts/src/sources.js';
import { withOrgTransaction, type ConnectionPool, type OrgTransaction } from '../../database/src/transactions.js';
import { fail } from '../../iam/src/errors.js';
import { isUuid } from './scope.js';
import type { GitProvider } from '../../contracts/src/evidence.js';
import type { GitWebhookRegistry } from './git-protocol.js';
import { redactSummary } from '../../contracts/src/collector.js';
import type { UsageWorkPort } from './system-usage.js';

interface SourceRow { id: string; name: string; kind: 'system' | 'git'; status: 'active' | 'disabled'; last_seen_at: Date | null; events: number; provider?: GitProvider; repository?: string; project?: string }
const view = (row: SourceRow, orgId: string, registry: GitWebhookRegistry): SourceView => ({ id: row.id, name: row.name, kind: row.kind, status: row.status, lastSeenAt: row.last_seen_at?.toISOString() ?? null, events: Number(row.events),
  ...(row.kind === 'git' ? { git: { provider: row.provider!, repository: row.repository!, project: row.project!, configured: registry.get(row.id)?.orgId === orgId, orgId } } : {}),
});
const manage = (actor: Actor) => { if (reachFor(actor, 'boss.sources.manage').kind !== 'org') throw fail('FORBIDDEN'); };
async function requireSource(client: PoolClient, id: string): Promise<void> {
  if (!isUuid(id) || !(await client.query('SELECT id FROM boss.sources WHERE id = $1 AND kind = $2', [id, 'system'])).rowCount) throw fail('NOT_FOUND');
}
async function audit(client: PoolClient, actor: Actor, action: string, target: string, detail: Record<string, unknown> = {}): Promise<void> {
  await client.query("INSERT INTO boss.audit_events (org_id, actor_member_id, action, target_kind, target_id, detail) VALUES ($1, $2, $3, 'source', $4, $5)", [actor.orgId, actor.memberId, action, target, JSON.stringify(detail)]);
}

/** 系统接入：管理动作限定组织管理员，机器写入只信任已验证密钥的组织与成员白名单。 */
export class SourceService {
  constructor(private readonly pool: ConnectionPool, private readonly credentials: ApiKeyCredentials, private readonly now: () => Date = () => new Date(), private readonly registry: GitWebhookRegistry = new Map(), private readonly work?: UsageWorkPort) {}

  readonly integrationSource=integrationSource;
  readonly touchIntegration=touchIntegration;

  async list(actor: Actor, query: SourcePageQuery): Promise<SourcesPage> {
    manage(actor);
    return withOrgTransaction(this.pool, actor, async ({ client }) => {
      const { rows } = await client.query<SourceRow>(
        `SELECT s.*, g.provider, g.repository, g.project, CASE WHEN s.kind='git' THEN (SELECT count(*) FROM boss.git_deliveries d WHERE d.source_id=s.id)::int ELSE (SELECT count(*) FROM boss.activity_events e WHERE e.source_id=s.id)::int END AS events
         FROM boss.sources s LEFT JOIN boss.git_sources g ON g.org_id=s.org_id AND g.source_id=s.id WHERE s.kind IN ('system','git') AND ($1::uuid IS NULL OR s.id > $1) ORDER BY s.id LIMIT $2`, [query.cursor ?? null, query.limit + 1]);
      return { items: rows.slice(0, query.limit).map(row => view(row, actor.orgId, this.registry)), nextCursor: rows.length > query.limit ? rows[query.limit - 1]!.id : null };
    });
  }

  async create(actor: Actor, input: SourceInput): Promise<SourceView> {
    manage(actor);
    return withOrgTransaction(this.pool, actor, async ({ client }) => {
      const { rows } = await client.query<SourceRow>('INSERT INTO boss.sources (org_id, kind, name) VALUES ($1, $2, $3) RETURNING *, 0 AS events', [actor.orgId, input.kind, input.name]);
      const row = rows[0]!;
      if (input.kind === 'git') {
        const inserted = await client.query('INSERT INTO boss.git_sources (org_id,source_id,provider,repository,project) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (org_id,provider,repository) DO NOTHING RETURNING source_id', [actor.orgId,row.id,input.provider,input.repository,input.project]);
        if (!inserted.rowCount) throw fail('SOURCE_CONFLICT');
        Object.assign(row,{provider:input.provider,repository:input.repository,project:input.project});
      }
      await audit(client, actor, 'source.created', row.id);
      return view(row, actor.orgId, this.registry);
    });
  }

  async keys(actor: Actor, sourceId: string, query: SourcePageQuery) {
    manage(actor);
    await withOrgTransaction(this.pool, actor, ({ client }) => requireSource(client, sourceId));
    return this.credentials.list(actor.orgId, sourceId, query);
  }

  async issueKey(actor: Actor, sourceId: string, input: ApiKeyInput) {
    manage(actor);
    if (input.expiresAt && Date.parse(input.expiresAt) <= this.now().getTime()) throw fail('VALIDATION', [{ path: 'expiresAt', message: '有效期必须晚于当前时间' }]);
    await withOrgTransaction(this.pool, actor, async ({ client }) => {
      await requireSource(client, sourceId);
      const ids = [...new Set(input.allowedMemberIds)];
      const members = await client.query("SELECT id FROM boss.members WHERE id = ANY($1::uuid[]) AND status = 'active'", [ids]);
      if (members.rowCount !== ids.length) throw fail('NOT_FOUND');
    });
    return this.credentials.issue(actor.orgId, sourceId, input, actor.memberId);
  }

  async revokeKey(actor: Actor, id: string): Promise<void> {
    manage(actor);
    if (!isUuid(id)) throw fail('NOT_FOUND');
    const key = await this.credentials.find(actor.orgId, id);
    if (!key) throw fail('NOT_FOUND');
    await withOrgTransaction(this.pool, actor, ({ client }) => requireSource(client, key.sourceId));
    await this.credentials.revoke(actor.orgId, id, actor.memberId);
  }

  async authenticate(token: unknown): Promise<ApiKeyIdentity> {
    const identity = await this.credentials.authenticate(token);
    await withOrgTransaction(this.pool, identity, async ({ client }) => {
      if (!(await client.query("SELECT id FROM boss.sources WHERE id = $1 AND kind = 'system' AND status = 'active'", [identity.sourceId])).rowCount) throw fail('UNAUTHENTICATED');
    });
    return identity;
  }

  async record(identity: ApiKeyIdentity, input: ActivityEventInput, idempotencyKey: string): Promise<{ id: string; status: 'accepted' | 'duplicate' }> {
    if (!identity.scopes.includes('events:write') && !identity.scopes.includes(`events:${input.action}`)) throw fail('FORBIDDEN');
    return withOrgTransaction(this.pool, identity, async ({ client }) => {
      const member = (await client.query<{ id: string }>("SELECT id FROM boss.members WHERE lower(email) = lower($1) AND status = 'active'", [input.member])).rows[0];
      if (!member || !identity.allowedMemberIds.includes(member.id)) throw fail('NOT_FOUND');
      const date = (await client.query<{ date: string }>("SELECT to_char($1::timestamptz AT TIME ZONE timezone,'YYYY-MM-DD') AS date FROM boss.orgs WHERE id=$2", [input.occurred_at, identity.orgId])).rows[0]!.date;
      await this.work?.lock(client, member.id, date);
      const hash = createHash('sha256').update(JSON.stringify([member.id, new Date(input.occurred_at).toISOString(), input.action, input.title, input.project, input.artifact_url ?? null])).digest('hex');
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO boss.activity_events (org_id, source_id, member_id, action, title, project, occurred_at, payload, idempotency_key, request_hash)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (org_id, source_id, idempotency_key) DO NOTHING RETURNING id`,
        [identity.orgId, identity.sourceId, member.id, input.action, redactSummary(input.title) ?? '活动事件', input.project, input.occurred_at, JSON.stringify(input.artifact_url ? { artifact_url: (() => { const url = new URL(input.artifact_url); url.search = ''; url.hash = ''; return url.toString(); })() } : {}), idempotencyKey, hash]);
      const fresh = inserted.rows[0];
      if (!fresh) {
        const existing = (await client.query<{ id: string; request_hash: string }>('SELECT id, request_hash FROM boss.activity_events WHERE source_id = $1 AND idempotency_key = $2', [identity.sourceId, idempotencyKey])).rows[0]!;
        if (existing.request_hash !== hash) throw fail('IDEMPOTENCY_CONFLICT');
        return { id: existing.id, status: 'duplicate' };
      }
      await client.query('UPDATE boss.sources SET last_seen_at = GREATEST(last_seen_at, $2) WHERE id = $1', [identity.sourceId, this.now()]);
      await this.work?.request(client, identity.orgId, member.id, date);
      return { id: fresh.id, status: 'accepted' };
    });
  }
}

export interface GitSource { readonly id: string; readonly provider: GitProvider; readonly repository: string; readonly project: string; readonly status: 'active' | 'disabled' }
/** 复用当前已验证组织事务读取 Git 源，不接受载荷中的组织字段。 */
export async function readGitSource(client: PoolClient, id: string): Promise<GitSource> {
  if (!isUuid(id)) throw fail('NOT_FOUND');
  const row = (await client.query<GitSource>(`SELECT s.id,s.status,g.provider,g.repository,g.project FROM boss.sources s JOIN boss.git_sources g ON g.org_id=s.org_id AND g.source_id=s.id WHERE s.id=$1 AND s.kind='git'`,[id])).rows[0];
  if (!row) throw fail('NOT_FOUND');
  return row;
}

  /** 配置声明的猎看源仅由服务端登记，停用状态保持有效。 */
export async function integrationSource(tx:OrgTransaction,id:string,name:string):Promise<void>{
    await tx.client.query("INSERT INTO boss.sources(id,org_id,kind,name) VALUES($1,$2,'liekan_gateway',$3) ON CONFLICT(id) DO NOTHING",[id,tx.orgId,name]);
    if(!(await tx.client.query("SELECT id FROM boss.sources WHERE id=$1 AND kind='liekan_gateway' AND status='active'",[id])).rowCount)throw fail('NOT_FOUND');
  }
export async function touchIntegration(tx:OrgTransaction,id:string,at:Date):Promise<void>{
    await tx.client.query('UPDATE boss.sources SET last_seen_at=GREATEST(last_seen_at,$2) WHERE id=$1',[id,at]);
  }
