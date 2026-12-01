import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import type { Actor } from '../../authz/src/index.js';
import type { DigestCardResult, DigestCardSnapshot, DigestCardValue } from '../../contracts/src/digest-cards.js';
import { businessDateSchema, todoSchema, type Todo } from '../../contracts/src/tasks.js';
import { fail } from '../../iam/src/errors.js';
import { confirmOwnDigest, lockOwnDigest, updateOwnDigestTodo } from './digest-actions.js';

const formSchema = z.object({ done: z.string().max(1000), doing: z.string().max(1000), next: z.string().max(1000) }).strict();
/** 卡片只导出可公开待办；锁与网页编辑、生成流水线一致。 */
export class DigestCardService {
  async read(client: PoolClient, actor: Actor, date: string): Promise<DigestCardSnapshot> {
    if (!businessDateSchema.safeParse(date).success) throw fail('NOT_FOUND');
    const digest = await lockOwnDigest(client, actor, { date });
    const tasks = (await client.query<{ id: string; title: string; project: string; status: string; private: boolean }>(
      'SELECT id,title,project,status,private FROM boss.tasks WHERE member_id=$1 AND local_date=$2 ORDER BY started_at,id FOR SHARE', [actor.memberId, date])).rows;
    const hasPrivate = tasks.some(task => task.private);
    const todo = todoSchema.parse(digest.todo);
    const pick = (status: string) => tasks.filter(task => !task.private && task.status === status).slice(0, 5).map(task => ({ text: [...task.title].slice(0, 60).join(''), tag: [...task.project].slice(0, 30).join('') }));
    const visible = hasPrivate ? { done: pick('done'), doing: pick('doing'), next: [] } : todo;
    return { revision: createHash('sha256').update(JSON.stringify([digest.version, digest.status, tasks])).digest('hex'), status: digest.status, hasPrivate, todo: visible };
  }

  async interact(client: PoolClient, actor: Actor, date: string, value: Pick<DigestCardValue, 'action' | 'revision'>, form: unknown, now: Date): Promise<DigestCardResult> {
    const snapshot = await this.read(client, actor, date);
    const result = (type: DigestCardResult['toast']['type'], content: string, mode: 'view' | 'edit' = 'view'): DigestCardResult => ({ snapshot, mode, toast: { type, content } });
    if (value.action === 'cancel') return result('info', '已返回日报');
    if (snapshot.status === 'confirmed') return result('info', '日报已确认');
    if (snapshot.revision !== value.revision) return result('warning', '日报已更新，请核对最新内容后重试');
    if (value.action === 'confirm') {
      const digest = await lockOwnDigest(client, actor, { date });
      await confirmOwnDigest(client, actor, digest.id, now);
      return { ...result('success', '日报已确认'), snapshot: await this.read(client, actor, date) };
    }
    if (snapshot.hasPrivate) return result('warning', '当天包含私人事务，请在网页修改日报');
    if (value.action === 'edit') return result('info', '每类最多五项，每项一行、最多六十字', 'edit');
    const parsed = formSchema.safeParse(form);
    if (!parsed.success) return result('warning', '请填写三类待办，每类最多五项、每项最多六十字', 'edit');
    const convert = (key: keyof Todo) => {
      const existing = [...snapshot.todo[key]];
      return parsed.data[key].split(/\r?\n/).map(text => text.trim()).filter(Boolean).map(text => {
        const at = existing.findIndex(item => item.text === text);
        const tag = at < 0 ? '' : existing.splice(at, 1)[0]!.tag;
        return { text, tag };
      });
    };
    const todo = todoSchema.safeParse({ done: convert('done'), doing: convert('doing'), next: convert('next') });
    if (!todo.success) return result('warning', '每类最多五项，每项一行、最多六十字', 'edit');
    const digest = await lockOwnDigest(client, actor, { date });
    await updateOwnDigestTodo(client, actor, digest.id, todo.data);
    return { ...result('success', '修改已保存，请核对后确认日报'), snapshot: await this.read(client, actor, date) };
  }
}
