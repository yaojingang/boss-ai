import type { PoolClient } from 'pg';
import { reachFor, type Actor } from '../../authz/src/index.js';
import type { SyncedCustomWorkbench } from '../../contracts/src/collector.js';
import {
  BUILTIN_WORKBENCH_MAP,
  BUILTIN_WORKBENCHES,
  CONNECTIVITY_PIPELINE,
  createWorkbenchSchema,
  toolKeySchema,
  updateWorkbenchSchema,
  type BuiltinTool,
  type ConnectivityStage,
  type CustomWorkbenchConfig,
  type CustomWorkbenchPreset,
  type WorkbenchCategory,
  type WorkbenchItemView,
  type WorkbenchProtocol,
  type WorkbenchRegion,
  type WorkbenchTestResult,
} from '../../contracts/src/workbenches.js';
import { withOrgTransaction, type ConnectionPool } from '../../database/src/transactions.js';
import { fail } from '../../iam/src/errors.js';
import { dayRange } from './scope.js';

export interface WorkbenchProbeTarget {
  readonly id?: string | undefined;
  readonly key: string;
  readonly name: string;
  readonly builtin: boolean;
  readonly custom?: SyncedCustomWorkbench | undefined;
}

export interface LocalWorkbenchProbePort {
  probe(target: WorkbenchProbeTarget): Promise<WorkbenchTestResult>;
}

interface WorkbenchRow {
  id?: string;
  tool_key: string;
  name: string;
  vendor: string;
  region: WorkbenchRegion;
  category: WorkbenchCategory;
  color: string;
  preset: CustomWorkbenchPreset;
  log_paths: string[];
  file_extensions: string[];
  docs_url: string;
  changelog_url: string;
  update_mechanism: string;
  connectivity_principle: string;
  models: string[];
  enabled: boolean;
}

const protocolOfPreset = (preset: CustomWorkbenchPreset): WorkbenchProtocol =>
  preset === 'sqlite_generic' ? 'sqlite' : preset === 'json_chat' ? 'json' : 'jsonl';

function toCustomConfig(row: WorkbenchRow): CustomWorkbenchConfig {
  return {
    key: row.tool_key,
    name: row.name,
    vendor: row.vendor,
    region: row.region,
    category: row.category,
    color: row.color,
    preset: row.preset,
    logPaths: Array.isArray(row.log_paths) ? row.log_paths : [],
    fileExtensions: Array.isArray(row.file_extensions) ? row.file_extensions : ['.jsonl', '.json'],
    docsUrl: row.docs_url ?? '',
    changelogUrl: row.changelog_url ?? '',
    updateMechanism: row.update_mechanism ?? '',
    connectivityPrinciple: row.connectivity_principle ?? '',
    models: Array.isArray(row.models) ? row.models : [],
    enabled: row.enabled,
  };
}

function toSyncedWorkbench(row: WorkbenchRow): SyncedCustomWorkbench {
  return {
    key: row.tool_key,
    name: row.name,
    preset: row.preset,
    logPaths: Array.isArray(row.log_paths) ? row.log_paths : [],
    fileExtensions: Array.isArray(row.file_extensions) && row.file_extensions.length ? row.file_extensions : ['.jsonl', '.json'],
  };
}

/** 在组织事务内读取已启用的自定义 AI 工作台配置，供采集器下发与入库白名单使用。 */
export async function readEnabledCustomWorkbenches(client: PoolClient): Promise<SyncedCustomWorkbench[]> {
  const { rows } = await client.query<WorkbenchRow>(
    `SELECT tool_key, name, vendor, region, category, color, preset, log_paths, file_extensions,
            docs_url, changelog_url, update_mechanism, connectivity_principle, models, enabled
       FROM boss.ai_workbenches
      WHERE enabled = true
      ORDER BY created_at, tool_key`,
  );
  return rows.map(toSyncedWorkbench);
}

export async function readAllowedCollectorTools(client: PoolClient): Promise<Set<string>> {
  const allowed = new Set<string>(BUILTIN_WORKBENCHES.map(item => item.key));
  const { rows } = await client.query<{ tool_key: string }>('SELECT tool_key FROM boss.ai_workbenches WHERE enabled = true');
  for (const row of rows) allowed.add(row.tool_key);
  return allowed;
}

export interface WorkbenchListView {
  readonly items: readonly WorkbenchItemView[];
  readonly pipeline: readonly ConnectivityStage[];
  readonly canTestLocal: boolean;
}

export class WorkbenchService {
  constructor(
    private readonly pool: ConnectionPool,
    private readonly localProbe: LocalWorkbenchProbePort | null = null,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private requireAdmin(actor: Actor) {
    if (reachFor(actor, 'boss.sources.manage').kind !== 'org') throw fail('FORBIDDEN');
  }

  private async audit(client: PoolClient, actor: Actor, action: string, targetId: string | null, detail: Record<string, unknown> = {}) {
    await client.query(
      'INSERT INTO boss.audit_events (org_id, actor_member_id, action, target_kind, target_id, detail) VALUES ($1, $2, $3, $4, $5, $6)',
      [actor.orgId, actor.memberId, action, 'ai_workbench', targetId, JSON.stringify(detail)],
    );
  }

  async list(actor: Actor): Promise<WorkbenchListView> {
    this.requireAdmin(actor);
    return withOrgTransaction(this.pool, actor, async ({ client }) => {
      const timezone = (await client.query<{ timezone: string }>('SELECT timezone FROM boss.orgs WHERE id = $1', [actor.orgId])).rows[0]!.timezone;
      const { from, to } = dayRange(this.now(), timezone, 30);
      const customRows = (await client.query<WorkbenchRow>(
        `SELECT tool_key, name, vendor, region, category, color, preset, log_paths, file_extensions,
                docs_url, changelog_url, update_mechanism, connectivity_principle, models, enabled
           FROM boss.ai_workbenches
          ORDER BY created_at DESC, tool_key`,
      )).rows;
      const tokenRows = (await client.query<{ tool: string; tokens: string }>(
        `SELECT tool, coalesce(sum(input + output + cache_read + cache_write), 0)::text AS tokens
           FROM boss.usage_daily
          WHERE local_date BETWEEN $1::date AND $2::date
          GROUP BY tool`,
        [from, to],
      )).rows;
      const sessionRows = (await client.query<{ tool: string; sessions: number; last_at: Date | null }>(
        `SELECT tool, count(DISTINCT session_id)::int AS sessions, max(received_at) AS last_at
           FROM boss.usage_records
          WHERE bucket_start >= ($1::date::timestamp AT TIME ZONE $3)
            AND bucket_start < (($2::date + 1)::timestamp AT TIME ZONE $3)
          GROUP BY tool`,
        [from, to, timezone],
      )).rows;
      const tokenMap = new Map(tokenRows.map(row => [row.tool, Number(row.tokens)]));
      const sessionMap = new Map(sessionRows.map(row => [row.tool, { sessions: row.sessions, lastAt: row.last_at?.toISOString() ?? null }]));
      const statsOf = (key: string) => ({
        sessions30d: sessionMap.get(key)?.sessions ?? 0,
        tokens30d: tokenMap.get(key) ?? 0,
        lastActivityAt: sessionMap.get(key)?.lastAt ?? null,
      });

      const builtinItems: WorkbenchItemView[] = BUILTIN_WORKBENCHES.map(item => ({
        ...item,
        builtin: true,
        enabled: true,
        orgStats: statsOf(item.key),
      }));
      const customItems: WorkbenchItemView[] = customRows.map(row => {
        const cfg = toCustomConfig(row);
        return {
          key: cfg.key,
          name: cfg.name,
          vendor: cfg.vendor,
          region: cfg.region,
          category: cfg.category,
          color: cfg.color,
          protocol: protocolOfPreset(cfg.preset),
          preset: cfg.preset,
          tokenFidelity: cfg.preset === 'sqlite_generic' ? 'session_total' : 'exact',
          models: cfg.models,
          pathHint: cfg.logPaths[0] ?? '',
          logPaths: cfg.logPaths,
          fileExtensions: cfg.fileExtensions,
          docsUrl: cfg.docsUrl,
          changelogUrl: cfg.changelogUrl,
          updateMechanism: cfg.updateMechanism || '通过管理员后台配置本机目录与通用解析预设，解析错误自动上报 parseErrors 并保留文件待适配。',
          connectivityPrinciple: cfg.connectivityPrinciple || '通过设备心跳下发自定义采集目录，在本机只读扫描并提取通用 Token 与会话摘要后通过 /v1/sessions、/v1/usage 幂等上报。',
          builtin: false,
          enabled: cfg.enabled,
          orgStats: statsOf(cfg.key),
        };
      });

      return {
        items: [...builtinItems, ...customItems],
        pipeline: CONNECTIVITY_PIPELINE,
        canTestLocal: Boolean(this.localProbe),
      };
    }, { isolationLevel: 'repeatable read', readOnly: true });
  }

  async create(actor: Actor, input: unknown): Promise<CustomWorkbenchConfig> {
    this.requireAdmin(actor);
    const parsed = createWorkbenchSchema.safeParse(input);
    if (!parsed.success) throw fail('VALIDATION', parsed.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message })));
    const data = parsed.data;
    return withOrgTransaction(this.pool, actor, async ({ client }) => {
      try {
        const { rows } = await client.query<WorkbenchRow>(
          `INSERT INTO boss.ai_workbenches (
             org_id, tool_key, name, vendor, region, category, color, preset,
             log_paths, file_extensions, docs_url, changelog_url,
             update_mechanism, connectivity_principle, models, enabled, created_by
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
           RETURNING id, tool_key, name, vendor, region, category, color, preset, log_paths, file_extensions,
                     docs_url, changelog_url, update_mechanism, connectivity_principle, models, enabled`,
          [
            actor.orgId, data.key, data.name, data.vendor, data.region, data.category, data.color, data.preset,
            JSON.stringify(data.logPaths), JSON.stringify(data.fileExtensions), data.docsUrl, data.changelogUrl,
            data.updateMechanism, data.connectivityPrinciple, JSON.stringify(data.models), data.enabled, actor.memberId,
          ],
        );
        await this.audit(client, actor, 'workbench.created', rows[0]!.id ?? null, { toolKey: data.key, name: data.name, preset: data.preset });
        return toCustomConfig(rows[0]!);
      } catch (error) {
        if ((error as { code?: string }).code === '23505') throw fail('SOURCE_CONFLICT');
        throw error;
      }
    });
  }

  async update(actor: Actor, key: string, input: unknown): Promise<CustomWorkbenchConfig> {
    this.requireAdmin(actor);
    if (!toolKeySchema.safeParse(key).success) throw fail('NOT_FOUND');
    const parsed = updateWorkbenchSchema.safeParse(input);
    if (!parsed.success) throw fail('VALIDATION', parsed.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message })));
    const data = parsed.data;
    return withOrgTransaction(this.pool, actor, async ({ client }) => {
      const existing = (await client.query<WorkbenchRow>(
        `SELECT tool_key, name, vendor, region, category, color, preset, log_paths, file_extensions,
                docs_url, changelog_url, update_mechanism, connectivity_principle, models, enabled
           FROM boss.ai_workbenches WHERE tool_key = $1 FOR UPDATE`,
        [key],
      )).rows[0];
      if (!existing) throw fail('NOT_FOUND');
      const { rows } = await client.query<WorkbenchRow>(
        `UPDATE boss.ai_workbenches
            SET name = $2, vendor = $3, region = $4, category = $5, color = $6, preset = $7,
                log_paths = $8, file_extensions = $9, docs_url = $10, changelog_url = $11,
                update_mechanism = $12, connectivity_principle = $13, models = $14, enabled = $15, updated_at = now()
          WHERE tool_key = $1
          RETURNING id, tool_key, name, vendor, region, category, color, preset, log_paths, file_extensions,
                    docs_url, changelog_url, update_mechanism, connectivity_principle, models, enabled`,
        [
          key,
          data.name ?? existing.name,
          data.vendor ?? existing.vendor,
          data.region ?? existing.region,
          data.category ?? existing.category,
          data.color ?? existing.color,
          data.preset ?? existing.preset,
          JSON.stringify(data.logPaths ?? existing.log_paths),
          JSON.stringify(data.fileExtensions ?? existing.file_extensions),
          data.docsUrl ?? existing.docs_url,
          data.changelogUrl ?? existing.changelog_url,
          data.updateMechanism ?? existing.update_mechanism,
          data.connectivityPrinciple ?? existing.connectivity_principle,
          JSON.stringify(data.models ?? existing.models),
          data.enabled ?? existing.enabled,
        ],
      );
      await this.audit(client, actor, 'workbench.updated', rows[0]!.id ?? null, { toolKey: key, fields: Object.keys(data) });
      return toCustomConfig(rows[0]!);
    });
  }

  async remove(actor: Actor, key: string): Promise<void> {
    this.requireAdmin(actor);
    if (!toolKeySchema.safeParse(key).success) throw fail('NOT_FOUND');
    await withOrgTransaction(this.pool, actor, async ({ client }) => {
      const deleted = await client.query<{ id: string }>('DELETE FROM boss.ai_workbenches WHERE tool_key = $1 RETURNING id', [key]);
      if (!deleted.rowCount) throw fail('NOT_FOUND');
      await this.audit(client, actor, 'workbench.deleted', deleted.rows[0]!.id, { toolKey: key });
    });
  }

  async testLocal(actor: Actor, key: string): Promise<WorkbenchTestResult> {
    this.requireAdmin(actor);
    if (!toolKeySchema.safeParse(key).success) throw fail('NOT_FOUND');
    if (!this.localProbe) throw fail('LOCAL_COLLECTOR_NOT_CONFIGURED');
    const target = await withOrgTransaction(this.pool, actor, async ({ client }): Promise<WorkbenchProbeTarget> => {
      if (key in BUILTIN_WORKBENCH_MAP) {
        const spec = BUILTIN_WORKBENCH_MAP[key as BuiltinTool];
        return { key: spec.key, name: spec.name, builtin: true };
      }
      const row = (await client.query<WorkbenchRow>(
        `SELECT id, tool_key, name, vendor, region, category, color, preset, log_paths, file_extensions,
                docs_url, changelog_url, update_mechanism, connectivity_principle, models, enabled
           FROM boss.ai_workbenches WHERE tool_key = $1`,
        [key],
      )).rows[0];
      if (!row) throw fail('NOT_FOUND');
      return { id: row.id, key: row.tool_key, name: row.name, builtin: false, custom: toSyncedWorkbench(row) };
    }, { isolationLevel: 'read committed', readOnly: true });

    const result = await this.localProbe.probe(target);
    await withOrgTransaction(this.pool, actor, async ({ client }) => {
      await this.audit(client, actor, 'workbench.tested', target.id ?? null, {
        toolKey: target.key,
        status: result.status,
        discoveredGroups: result.discoveredGroups,
        parsedSessions: result.parsedSessions,
        parseErrors: result.parseErrors,
      });
    });
    return result;
  }
}
