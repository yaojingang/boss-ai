import type { PoolClient } from 'pg';
import { reachFor, type Actor } from '../../authz/src/index.js';
import { DEFAULT_VALUE_MODEL, valueModelCreateSchema, valueModelVersionSchema, type ValueModelVersion, type ValueModelsView } from '../../contracts/src/value-models.js';
import { withOrgTransaction, type ConnectionPool } from '../../database/src/transactions.js';
import { fail } from '../../iam/src/errors.js';

interface ModelRow {
  version: number; weights: ValueModelVersion['weights']; grade_bands: ValueModelVersion['gradeBands']; focus_projects: string[];
  status: 'active' | 'inactive'; created_at: Date; created_by: string | null;
}
const view = (row: ModelRow): ValueModelVersion => ({ version: 'v' + row.version, weights: row.weights, gradeBands: row.grade_bands, focusProjects: row.focus_projects, status: row.status, createdAt: row.created_at.toISOString(), createdBy: row.created_by });
const defaultVersion = (): ValueModelVersion => ({ ...DEFAULT_VALUE_MODEL, status: 'active', createdAt: null, createdBy: null });
const canManage = (actor: Actor) => reachFor(actor, 'boss.model.manage').kind === 'org';

/** 在已验证组织的事务内读取；新组织沿用 v1，首次保存时保留该版本。 */
export async function readActiveValueModel(client: PoolClient): Promise<ValueModelVersion> {
  const row = (await client.query<ModelRow>("SELECT * FROM boss.value_models WHERE status = 'active'")).rows[0];
  return row ? view(row) : defaultVersion();
}

/** 模型正文创建后不可修改；发布和启用均在组织锁内执行，旧版本供历史评估解释。 */
export class ValueModelService {
  constructor(private readonly pool: ConnectionPool) {}

  async view(actor: Actor): Promise<ValueModelsView> {
    return withOrgTransaction(this.pool, actor, async ({ client }) => {
      const active = await readActiveValueModel(client);
      const versions = (await client.query<ModelRow>('SELECT * FROM boss.value_models ORDER BY version DESC LIMIT 50')).rows.map(view);
      if (!versions.some(model => model.version === active.version)) versions.unshift(active);
      return { active, versions, canManage: canManage(actor) };
    }, { isolationLevel: 'repeatable read', readOnly: true });
  }

  async create(actor: Actor, input: unknown): Promise<ValueModelVersion> {
    if (!canManage(actor)) throw fail('FORBIDDEN');
    const parsed = valueModelCreateSchema.safeParse(input);
    if (!parsed.success) throw fail('VALIDATION', parsed.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message })));
    const { baseVersion, weights, gradeBands, focusProjects } = parsed.data;
    return this.change(actor, baseVersion, async (client, previousVersion) => {
      await client.query("UPDATE boss.value_models SET status = 'inactive' WHERE status = 'active'");
      const { rows } = await client.query<ModelRow>(
        `INSERT INTO boss.value_models (org_id, version, weights, grade_bands, focus_projects, status, created_by)
         SELECT $1, coalesce(max(version), 0) + 1, $2, $3, $4, 'active', $5 FROM boss.value_models RETURNING *`,
        [actor.orgId, JSON.stringify(weights), JSON.stringify(gradeBands), JSON.stringify(focusProjects), actor.memberId]);
      const model = view(rows[0]!);
      await this.audit(client, actor, 'value_model.created', model.version, previousVersion);
      return model;
    });
  }

  async activate(actor: Actor, version: string, baseVersion: string): Promise<ValueModelVersion> {
    if (!canManage(actor)) throw fail('FORBIDDEN');
    if (!valueModelVersionSchema.safeParse(version).success) throw fail('NOT_FOUND');
    return this.change(actor, baseVersion, async (client, previousVersion) => {
      const row = (await client.query<ModelRow>('SELECT * FROM boss.value_models WHERE version = $1', [Number(version.slice(1))])).rows[0];
      if (!row) throw fail('NOT_FOUND');
      if (version === previousVersion) return view(row);
      await client.query("UPDATE boss.value_models SET status = 'inactive' WHERE status = 'active'");
      const { rows } = await client.query<ModelRow>("UPDATE boss.value_models SET status = 'active' WHERE version = $1 RETURNING *", [row.version]);
      await this.audit(client, actor, 'value_model.activated', version, previousVersion);
      return view(rows[0]!);
    });
  }

  private change<T>(actor: Actor, baseVersion: string, work: (client: PoolClient, previousVersion: string) => Promise<T>): Promise<T> {
    return withOrgTransaction(this.pool, actor, async ({ client }) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['value-model:' + actor.orgId]);
      const active = await readActiveValueModel(client);
      if (active.version !== baseVersion) throw fail('VALUE_MODEL_CHANGED');
      await client.query(
        `INSERT INTO boss.value_models (org_id, version, weights, grade_bands, focus_projects, status)
         SELECT $1, 1, $2, $3, '[]', 'active' WHERE NOT EXISTS (SELECT 1 FROM boss.value_models)`,
        [actor.orgId, JSON.stringify(DEFAULT_VALUE_MODEL.weights), JSON.stringify(DEFAULT_VALUE_MODEL.gradeBands)]);
      return work(client, active.version);
    });
  }

  private async audit(client: PoolClient, actor: Actor, action: string, version: string, previousVersion: string) {
    await client.query("INSERT INTO boss.audit_events (org_id, actor_member_id, action, target_kind, detail) VALUES ($1, $2, $3, 'value_model', $4)",
      [actor.orgId, actor.memberId, action, JSON.stringify({ version, previousVersion })]);
  }
}
