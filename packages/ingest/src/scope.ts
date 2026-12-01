import type { PoolClient } from 'pg';
import { canSeeMember, reachFor, type Actor } from '../../authz/src/index.js';
import { fail } from '../../iam/src/errors.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);

export interface TargetMember {
  readonly id: string;
  readonly name: string;
  readonly departmentId: string | null;
  /** 当前访问者能否看到该成员的指令摘要；查看他人摘要需要记审计。 */
  readonly prompts: 'self' | 'audited' | 'hidden';
}

/** 解析要查看的成员：默认本人；查看他人需要 boss.team.view 覆盖该成员，否则一律 NOT_FOUND。 */
export async function resolveTarget(client: PoolClient, actor: Actor, memberId: string | undefined): Promise<TargetMember> {
  const id = memberId ?? actor.memberId;
  if (!isUuid(id)) throw fail('NOT_FOUND');
  const { rows } = await client.query<{ id: string; name: string; department_id: string | null }>('SELECT id, name, department_id FROM boss.members WHERE id = $1', [id]);
  const row = rows[0];
  if (!row) throw fail('NOT_FOUND');
  const member = { id: row.id, departmentId: row.department_id };
  if (row.id !== actor.memberId && !canSeeMember(actor, 'boss.team.view', member)) throw fail('NOT_FOUND');
  const prompts = row.id === actor.memberId ? 'self' : canSeeMember(actor, 'boss.team.view_prompts', member) ? 'audited' : 'hidden';
  return { id: row.id, name: row.name, departmentId: row.department_id, prompts };
}

export const canManageMembers = (actor: Actor) => reachFor(actor, 'boss.members.manage').kind === 'org';

/** 组织时区下的今天与最近 N 天。 */
export function dayRange(now: Date, timezone: string, days: number): { from: string; to: string; dates: string[] } {
  const to = new Intl.DateTimeFormat('sv-SE', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  const base = Date.parse(`${to}T00:00:00Z`);
  const dates = Array.from({ length: days }, (_, index) => new Date(base - (days - 1 - index) * 86_400_000).toISOString().slice(0, 10));
  return { from: dates[0]!, to, dates };
}
