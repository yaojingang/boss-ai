import { costCaption } from '../../../packages/contracts/src/pricing.js';
import { colorOfTool, labelOfTool, USAGE_TOOLS } from '../../../packages/contracts/src/collector.js';
import { useEffect, useRef, useState } from 'react';
import { Empty, Legend } from './charts/basic.js';
import { describeAttention, type AttentionItem } from '../../../packages/contracts/src/attention.js';
import { toolTokensOf, useResource, type DashboardTask, type DashboardTaskFeed, type TaskStatistics, type OverviewExtra, type Summary } from './dashboard-data.js';
import { points10, pointsSum10, shortDate, tokens, yuan } from './format.js';
import { TokenValue } from './token-value.js';
import { StackBars } from './stack-bars.js';
import { useNavigate } from 'react-router-dom';
import { useAuth } from './auth.js';
import { Icon } from './icons.js';
import { api, ApiError } from './api.js';

const WEEK = ['日', '一', '二', '三', '四', '五', '六'];
const dayLabel = (date: string) => `${shortDate(date)} 周${WEEK[new Date(`${date}T00:00:00Z`).getUTCDay()]}`;

const ALL_TOOLS = USAGE_TOOLS.map(key => ({ key: key as string, label: labelOfTool(key), color: colorOfTool(key) }));

/** 团队总览：今日成员用量、任务价值、近 7 天 Token 与需要关注事项。 */
export function OverviewPage() {
  const navigate = useNavigate();
  const { me } = useAuth();
  const openDigest = (memberId: string) => navigate(memberId === me.member.id ? '/digest' : `/digest?member=${memberId}`);
  const [revision, setRevision] = useState(0);
  const [collecting, setCollecting] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [digestConfirmed, setDigestConfirmed] = useState(false);
  const [collectionError, setCollectionError] = useState<string | null>(null);
  const acting = useRef(false);
  const refreshRequest = useRef(0);
  useEffect(() => {
    acting.current = false;
    setCollecting(false);
    setGenerating(false);
    setCollectionError(null);
    setDigestConfirmed(false);
    return () => { refreshRequest.current += 1; };
  }, [me.member.id]);
  const summary = useResource<Summary>('/api/dashboard?days=7', revision, me.member.id);
  const feed = useResource<DashboardTaskFeed>('/api/dashboard/tasks?days=7', revision, me.member.id);
  const extra = useResource<OverviewExtra>('/api/overview', revision, me.member.id);
  const loading = [summary, feed, extra].some(resource => resource.state === 'loading');
  const failed = [summary, feed, extra].some(resource => resource.state === 'error');
  const more = extra.data ?? null;
  const connected = new Map(more?.members.map(member => [member.id, member.connected]) ?? []);
  const data = summary.data ?? null;
  const todayTasks = feed.data && data ? feed.data.items.filter(task => task.date === data.range.to) : null;
  const todayDone = (todayTasks ?? []).filter(task => !task.private && task.status !== 'doing' && task.type !== '个人与行政');
  const todayDoneScored = todayDone.filter(task => task.score !== null);
  const statistics = feed.data?.statistics;
  const todayStat = statistics?.days.find(row=>row.date===data?.range.to);
  const count = todayStat?.doneCount ?? todayDone.length;
  const totalCount = todayStat?.count ?? todayTasks?.length ?? 0;
  const todayScoreSum = todayStat?.doneScoreSum ?? todayDoneScored.reduce((sum, task) => sum + task.score!, 0);
  const todayDoneScoredCount = todayStat?.doneScored ?? todayDoneScored.length;
  const avg = todayDoneScoredCount > 0 ? todayScoreSum / todayDoneScoredCount : null;
  const monthMemberById = new Map((more?.monthSummary?.members ?? []).map(row => [row.id, row]));
  const tasksOf = (memberId: string) => (todayTasks ?? []).filter(task => task.memberId === memberId);
  const members = data?.members ?? [];
  const todayTotal = members.reduce((sum, member) => sum + member.today.total, 0);
  const todayCost = members.reduce((sum, member) => sum + member.today.cost, 0);
  const active = members.filter(member => member.today.total > 0).length;
  const humans = members.filter(member => member.kind === 'human').length;
  const refresh = async () => {
    if (acting.current || loading) return;
    const request = ++refreshRequest.current;
    const memberId = me.member.id;
    const isCurrent = () => request === refreshRequest.current;
    acting.current = true;
    setCollecting(true);
    setCollectionError(null);
    setDigestConfirmed(false);
    let synced = false;
    try {
      if (window.location.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]', '::1'].includes(window.location.hostname)) {
        const result = await api<{ rejected: number }>('/api/collector/sync', { method: 'POST' });
        if (!isCurrent()) return;
        if (result.rejected > 0) setCollectionError('部分日志同步失败，已更新成功上传的数据，请重试');
      }
      synced = true;
      setGenerating(true);
      const today = await api<{ date: string; member: { id: string }; digest: { status: 'draft' | 'confirmed' } | null }>('/api/digests');
      if (!isCurrent()) return;
      if (today.member.id !== memberId) {
        setCollectionError('登录账号已变更，请刷新页面后重试');
        return;
      }
      if (today.digest?.status === 'confirmed') setDigestConfirmed(true);
      else {
        const generated = await api<{ digest?: { status: 'draft' | 'confirmed' } }>('/api/digests/generate', { method: 'POST', body: { date: today.date, memberId } });
        if (!isCurrent()) return;
        setDigestConfirmed(generated.digest?.status === 'confirmed');
      }
      setRevision(value => value + 1);
    } catch (error) {
      if (!isCurrent()) return;
      const code = error instanceof ApiError ? error.code : '';
      if (synced) {
        setCollectionError(code === 'RATE_LIMITED' ? '任务与日报生成过于频繁，请稍后重试' : '任务与日报更新失败，请重试');
        setRevision(value => value + 1);
      } else setCollectionError(code === 'LOCAL_COLLECTOR_NOT_CONFIGURED' ? '本机采集未启用，请先配置并配对采集器'
        : code === 'LOCAL_COLLECTOR_BUSY' ? '采集器正在同步，请稍后重试'
          : code === 'NOT_FOUND' ? '当前账号未绑定本机采集器，请使用绑定账号登录'
            : '日志同步失败，请稍后重试');
    } finally {
      if (isCurrent()) {
        acting.current = false;
        setCollecting(false);
        setGenerating(false);
      }
    }
  };

  return (
    <>
      <div className="bar">
        <span className="muted" role="status">{revision > 0 && !loading && !collecting && !collectionError ? failed ? '刷新失败，请重试' : digestConfirmed ? '用量已刷新，已保留确认日报' : '数据已刷新' : ''}</span>
        <button className="btn" type="button" aria-label="刷新数据" aria-busy={loading || collecting} disabled={loading || collecting} onClick={() => void refresh()}>
          <Icon name="refresh" />{generating ? '更新任务与日报中…' : collecting ? '采集并同步中…' : loading && revision > 0 ? '刷新中…' : '刷新数据'}
        </button>
      </div>
      {collectionError && <div className="info form-error" role="alert">{collectionError}</div>}
      {summary.state === 'error' && <div className="info form-error" role="alert">总览数据加载失败，请稍后重试</div>}
      {feed.state === 'error' && <div className="info form-error" role="alert">任务数据加载失败，请刷新重试</div>}
      <div className="metrics" aria-busy={!data}>
        <div className="metric"><span>今日团队 Token</span><strong>{data ? <TokenValue value={todayTotal} /> : '—'}</strong><small>{data ? `${members.length} 名成员` : ' '}</small></div>
        <div className="metric"><span>等价成本</span><strong>{data ? yuan(todayCost) : '—'}</strong><small>{costCaption(data?.todayPrice??data?.price??{sample:true})}</small></div>
        <div className="metric"><span>活跃成员</span><strong>{data ? <>{active}<em>/ {members.length}</em></> : '—'}</strong><small>{data ? `人 ${humans} · Agent ${members.length - humans}` : ' '}</small></div>
        <div className="metric"><span>今日完成任务</span><strong>{todayTasks ? <>{count}<em>项</em></> : '—'}</strong><small>{todayTasks ? `共 ${totalCount} 项 · 含 Agent` : '含 Agent 任务'}</small></div>
        <div className="metric"><span>今日任务总分</span><strong>{todayDoneScoredCount ? <>{pointsSum10(todayScoreSum)}<em>分</em></> : '—'}</strong><small>{avg === null ? (todayTasks?.length ? '待评估（满分 10/项）' : '满分 10/项') : `均分 ${points10(avg)} / 10`}{more?.monthSummary ? ` · 本月 ${pointsSum10(more.monthSummary.doneScoreSum)} 分` : ''}</small></div>
        <div className="metric"><span>日报推送</span><strong title={more?.push.delivery === 'not_connected' ? '推送渠道尚未接通，到时不会发送' : undefined}>{more ? pushTime(more) : '—'}</strong><small>{more ? pushNote(more) : ' '}</small></div>
      </div>

      <section className="panel">
        <div className="panel-head"><h3>成员今日</h3><span className="muted">{data ? `${dayLabel(data.range.to)} · 点击成员查看日报` : ''}</span></div>
        <div className="table-wrap">
          <table>
            <thead><tr><th>成员</th><th>工具</th><th className="r">Token</th><th className="r">等价成本</th><th className="r">完成任务</th><th className="r">今日总分</th><th className="r">均分(/10)</th><th className="r">本月总分</th><th className="r">单任务成本</th><th>日报</th></tr></thead>
            <tbody>
              {members.map(member => {
                const tools = ALL_TOOLS.filter(tool => toolTokensOf(member.today, tool.key) > 0).map(tool => tool.label);
                return (
                  <tr key={member.id} className="click" onClick={() => openDigest(member.id)}>
                    <td><div className="who"><span className={`avatar ${member.kind === 'agent' ? 'agent' : ''}`}>{member.name.slice(0, 1)}</span><div><div className="cell-title">{member.name}</div><div className="cell-sub">{member.kind === 'agent' ? 'Agent 员工' : member.department ?? '未分配部门'}</div></div></div></td>
                    <td>{tools.length ? tools.join(' · ') : '—'}</td>
                    <td className="r">{member.today.total ? tokens(member.today.total) : '—'}</td>
                    <td className="r">{member.today.total ? yuan(member.today.cost) : '—'}</td>
                    <MemberToday tasks={tasksOf(member.id)} statistics={statistics?.memberDays.find(row=>row.memberId===member.id && row.date===data?.range.to)} monthStat={monthMemberById.get(member.id)} />
                    <td>{member.digest === 'confirmed' ? <span className="bd green">已确认</span>
                      : member.digest === 'draft' ? <span className="bd blue">草稿</span>
                        : connected.get(member.id) === false ? <span className="bd gray">未接入</span> : <span className="bd gray">未生成</span>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {!data && summary.state === 'loading' && <div className="panel-body"><div className="viz-empty" aria-busy="true">加载中</div></div>}
      </section>

      <div className="grid-73">
        <section className="panel">
          {(() => {
            const series = ALL_TOOLS.filter(tool =>
              tool.key === 'codex' || tool.key === 'claude_code' || tool.key === 'api'
              || (data?.daily.some(day => toolTokensOf(day, tool.key) > 0) ?? false),
            );
            return (
              <>
                <div className="panel-head">
                  <div><h3>近 7 天 Token</h3><div className="muted" style={{ marginTop: 4 }}>{members.length === 1 ? members[0]!.name : '全部成员'} · 按工具</div></div>
                  <Legend items={series.map(tool => [tool.label, tool.color] as const)} />
                </div>
                <div className="panel-body">
                  {data ? (
                    <StackBars
                      rows={data.daily.map(day => Object.fromEntries(ALL_TOOLS.map(tool => [tool.key, toolTokensOf(day, tool.key)])) as Record<string, number>)}
                      series={series.map(tool => ({ key: tool.key, label: tool.label, color: tool.color }))}
                      labels={data.daily.map(day => shortDate(day.date))}
                      label="近 7 天 Token"
                    />
                  ) : <div className="viz-empty" aria-busy="true">加载中</div>}
                </div>
              </>
            );
          })()}
        </section>
        <section className="panel" aria-busy={!more}>
          <div className="panel-head"><h3>需要关注</h3>{more && more.attention.length > 0 && <span className="count">{more.attention.length}</span>}</div>
          {extra.state === 'error' && <div className="panel-body"><Empty>需要关注事项加载失败，请稍后重试</Empty></div>}
          {extra.state === 'loading' && <div className="panel-body"><div className="viz-empty" aria-busy="true">加载中</div></div>}
          {more && more.attention.length === 0 && <div className="panel-body"><Empty>今天没有需要关注的事项</Empty></div>}
          {more?.attention.map(item => {
            const { tone, tag, title, detail } = describeAttention(item);
            return (
              <div className="todo-group attention" key={attentionKey(item)}>
                <h4><span className={`bd ${tone}`}>{tag}</span><span className="attention-title">{title}</span></h4>
                <div className="muted attention-detail">{detail}</div>
              </div>
            );
          })}
        </section>
      </div>
    </>
  );
}

function MemberToday({ tasks, statistics, monthStat }: { tasks: readonly DashboardTask[]; statistics?: TaskStatistics | undefined; monthStat?: { doneCount: number; doneScoreSum: number } | undefined }) {
  const doneList = tasks.filter(task => !task.private && task.status !== 'doing' && task.type !== '个人与行政');
  const doneScoredList = doneList.filter(task => task.score !== null);
  const cost = statistics?.cost ?? tasks.reduce((sum, task) => sum + task.cost, 0);
  const count = statistics?.count ?? tasks.length;
  const doneCount = statistics?.doneCount ?? doneList.length;
  const doneScored = statistics?.doneScored ?? doneScoredList.length;
  const doneScoreSum = statistics?.doneScoreSum ?? doneScoredList.reduce((sum, task) => sum + task.score!, 0);
  const avg = doneScored > 0 ? doneScoreSum / doneScored : null;
  return (
    <>
      <td className="r num">{doneCount || '—'}</td>
      <td className="r num"><b>{doneScored ? pointsSum10(doneScoreSum) : '—'}</b></td>
      <td className="r num">{avg === null ? '—' : points10(avg)}</td>
      <td className="r num">{monthStat && monthStat.doneCount > 0 ? `${pointsSum10(monthStat.doneScoreSum)}（${monthStat.doneCount}项）` : '—'}</td>
      <td className="r">{count ? yuan(cost / count) : '—'}</td>
    </>
  );
}

/** 渠道接入前在时间后用小号灰字如实标注“未接通”，其余与原型一致。 */
function pushTime({ push }: OverviewExtra) {
  if (!push.memberDigest.enabled) return '停用';
  return push.delivery !== 'connected' ? <>{push.memberDigest.time}<em>{push.delivery === 'not_bound' ? '未绑定' : '未接通'}</em></> : push.memberDigest.time;
}

function pushNote({ push }: OverviewExtra) {
  return push.teamDigest.enabled ? `团队汇总次日 ${push.teamDigest.time}${push.teamDelivery==='not_connected' ? ' · 未接通' : ''}` : '团队汇总停用';
}

function attentionKey(item: AttentionItem): string {
  if (item.kind === 'gateway') return `gateway-${item.memberId}-${item.date}-${item.model}`;
  if (item.kind === 'subagent') return `subagent-${item.memberId}-${item.project}`;
  return `${item.kind}-${'memberId' in item ? item.memberId : ''}`;
}
