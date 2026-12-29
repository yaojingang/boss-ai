import type { DigestCardSnapshot, DigestCardValue } from '../../contracts/src/digest-cards.js';
import { costCaption,type CostBasis } from '../../contracts/src/pricing.js';
import { describeAttention, type AttentionItem } from '../../contracts/src/attention.js';
import { formatPoints10 } from '../../contracts/src/tasks.js';

/** 团队日报汇总：私人任务不计入；排行按已完成工作任务总分、再按均分与等价成本。 */
export interface TeamSummary {
  readonly pricing?:CostBasis;
  readonly date: string;
  readonly timezone: string;
  readonly totals: { readonly tokens: number; readonly cost: number; readonly tasks: number; readonly doneTasks?: number; readonly scoreSum?: number; readonly average: number | null };
  readonly members: readonly { readonly name: string; readonly tokens: number; readonly cost: number; readonly tasks: number; readonly doneTasks?: number; readonly scoreSum?: number; readonly average: number | null }[];
  readonly grades: { readonly A: number; readonly B: number; readonly C: number; readonly D: number; readonly pending: number };
  readonly attention: readonly AttentionItem[];
}

export interface FeishuCard {
  readonly config: { readonly wide_screen_mode: true; readonly update_multi?: false };
  readonly header: { readonly template: string; readonly title: { readonly tag: 'plain_text'; readonly content: string } };
  readonly elements: readonly unknown[];
}

const WEEK = ['日', '一', '二', '三', '四', '五', '六'];
export const dayTitle = (date: string) => `${date.slice(5).replace('-', '/')} 周${WEEK[new Date(`${date}T00:00:00Z`).getUTCDay()]}`;
export const yuan = (fen: number) => `¥${Math.round(fen / 100).toLocaleString('en-US')}`;
export function tokens(value: number): string {
  if (value >= 1e8) return `${(value / 1e8).toFixed(2)} 亿`;
  if (value >= 1e4) return `${value >= 1e7 ? Math.round(value / 1e4) : (value / 1e4).toFixed(1)} 万`;
  return String(Math.round(value));
}
/** 飞书 lark_md 中转义成员名、项目名等外部文本，避免被解析为格式或链接。 */
export const md = (text: string) => text.replace(/([\\*_~`[\]()<>#|])/g, '\\$1');

const markdown = (content: string) => ({ tag: 'div', text: { tag: 'lark_md', content } });
const field = (label: string, value: string) => ({ is_short: true, text: { tag: 'lark_md', content: `**${label}**\n${value}` } });
const note = (content: string) => ({ tag: 'note', elements: [{ tag: 'plain_text', content }] });
const open = (url: string | null, label = '打开 BOSS AI') => (url ? [{ tag: 'action', actions: [{ tag: 'button', type: 'primary', text: { tag: 'plain_text', content: label }, url }] }] : []);
const card = (template: string, title: string, elements: unknown[]): FeishuCard => ({ config: { wide_screen_mode: true }, header: { template, title: { tag: 'plain_text', content: title } }, elements });

export const RANK_LIMIT = 10;

/** 团队日报汇总卡片：总量、10 分制任务总分、成员排行、价值分布、需要关注事项。 */
export function teamDigestCard(summary: TeamSummary, appUrl: string | null): FeishuCard {
  const ranked = summary.members.slice(0, RANK_LIMIT).map((member, index) => {
    const avgText = member.average === null ? '—' : `${formatPoints10(member.average)}/10`;
    const sumPart = member.scoreSum !== undefined ? `总分 ${formatPoints10(member.scoreSum)} · ` : '';
    const countPart = member.doneTasks !== undefined ? `完成 ${member.doneTasks}` : `任务 ${member.tasks}`;
    return `${index + 1}. **${md(member.name)}**　${sumPart}均分 ${avgText} · ${countPart} · ${yuan(member.cost)} · ${tokens(member.tokens)}`;
  });
  if (summary.members.length > RANK_LIMIT) ranked.push(`另有 ${summary.members.length - RANK_LIMIT} 人`);
  const { A, B, C, D, pending } = summary.grades;
  const attention = summary.attention.map(item => {
    const text = describeAttention(item, { timezone: summary.timezone, day: '当天' });
    return `**[${text.tag}] ${md(text.title)}**\n${md(text.detail)}`;
  });
  const totalTasksText = summary.totals.doneTasks !== undefined
    ? `${summary.totals.doneTasks} 项完成 / 共 ${summary.totals.tasks}`
    : String(summary.totals.tasks);
  const totalScoreText = summary.totals.scoreSum !== undefined
    ? `${formatPoints10(summary.totals.scoreSum)} 分${summary.totals.average !== null ? `（均 ${formatPoints10(summary.totals.average)}/10）` : ''}`
    : summary.totals.average === null ? '—' : `${formatPoints10(summary.totals.average)} / 10`;
  return card('blue', `团队日报 · ${dayTitle(summary.date)}`, [
    { tag: 'div', fields: [
      field('Token', tokens(summary.totals.tokens)), field('等价成本', yuan(summary.totals.cost)),
      field('任务', totalTasksText), field('任务总分（满分 10/项）', totalScoreText),
    ] },
    { tag: 'hr' },
    markdown(`**成员排行**\n${ranked.length ? ranked.join('\n') : '当天没有成员用量'}`),
    markdown(`**价值分布**\nA ${A} · B ${B} · C ${C} · D ${D}${pending ? ` · 待评估 ${pending}` : ''}`),
    ...(attention.length ? [{ tag: 'hr' }, markdown(`**需要关注**\n${attention.join('\n')}`)] : []),
    note('私人与行政不计入工作总分 · 等价成本'+costCaption(summary.pricing??{sample:true})),
    ...open(appUrl, '查看团队总览'),
  ]);
}

/** 预算告警卡片：单人单日等价成本超过阈值。 */
export function budgetAlertCard(alert: { name: string; date: string; cost: number; limit: number;pricing?:CostBasis }, appUrl: string | null): FeishuCard {
  return card('red', `预算告警 · ${alert.name}`, [
    markdown(`**${md(alert.name)}** ${dayTitle(alert.date)} 等价成本 **${yuan(alert.cost)}**，超过单人单日阈值 ${yuan(alert.limit)}。`),
    note('同一成员当天只提醒一次 · 等价成本'+costCaption(alert.pricing??{sample:true})),
    ...open(appUrl, '查看数据看板'),
  ]);
}

/** 测试消息：确认群机器人已接通。 */
export function testCard(sender: string, at: string, appUrl: string | null): FeishuCard {
  return card('green', 'BOSS AI 推送测试', [
    markdown(`由 **${md(sender)}** 于 ${at} 从“推送与总结”页发送。收到这条消息说明群机器人已接通。`),
    ...open(appUrl),
  ]);
}

/** 员工草稿：内容由该成员的非私人任务构造，不引用原始指令或模型的未过滤摘要；顶部附当日/本月任务数与总分。 */
export function memberDigestCard(
  input: {
    name: string;
    date: string;
    done: readonly string[];
    doing: readonly string[];
    next: readonly string[];
    stats?: {
      readonly doneCount: number;
      readonly doneScoreSum: number;
      readonly monthDoneCount?: number;
      readonly monthDoneScoreSum?: number;
    };
  },
  appUrl: string | null,
  interaction?: { outboxId: string; snapshot: DigestCardSnapshot },
): FeishuCard {
  const list = (title: string, items: readonly string[]) => markdown(`**${title}**\n${items.slice(0, 5).map(item => `• ${md(item)}`).join('\n') || '暂无'}`);
  const confirmed = interaction?.snapshot.status === 'confirmed';
  const value = (action: DigestCardValue['action']): DigestCardValue => ({ kind: 'digest', action, outboxId: interaction!.outboxId, revision: interaction!.snapshot.revision });
  const totalDoneCount = Math.max(input.done.length, input.stats?.doneCount ?? 0);
  const statsLine = input.stats
    ? markdown(
      `**工作统计**：今日完成 **${input.stats.doneCount}** 项 · 今日总分 **${formatPoints10(input.stats.doneScoreSum)}** 分`
      + (input.stats.monthDoneScoreSum !== undefined
        ? ` · 本月累计 **${formatPoints10(input.stats.monthDoneScoreSum)}** 分（${input.stats.monthDoneCount ?? 0} 项）`
        : ''),
    )
    : null;
  const moreHint = totalDoneCount > 5
    ? note(`另有 ${totalDoneCount - 5} 项已完成任务，点击下方按钮查看按项目分类的完整日志清单`)
    : null;
  const result = card(confirmed ? 'green' : 'blue', `我的日报${confirmed ? '已确认' : '草稿'} · ${dayTitle(input.date)}`, [
    markdown(`**${md(input.name)}**，${confirmed ? '你的日报已确认。' : '你的日报草稿已生成。'}`),
    ...(statsLine ? [statsLine] : []),
    list('已完成', input.done), list('进行中', input.doing), list('明日待办', input.next),
    ...(moreHint ? [moreHint] : []),
    note(interaction ? '私人事务已排除 · 卡片修改保存后需确认日报' : '私人事务已排除 · 请在网页核对、修改并确认日报'),
    ...(interaction && !confirmed ? [{ tag: 'action', actions: [callbackButton('确认', value('confirm'), 'primary'), callbackButton('修改', value('edit'))] }] : []),
    ...open(appUrl, '查看完整日志清单'),
  ]);
  return { ...result, config: { ...result.config, update_multi: false } };
}

function callbackButton(label: string, value: DigestCardValue, type = 'default') {
  return { tag: 'button', type, text: { tag: 'plain_text', content: label }, value };
}

/** JSON 1.0 表单：各输入不单独回调，提交按钮一次回传三类待办。 */
export function digestEditCard(name: string, date: string, outboxId: string, snapshot: DigestCardSnapshot, appUrl: string | null): FeishuCard {
  const value = (action: DigestCardValue['action']): DigestCardValue => ({ kind: 'digest', action, outboxId, revision: snapshot.revision });
  const fields = [['done', '已完成'], ['doing', '进行中'], ['next', '明日待办']] as const;
  return { ...card('blue', `修改日报 · ${dayTitle(date)}`, [
    markdown(`**${md(name)}**，每类最多五项，每项一行、最多六十字。`),
    { tag: 'form', name: 'digest_form', elements: [
      ...fields.map(([key, label]) => ({ tag: 'input', name: key, input_type: 'multiline_text', default_value: snapshot.todo[key].map(item => item.text).join('\n'), max_length: 304, label: { tag: 'plain_text', content: label }, label_position: 'top' })),
      { ...callbackButton('保存修改', value('save'), 'primary'), name: 'save', action_type: 'form_submit' },
    ] },
    { tag: 'action', actions: [callbackButton('取消修改', value('cancel'))] },
    ...open(appUrl, '查看我的日报'),
  ]), config: { wide_screen_mode: true, update_multi: false } };
}

/** 采集器失联提醒卡片：连续 2 个工作日无心跳时私聊提醒员工检查本机自启状态。 */
export function collectorOfflineCard(input: { name: string; date: string; devices: readonly string[] }, appUrl: string | null): FeishuCard {
  const names = input.devices.slice(0, 5).map(device => `• ${md(device)}`).join('\n');
  return card('amber', `采集器离线提醒 · ${dayTitle(input.date)}`, [
    markdown(`**${md(input.name)}**，你的 AI 工作台采集器已超过 2 个工作日未上报心跳：\n${names}`),
    markdown('请在本机终端运行 `boss-collector status` 检查状态，若已停止可执行 `boss-collector start --every 15m` 恢复自动同步。'),
    note('同一成员 3 天内最多提醒一次 · 仅在工作日发送'),
    ...open(appUrl, '打开采集器设置'),
  ]);
}
