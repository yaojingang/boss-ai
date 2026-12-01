import type { PoolClient } from 'pg';
import type { Actor } from '../../authz/src/index.js';
import type { Todo } from '../../contracts/src/tasks.js';
import { fail } from '../../iam/src/errors.js';
import { resolveTarget } from '../../ingest/src/scope.js';

export interface OwnDigestRow { id: string; status: 'draft' | 'confirmed'; todo: Todo; version: string }
/** 网页和卡片采用同一个生成锁，事务持锁期间检查所有权与草稿状态。 */
export async function lockOwnDigest(client: PoolClient, actor: Actor, target: { memberId?: string | undefined; date: string }): Promise<OwnDigestRow> {
  const member = await resolveTarget(client, actor, target.memberId);
  if (member.id !== actor.memberId) throw fail('FORBIDDEN');
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`digest:${member.id}:${target.date}`]);
  const digest = (await client.query<OwnDigestRow>('SELECT id, status, todo, xmin::text AS version FROM boss.daily_digests WHERE member_id = $1 AND local_date = $2 FOR UPDATE', [member.id, target.date])).rows[0];
  if (!digest) throw fail('NOT_FOUND');
  return digest;
}
export async function updateOwnDigestTodo(client: PoolClient, actor: Actor, id: string, todo: Todo) {
  await client.query('UPDATE boss.daily_digests SET todo = $2, todo_edited = true WHERE id = $1', [id, JSON.stringify(todo)]);
  await client.query("INSERT INTO boss.audit_events (org_id, actor_member_id, action, target_kind, target_id) VALUES ($1,$2,'digest.todo_updated','digest',$3)", [actor.orgId, actor.memberId, id]);
}
export async function confirmOwnDigest(client: PoolClient, actor: Actor, id: string, now: Date) {
  await client.query("UPDATE boss.daily_digests SET status = 'confirmed', confirmed_at = $2 WHERE id = $1", [id, now]);
  await client.query("INSERT INTO boss.audit_events (org_id, actor_member_id, action, target_kind, target_id) VALUES ($1,$2,'digest.confirmed','digest',$3)", [actor.orgId, actor.memberId, id]);
}
