import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { describeAttention, type AttentionItem } from '../../../packages/contracts/src/attention.js';
import { api, ApiError } from './api.js';
import { points10, pointsSum10, shanghaiTime, shortDate, tokens, yuan } from './format.js';
import type { ModelQuota } from '../../../packages/contracts/src/tasks.js';

type RuleKind = 'member_digest' | 'team_digest' | 'weekly_review' | 'budget_alert' | 'collector_offline';
interface Rule {
  kind: RuleKind; recipients: string; cadence: 'daily' | 'next_day' | 'weekly' | 'realtime'; time: string | null; weekday: number | null;
  channel: 'feishu_dm' | 'feishu_group' | 'email'; enabled: boolean; state: 'on' | 'off' | 'not_connected' | 'needs_limit';
}
interface Outbox { id: string; kind: string; channel?: 'feishu_group' | 'feishu_dm' | 'email'; title: string; status: 'pending' | 'sent' | 'failed' | 'unknown'; attempts: number; lastError: string | null; createdAt: string; sentAt: string | null }
interface Summary {
  date: string; totals: { tokens: number; cost: number; tasks: number; doneTasks?: number; scoreSum?: number; average: number | null };
  members: { name: string; tokens: number; cost: number; tasks: number; doneTasks?: number; scoreSum?: number; average: number | null }[];
  grades: { A: number; B: number; C: number; D: number; pending: number }; attention: AttentionItem[];
}
interface PushView {
  timezone: string; channels: { feishuBot: boolean; feishuApp: boolean; cardCallbacks?: boolean; email: boolean };
  memberBindings?: { total: number; bound: number; members: { id: string; name: string; state: 'bound' | 'missing_email' | 'not_found' | 'not_synced' }[] };
  rules: Rule[]; budget: { limit: number | null }; outbox: Outbox[]; preview: Summary;
  llm?: ModelQuota;
}

// 规则名称、说明与接收人沿用原型
const RULE_TEXT: Record<RuleKind, [string, string]> = {
  member_digest: ['员工日报草稿', '员工 30 分钟内可修改、标记私人事务'],
  team_digest: ['团队日报汇总', '排行、价值分布、需关注事项'],
  weekly_review: ['周度价值复盘', 'A 级任务、Token 效率变化'],
  budget_alert: ['预算告警', '单人单日等价成本超阈值'],
  collector_offline: ['采集器离线提醒', '连续 2 个工作日无心跳时私聊提醒'],
};
const RECIPIENTS: Record<string, string> = { self: '员工本人', leads: '老板、部门负责人', boss: '老板', member_and_leads: '成员与负责人' };
const CHANNEL: Record<Rule['channel'], string> = { feishu_dm: '飞书私聊', feishu_group: '飞书群', email: '邮件' };
const WEEK = ['日', '一', '二', '三', '四', '五', '六'];
const WEEKDAY = ['', '周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const OUTBOX_STATUS: Record<Outbox['status'], [string, string]> = { sent: ['已发送', 'green'], pending: ['待重试', 'amber'], failed: ['失败', 'red'], unknown: ['结果未知', 'amber'] };
const channelAvailable = (channel: Outbox['channel'], view: PushView) => channel === 'email' ? view.channels.email : channel === 'feishu_dm' ? view.channels.feishuApp : view.channels.feishuBot;

const when = (rule: Rule) => (rule.cadence === 'realtime' ? '实时'
  : rule.cadence === 'daily' ? `每天 ${rule.time}` : rule.cadence === 'next_day' ? `次日 ${rule.time}` : `${WEEKDAY[rule.weekday ?? 1]} ${rule.time}`);

/** 未配置的渠道保持禁用，并说明所需配置。 */
function stateBadge(rule: Rule, view: PushView) {
  if (rule.state === 'on') return <span className="bd blue">启用</span>;
  if (rule.state === 'off') return <span className="bd gray">停用</span>;
  if (rule.state === 'needs_limit') return <span className="bd amber" title="设置单人单日阈值后生效">待设阈值</span>;
  const reason = rule.channel === 'feishu_dm' ? '飞书私聊需要接入飞书自建应用' : rule.channel === 'email' ? '邮件需要配置 SMTP' : view.channels.feishuBot ? '' : '群机器人尚未配置';
  return <span className="bd gray" title={reason}>未接通</span>;
}

export function PushPage() {
  const [view, setView] = useState<PushView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<{ kind: RuleKind; time: string } | null>(null);
  const [budget, setBudget] = useState('');
  const [confirmRetry, setConfirmRetry] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const result = await api<PushView>('/api/push');
      setView(result);
      setBudget(result.budget.limit === null ? '' : String(result.budget.limit / 100));
    } catch (problem) {
      if (problem instanceof ApiError && problem.status === 403) setForbidden(true);
      else setError('推送设置加载失败，请稍后重试');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function act(work: () => Promise<unknown>, failure: string) {
    setBusy(true);
    setError(null);
    try {
      await work();
      await load();
    } catch (problem) {
      setError(problem instanceof ApiError && problem.code === 'VALIDATION' ? '输入格式不正确'
        : problem instanceof ApiError && problem.code === 'CHANNEL_UNAVAILABLE' ? problem.details[0]?.message ?? failure : failure);
    } finally {
      setBusy(false);
    }
  }

  if (forbidden) {
    return (
      <section className="panel">
        <div className="panel-body empty-state"><div><span className="bd gray">无权限</span><p>只有系统管理员可以管理推送规则</p></div></div>
      </section>
    );
  }
  if (!view) return error ? <div className="info form-error" role="alert">{error}</div> : <div className="viz-empty" aria-busy="true">加载中</div>;

  const saveBudget = (event: FormEvent) => {
    event.preventDefault();
    const value = budget.trim();
    const limit = value === '' ? null : Math.round(Number(value) * 100);
    if (limit !== null && !(limit > 0)) {
      setError('阈值需为大于 0 的金额');
      return;
    }
    void act(() => api('/api/push/budget', { method: 'PUT', body: { limit } }), '保存阈值失败，请稍后重试');
  };
  const p = view.preview;

  return (
    <>
      {error && <div className="info form-error" role="alert">{error}</div>}
      <div className="grid-73">
        <section className="panel">
          <div className="panel-head">
            <h3>推送规则<span className="count">{view.rules.length}</span></h3>
            <button className="btn solid" type="button" disabled title="当前版本暂不支持自定义规则">新建规则</button>
          </div>
          <div className="table-wrap">
            <table>
              <thead><tr><th>规则</th><th>接收人</th><th>时间</th><th>渠道</th><th>状态</th><th className="r">操作</th></tr></thead>
              <tbody>
                {view.rules.map(rule => {
                  const [title, sub] = RULE_TEXT[rule.kind];
                  const usable = rule.channel === 'feishu_group' ? view.channels.feishuBot : rule.channel === 'feishu_dm' ? view.channels.feishuApp : view.channels.email;
                  return (
                    <tr key={rule.kind}>
                      <td><div className="cell-title">{title}</div><div className="cell-sub">{sub}</div></td>
                      <td style={{ whiteSpace: 'nowrap' }}>{RECIPIENTS[rule.recipients] ?? rule.recipients}</td>
                      <td className="num" style={{ whiteSpace: 'nowrap' }}>
                        {editing?.kind === rule.kind ? (
                          <form className="row-actions" onSubmit={event => {
                            event.preventDefault();
                            void act(async () => {
                              await api(`/api/push/rules/${rule.kind}`, { method: 'PUT', body: { time: editing.time } });
                              setEditing(null);
                            }, '保存时间失败，请稍后重试');
                          }}>
                            <input className="input" type="time" aria-label={`${title}时间`} value={editing.time} style={{ width: 120 }} onChange={event => setEditing({ kind: rule.kind, time: event.target.value })} />
                            <button className="btn sm solid" type="submit" disabled={busy} aria-label={`保存${title}时间`}>保存</button>
                            <button className="btn sm" type="button" onClick={() => setEditing(null)}>取消</button>
                          </form>
                        ) : when(rule)}
                      </td>
                      <td style={{ whiteSpace: 'nowrap' }}>{CHANNEL[rule.channel]}</td>
                      <td>{stateBadge(rule, view)}</td>
                      <td className="r">
                        <div className="row-actions" style={{ justifyContent: 'flex-end' }}>
                          {rule.cadence !== 'realtime' && editing?.kind !== rule.kind && (
                            <button className="link" type="button" disabled={!usable} aria-label={`修改${title}时间`} onClick={() => setEditing({ kind: rule.kind, time: rule.time ?? '09:00' })}>改时间</button>
                          )}
                          <button className="link" type="button" disabled={!usable || busy} aria-label={`${rule.enabled ? '停用' : '启用'}${title}`}
                            onClick={() => void act(() => api(`/api/push/rules/${rule.kind}`, { method: 'PUT', body: { enabled: !rule.enabled } }), '保存失败，请稍后重试')}>
                            {rule.enabled ? '停用' : '启用'}
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>

        <section className="panel">
          <div className="panel-head"><h3>飞书卡片预览</h3><span className="muted">按可见范围预览</span></div>
          <div className="panel-body">
            <div className="feishu" aria-label="团队日报卡片预览">
              <div className="feishu-head">团队日报 · {shortDate(p.date)} 周{WEEK[new Date(`${p.date}T00:00:00Z`).getUTCDay()]}</div>
              <div className="feishu-body">
                <div>Token <b>{tokens(p.totals.tokens)}</b> · 任务 <b>{p.totals.doneTasks ?? p.totals.tasks}</b> · 总分 <b>{p.totals.scoreSum !== undefined ? `${pointsSum10(p.totals.scoreSum)} 分` : points10(p.totals.average)}</b> · 均分 <b>{points10(p.totals.average)}</b> · {yuan(p.totals.cost)}</div>
                <h5>成员排行</h5>
                {p.members.length ? <ul>{p.members.slice(0, 5).map(member => <li key={member.name}>{member.name} · {member.scoreSum !== undefined ? `总分 ${pointsSum10(member.scoreSum)} · ` : ''}均分 {points10(member.average)} · 任务 {member.doneTasks ?? member.tasks}</li>)}</ul> : <div className="muted">当天没有成员用量</div>}
                <h5>价值分布</h5>
                <div>A {p.grades.A} · B {p.grades.B} · C {p.grades.C} · D {p.grades.D}{p.grades.pending ? ` · 待评估 ${p.grades.pending}` : ''}</div>
                {p.attention.length > 0 && (
                  <>
                    <h5>需要关注</h5>
                    <ul>{p.attention.map((item, index) => <li key={index}>{describeAttention(item, { timezone: view.timezone, day: '当天' }).title}</li>)}</ul>
                  </>
                )}
              </div>
              <div className="feishu-foot"><span className="btn primary" style={{ minHeight: 32 }}>查看团队总览</span></div>
            </div>
          </div>
        </section>
      </div>

      <div className="grid-73">
        <section className="panel">
          <div className="panel-head"><h3>发送记录</h3><span className="muted">最近 20 条</span></div>
          {view.outbox.length === 0 ? <div className="panel-body"><div className="viz-empty">还没有发送记录</div></div> : (
            <div className="table-wrap">
              <table>
                <thead><tr><th>时间</th><th>内容</th><th>状态</th><th>说明</th><th className="r">操作</th></tr></thead>
                <tbody>{view.outbox.map(item => {
                  const [label, tone] = OUTBOX_STATUS[item.status];
                  return (
                    <tr key={item.id}>
                      <td className="num" style={{ whiteSpace: 'nowrap' }}>{shanghaiTime(item.sentAt ?? item.createdAt)}</td>
                      <td className="cell-title">{item.title}</td>
                      <td><span className={`bd ${tone}`}>{label}</span></td>
                      <td style={{ color: 'var(--sub)', fontSize: 12 }}>{item.lastError ?? (item.attempts > 1 ? `第 ${item.attempts} 次发送成功` : '—')}</td>
                      <td className="r">{(item.status === 'failed' || item.status === 'unknown') && (confirmRetry === item.id ? (
                        <div className="row-actions" style={{ justifyContent: 'flex-end' }}>
                          {item.status === 'unknown' && <span className="muted">{item.channel === 'email' ? '确认收件箱没有收到再重发' : item.channel === 'feishu_dm' ? '确认本人没有收到再重发' : '确认群里没有收到再重发'}</span>}
                          <button className="btn sm" type="button" onClick={() => setConfirmRetry(null)}>取消</button>
                          <button className="btn sm solid" type="button" disabled={busy} onClick={() => void act(async () => {
                            await api(`/api/push/outbox/${item.id}/retry`, { method: 'POST' });
                            setConfirmRetry(null);
                          }, '重发失败，请稍后重试')}>确认重发</button>
                        </div>
                      ) : <button className="btn sm" type="button" disabled={busy || !channelAvailable(item.channel, view)} onClick={() => setConfirmRetry(item.id)}>重发</button>)}</td>
                    </tr>
                  );
                })}</tbody>
              </table>
            </div>
          )}
        </section>

        <section className="panel">
          <div className="panel-head"><h3>渠道与预算</h3></div>
          <div className="panel-body kv" style={{ gridTemplateColumns: '1fr auto' }}>
            <span>飞书群机器人</span>{view.channels.feishuBot ? <span className="bd green">已接通</span> : <span className="bd gray">未接通</span>}
            <span>飞书私聊（自建应用）</span>{view.channels.feishuApp ? <span className="bd green">已配置</span> : <span className="bd gray">未接通</span>}
            <span>飞书卡片交互</span>{view.channels.cardCallbacks ? <span className="bd green">已配置</span> : <span className="bd gray">未启用</span>}
            <span>邮件</span>{view.channels.email ? <span className="bd green">已配置</span> : <span className="bd gray">未接通</span>}
            {view.llm && <><span>今日模型额度</span><span className={`bd ${view.llm.enabled && !view.llm.remaining ? 'amber' : 'gray'}`}>{!view.llm.enabled ? '未启用' : !view.llm.remaining ? `今日模型额度已用尽（${view.llm.used} / ${view.llm.limit}）` : `已用 ${view.llm.used} / ${view.llm.limit}`}</span></>}
          </div>
          <div className="panel-body stack" style={{ paddingTop: 0 }}>
            {view.channels.feishuApp && (
              <>
                <div className="muted">已绑定 {view.memberBindings?.bound ?? 0} / {view.memberBindings?.total ?? 0} 人</div>
                {view.memberBindings?.members.filter(member => member.state !== 'bound').slice(0, 5).map(member => (
                  <div className="muted" key={member.id}>{member.name}：{{ missing_email: '未设置邮箱', not_found: '未匹配飞书账号', not_synced: '待同步', bound: '已绑定' }[member.state]}</div>
                ))}
                <button className="btn" type="button" disabled={busy} onClick={() => void act(() => api('/api/push/feishu/sync', { method: 'POST' }), '同步飞书成员失败，请检查应用权限')}>同步飞书成员</button>
              </>
            )}
            {view.channels.feishuBot
              ? <button className="btn" type="button" disabled={busy} onClick={() => void act(() => api('/api/push/test', { method: 'POST' }), '测试消息发送失败，请查看发送记录')}>发送测试消息</button>
              : <div className="muted">在服务端环境变量配置 BOSS_FEISHU_BOT_WEBHOOK 并重启后接通</div>}
            <form className="row-actions" onSubmit={saveBudget}>
              <label className="field" style={{ flex: 1 }}>
                单人单日成本上限（元）
                <input className="input" inputMode="decimal" placeholder="未设置" value={budget} onChange={event => setBudget(event.target.value)} />
              </label>
              <button className="btn" type="submit" disabled={busy} aria-label="保存成本上限" style={{ alignSelf: 'flex-end' }}>保存</button>
            </form>
          </div>
        </section>
      </div>
    </>
  );
}
