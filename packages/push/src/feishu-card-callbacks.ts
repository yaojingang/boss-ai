import type { IncomingHttpHeaders } from 'node:http';
import type { PoolClient } from 'pg';
import type { Actor } from '../../authz/src/index.js';
import { buildAdminUrl } from '../../contracts/src/site.js';
import type { DigestCardResult, DigestCardValue } from '../../contracts/src/digest-cards.js';
import { withOrgTransaction, type ConnectionPool } from '../../database/src/transactions.js';
import { DomainError, fail } from '../../iam/src/errors.js';
import { digestEditCard, memberDigestCard } from './cards.js';
import { readMemberCardStats } from './member-digests.js';
import { verifyFeishuCallback, type FeishuCallbackConfig } from './feishu-callback-protocol.js';

export interface DigestInteractionPort {
  interact(client: PoolClient, actor: Actor, date: string, value: Pick<DigestCardValue, 'action' | 'revision'>, form: unknown, now: Date): Promise<DigestCardResult>;
}
/** 超时后到达的连接只归还池，不会启动事务或执行延迟操作。 */
function acquireCallbackConnection(pool: ConnectionPool): Promise<PoolClient | null> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => { settled = true; resolve(null); }, 500);
    pool.connect().then(client => {
      if (settled) { client.release(); return; }
      settled = true; clearTimeout(timer); resolve(client);
    }, error => {
      if (!settled) { settled = true; clearTimeout(timer); reject(error); }
    });
  });
}
const busy = () => ({ toast: { type: 'warning', content: '日报正在更新，请稍后重试' } });
function timedOut(error: unknown): boolean {
  if (error instanceof AggregateError) return error.errors.some(timedOut);
  return Boolean(error && typeof error === 'object' && 'code' in error && ['55P03', '57014', '40P01', '25P04'].includes(String(error.code)));
}
/** 覆盖 BEGIN、COMMIT 和回滚的客户端期限；到期销毁连接，后续查询拒绝执行。 */
function withinCallbackDeadline<T>(connection: PoolClient, deadline: number, operation: (client: PoolClient) => Promise<T>) {
  let expired = false;
  let released = false;
  const release = (destroy?: boolean) => {
    if (released) return;
    released = true;
    connection.release(destroy);
  };
  const query = ((...args: unknown[]) => {
    if (expired || released) throw fail('CHANNEL_UNAVAILABLE');
    return Reflect.apply(connection.query, connection, args);
  }) as PoolClient['query'];
  const guarded = new Proxy(connection, { get(target, key) {
    if (key === 'query') return query;
    if (key === 'release') return release;
    const value: unknown = Reflect.get(target, key);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  // 驱动的查询 Promise 传递连接错误；同时接收连接关闭事件，避免未捕获异常。
  const connectionError = () => { /* 错误由事务 Promise 处理。 */ };
  connection.on('error', connectionError);
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<ReturnType<typeof busy>>(resolve => {
    timer = setTimeout(() => { expired = true; release(true); resolve(busy()); }, Math.max(1, deadline - performance.now()));
  });
  const work = Promise.resolve().then(() => operation(guarded));
  const cleanup = () => { clearTimeout(timer); release(expired); connection.off('error', connectionError); };
  // 即使客户端期限先到，也接收迟到的事务失败并清理监听器。
  void work.then(cleanup, cleanup);
  return Promise.race([work, timeout]);
}
/** 仅已验签且绑定到实际私聊消息的本人操作可进入日报领域服务。 */
export class FeishuCardCallbacks {
  constructor(
    private readonly pool: ConnectionPool,
    private readonly config: FeishuCallbackConfig | null,
    private readonly digests: DigestInteractionPort,
    private readonly appUrl: string | null,
    private readonly now: () => Date = () => new Date(),
    private readonly adminPath?: (client: PoolClient, orgId: string) => Promise<string>,
  ) {}

  async receive(headers: IncomingHttpHeaders, raw: Buffer | undefined) {
    const config = this.config;
    if (!config) throw fail('NOT_FOUND');
    const deadline = performance.now() + 2500;
    const now = this.now();
    const event = verifyFeishuCallback(config, headers, raw, now);
    if (event.type === 'challenge') return { challenge: event.challenge };
    try {
      const connection = await acquireCallbackConnection(this.pool);
      if (!connection) return busy();
      return await withinCallbackDeadline(connection, deadline, leased => withOrgTransaction({ connect: async () => leased }, config, async ({ client }) => {
        // 飞书要求三秒内响应；争用时回滚，让用户以新事件重试。
        await client.query("SET LOCAL transaction_timeout = '1800ms'");
        await client.query("SET LOCAL lock_timeout = '500ms'");
        await client.query("SET LOCAL statement_timeout = '1500ms'");
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`feishu:${config.appId}:${event.eventId}`]);
        const delivery = (await client.query<{ member_id: string; name: string; date: string }>(
          `SELECT m.id AS member_id,m.name,substring(o.dedupe_key from 15 for 10) AS date
           FROM boss.push_outbox o
           JOIN boss.members m ON m.org_id=o.org_id AND m.id=o.recipient_member_id
           JOIN boss.member_channels c ON c.org_id=m.org_id AND c.member_id=m.id AND c.channel='feishu_dm'
           WHERE o.id=$1 AND o.kind='member_digest' AND o.channel='feishu_dm' AND o.status='sent'
             AND o.recipient_app_id=$2 AND c.app_id=$2 AND o.recipient=$3 AND c.external_user_id=$3
             AND o.external_message_id=$4 AND m.kind='human' AND m.status='active'
             AND c.verified_at IS NOT NULL AND lower(c.email)=lower(m.email)
             AND o.created_at BETWEEN $5::timestamptz - interval '14 days' AND $5::timestamptz
             AND o.dedupe_key = 'member_digest:' || substring(o.dedupe_key from 15 for 10) || ':' || m.id::text
           FOR SHARE OF o,m,c`, [event.value.outboxId, config.appId, event.openId, event.messageId, now])).rows[0];
        if (!delivery) throw fail('NOT_FOUND');
        const receipt = (await client.query<{ request_hash: string }>('SELECT request_hash FROM boss.feishu_card_receipts WHERE app_id=$1 AND event_id=$2', [config.appId, event.eventId])).rows[0];
        if (receipt && receipt.request_hash !== event.requestHash) throw fail('IDEMPOTENCY_CONFLICT');
        const actor: Actor = { orgId: config.orgId, memberId: delivery.member_id, departmentId: null, grants: [] };
        const result = await this.digests.interact(client, actor, delivery.date, receipt ? { action: 'cancel', revision: event.value.revision } : event.value, event.form, now);
        if (!receipt) await client.query('INSERT INTO boss.feishu_card_receipts(org_id,app_id,event_id,request_hash,created_at) VALUES($1,$2,$3,$4,$5)', [config.orgId, config.appId, event.eventId, event.requestHash, now]);
        const basePath = this.adminPath ? await this.adminPath(client, config.orgId) : '/';
        const url = this.appUrl ? buildAdminUrl(this.appUrl, basePath, `/digest?date=${delivery.date}`) : null;
        const stats = result.mode === 'edit' ? undefined : await readMemberCardStats(client, delivery.member_id, delivery.date);
        const card = result.mode === 'edit' ? digestEditCard(delivery.name, delivery.date, event.value.outboxId, result.snapshot, url)
          : memberDigestCard({ name: delivery.name, date: delivery.date, done: result.snapshot.todo.done.map(item => item.text), doing: result.snapshot.todo.doing.map(item => item.text), next: result.snapshot.todo.next.map(item => item.text), ...(stats ? { stats } : {}) }, url, { outboxId: event.value.outboxId, snapshot: result.snapshot });
        return { toast: receipt ? { type: 'info', content: '该操作已处理，已刷新日报' } : result.toast, card: { type: 'raw', data: card } };
      }));
    } catch (error) {
      if (timedOut(error)) return busy();
      if (error instanceof DomainError) throw error;
      // 驱动或领域异常可能附带表单值，使用固定错误码穿过 HTTP 边界。
      throw fail('CHANNEL_UNAVAILABLE');
    }
  }
}
