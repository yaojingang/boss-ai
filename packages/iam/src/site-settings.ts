import type { PoolClient } from 'pg';
import { reachFor, type Actor } from '../../authz/src/index.js';
import { normalizeAdminPath, updateSiteSettingsSchema, type SiteSettingsView } from '../../contracts/src/site.js';
import { withConnectionTransaction, withOrgTransaction, type ConnectionPool } from '../../database/src/transactions.js';
import { fail } from './errors.js';

export interface SiteSettingsOptions {
  readonly defaultAdminPath?: string;
  readonly locked?: boolean;
  readonly cacheTtlMs?: number;
  readonly now?: () => Date;
}

/** 站点管理后台路径配置：写操作走 RLS + system_admin + 审计；读路径支持短缓存供入口、OIDC 与推送复用。 */
export class SiteSettingsService {
  readonly defaultAdminPath: string;
  readonly locked: boolean;
  private readonly cacheTtlMs: number;
  private readonly now: () => Date;
  private cached: { path: string; until: number } | null = null;

  constructor(private readonly pool: ConnectionPool, options: SiteSettingsOptions = {}) {
    const normalized = normalizeAdminPath(options.defaultAdminPath ?? '/');
    if (!normalized) throw new Error('Invalid defaultAdminPath');
    this.defaultAdminPath = normalized;
    this.locked = Boolean(options.locked);
    this.cacheTtlMs = options.cacheTtlMs ?? 5_000;
    this.now = options.now ?? (() => new Date());
  }

  /** 读取当前生效的后台访问路径（供未登录入口、OIDC 重定向与推送链接使用）。 */
  async getAdminPath(): Promise<string> {
    if (this.locked) return this.defaultAdminPath;
    const current = this.now().getTime();
    if (this.cached && current < this.cached.until) return this.cached.path;
    const row = await withConnectionTransaction(this.pool, async client =>
      (await client.query<{ path: string | null }>('SELECT boss_meta.site_admin_path() AS path')).rows[0]);
    const path = row?.path && normalizeAdminPath(row.path) ? normalizeAdminPath(row.path)! : this.defaultAdminPath;
    this.cached = { path, until: current + this.cacheTtlMs };
    return path;
  }

  /** 在已有组织事务连接内读取该组织的后台路径，避免在严格超时回调内嵌套占用第二个连接。 */
  async getAdminPathForClient(client: PoolClient, orgId: string): Promise<string> {
    if (this.locked) return this.defaultAdminPath;
    const row = (await client.query<{ admin_path: string }>('SELECT admin_path FROM boss.site_settings WHERE org_id = $1', [orgId])).rows[0];
    const normalized = row?.admin_path ? normalizeAdminPath(row.admin_path) : null;
    return normalized ?? this.defaultAdminPath;
  }

  async read(actor: Actor): Promise<SiteSettingsView> {
    if (reachFor(actor, 'boss.members.manage').kind !== 'org') throw fail('FORBIDDEN');
    if (this.locked) return { adminPath: this.defaultAdminPath, locked: true };
    const row = await withOrgTransaction(this.pool, actor, async ({ client }) =>
      (await client.query<{ admin_path: string }>('SELECT admin_path FROM boss.site_settings WHERE org_id = $1', [actor.orgId])).rows[0],
    { isolationLevel: 'read committed', readOnly: true });
    return { adminPath: row?.admin_path ?? this.defaultAdminPath, locked: false };
  }

  async update(actor: Actor, input: unknown): Promise<SiteSettingsView> {
    if (reachFor(actor, 'boss.members.manage').kind !== 'org') throw fail('FORBIDDEN');
    if (this.locked) throw fail('SITE_PATH_LOCKED');
    const parsed = updateSiteSettingsSchema.safeParse(input);
    if (!parsed.success) throw fail('VALIDATION', parsed.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message })));
    const nextPath = parsed.data.adminPath;
    await withOrgTransaction(this.pool, actor, async ({ client }) => {
      const previous = (await client.query<{ admin_path: string }>('SELECT admin_path FROM boss.site_settings WHERE org_id = $1 FOR UPDATE', [actor.orgId])).rows[0]?.admin_path ?? this.defaultAdminPath;
      await client.query(
        `INSERT INTO boss.site_settings (org_id, admin_path, updated_by, updated_at)
         VALUES ($1, $2, $3, now())
         ON CONFLICT (org_id) DO UPDATE SET admin_path = EXCLUDED.admin_path, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`,
        [actor.orgId, nextPath, actor.memberId],
      );
      await client.query(
        'INSERT INTO boss.audit_events (org_id, actor_member_id, action, target_kind, target_id, detail) VALUES ($1, $2, $3, $4, $5, $6)',
        [actor.orgId, actor.memberId, 'site.admin_path_changed', 'org', actor.orgId, JSON.stringify({ from: previous, to: nextPath })],
      );
    });
    this.cached = { path: nextPath, until: this.now().getTime() + this.cacheTtlMs };
    return { adminPath: nextPath, locked: false };
  }
}
