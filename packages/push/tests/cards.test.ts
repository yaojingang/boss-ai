import { describe, expect, it } from 'vitest';
import { budgetAlertCard, digestEditCard, md, memberDigestCard, RANK_LIMIT, teamDigestCard, testCard, tokens, type TeamSummary } from '../src/cards.js';

const summary = (extra: Partial<TeamSummary> = {}): TeamSummary => ({
  date: '2026-11-09', timezone: 'Asia/Shanghai',
  totals: { tokens: 2_332_000_000, cost: 455_400, tasks: 43, average: 62 },
  members: [{ name: 'Acme 管理员', tokens: 2_332_000_000, cost: 455_400, tasks: 43, average: 62 }],
  grades: { A: 0, B: 20, C: 20, D: 3, pending: 0 },
  attention: [],
  ...extra,
});
const text = (card: unknown) => JSON.stringify(card);

describe('team digest card', () => {
  it('shows totals, ranking, grade distribution and a link to the overview', () => {
    const card = teamDigestCard(summary(), 'https://boss.example.com/overview');
    expect(card.header).toEqual({ template: 'blue', title: { tag: 'plain_text', content: '团队日报 · 11/09 周一' } });
    expect(text(card)).toContain('**Token**\\n23.32 亿');
    expect(text(card)).toContain('**等价成本**\\n¥4,554');
    expect(text(card)).toContain('1. **Acme 管理员**　均分 6.2/10 · 任务 43 · ¥4,554 · 23.32 亿');
    expect(text(card)).toContain('A 0 · B 20 · C 20 · D 3');
    expect(text(card)).toContain('"url":"https://boss.example.com/overview"');
    expect(text(card)).not.toContain('需要关注');
  });

  it('lists attention items with “当天” wording and omits the link without an app URL', () => {
    const card = teamDigestCard(summary({ attention: [{ kind: 'subagent', memberId: 'm', name: 'Acme 管理员', project: 'geo_flow', share: 0.6, subShare: 0.9 }] }), null);
    expect(text(card)).toContain('**[成本] geo\\\\_flow 子 Agent 会话偏多**');
    expect(text(card)).toContain('当天 geo\\\\_flow 占Acme 管理员 Token 的 60%');
    expect(text(card)).not.toContain('"tag":"action"');
  });

  it('caps the ranking at ten members', () => {
    const members = Array.from({ length: 12 }, (_, i) => ({ name: `成员${i}`, tokens: 1, cost: 0, tasks: 0, average: null }));
    expect(text(teamDigestCard(summary({ members }), null))).toContain(`另有 ${12 - RANK_LIMIT} 人`);
  });

  it('handles no usage, unassessed tasks and names containing Markdown and mention syntax', () => {
    const empty = text(teamDigestCard(summary({ members: [], totals: { tokens: 0, cost: 0, tasks: 0, average: null }, grades: { A: 0, B: 0, C: 0, D: 0, pending: 2 } }), null));
    expect(empty).toContain('当天没有成员用量');
    expect(empty).toContain('待评估 2');
    const name = '[Acme](https://example.com) <at id=all></at> *研发*';
    const member = { name, tokens: 1, cost: 0, tasks: 1, average: null };
    const card = teamDigestCard(summary({ members: [member] }), null);
    const ranking = card.elements[2] as { text: { content: string } };
    expect(ranking.text.content).toBe(`**成员排行**\n1. **${md(name)}**　均分 — · 任务 1 · ¥0 · 1`);
    expect(ranking.text.content).toContain('\\<at id=all\\>');
    expect(ranking.text.content).not.toContain('[Acme](');
  });
});

describe('other cards', () => {
  it('limits employee ToDo sections to five, shows daily and monthly total score stats, and escapes names and task titles', () => {
    const card = memberDigestCard({
      name: '*Acme*', date: '2026-11-10',
      done: Array.from({ length: 6 }, (_, i) => `[Task ${i}]`), doing: [], next: ['Next'],
      stats: { doneCount: 12, doneScoreSum: 845, monthDoneCount: 95, monthDoneScoreSum: 6420 },
    }, 'https://boss.example.com/digest');
    const value = text(card);
    expect(card.header.title.content).toBe('我的日报草稿 · 11/10 周二');
    expect(value).toContain('今日完成 **12** 项 · 今日总分 **84.5** 分 · 本月累计 **642** 分（95 项）');
    expect(value).toContain('另有 7 项已完成任务');
    expect(value).toContain('Task 4');
    expect(value).not.toContain('Task 5');
    expect(value).toContain('暂无');
    expect(value).toContain('https://boss.example.com/digest');
    expect(value).toContain('\\\\*Acme\\\\*');
  });
  it('formats a budget alert and a test message', () => {
    expect(text(budgetAlertCard({ name: '研发员工', date: '2026-11-10', cost: 32_000, limit: 30_000 }, null)))
      .toContain('**研发员工** 11/10 周二 等价成本 **¥320**，超过单人单日阈值 ¥300。');
    expect(testCard('Acme 管理员', '11-10 15:20', null).header.title.content).toBe('BOSS AI 推送测试');
  });

  it('escapes markdown in names and formats token counts', () => {
    expect(md('[链接](http://x) *粗*')).toBe('\\[链接\\]\\(http://x\\) \\*粗\\*');
    expect([tokens(950), tokens(15_000), tokens(99_120_000), tokens(2_332_000_000)]).toEqual(['950', '1.5 万', '9912 万', '23.32 亿']);
  });
});


describe('interactive private digest cards', () => {
  const snapshot = { revision: 'a'.repeat(64), status: 'draft' as const, hasPrivate: false, todo: { done: [{ text: '<at id=all></at>', tag: '' }], doing: [], next: [] } };
  const outboxId = '00000000-0000-4000-8000-000000000001';
  it('uses JSON 1.0 callback button values, private updates and a completed state without action callbacks', () => {
    const input = { name: '*Staff*', date: '2026-11-13', done: ['Public'], doing: [], next: [] };
    const draft = memberDigestCard(input, null, { outboxId, snapshot });
    expect(draft.config.update_multi).toBe(false);
    const actions = (draft.elements.find(element => (element as {tag:string}).tag === 'action') as {actions:{value:unknown}[]}).actions;
    expect(actions.map(action => action.value)).toEqual(['confirm','edit'].map(action => ({kind:'digest',action,outboxId,revision:snapshot.revision})));
    const confirmed = memberDigestCard(input, null, { outboxId, snapshot: {...snapshot, status:'confirmed'} });
    expect(confirmed.header.title.content).toContain('已确认');
    expect(text(confirmed)).not.toContain('"kind":"digest"');
    expect(text(memberDigestCard(input,null))).not.toContain('"kind":"digest"');
  });
  it('prepopulates three multiline inputs and submits them together, with cancellation outside the form', () => {
    const edit = digestEditCard('*Staff*','2026-11-13',outboxId,snapshot,'https://boss.example.com/digest');
    expect(edit.config.update_multi).toBe(false);
    const form = edit.elements[1] as {tag:string;name:string;elements:{tag:string;name:string;default_value?:string;input_type?:string;action_type?:string;value?:unknown}[]};
    expect(form.tag).toBe('form');
    expect(form.elements.slice(0,3).map(element => [element.tag,element.name,element.input_type,element.default_value])).toEqual([['input','done','multiline_text','<at id=all></at>'],['input','doing','multiline_text',''],['input','next','multiline_text','']]);
    expect(form.elements[3]).toMatchObject({tag:'button',name:'save',action_type:'form_submit',value:{action:'save',outboxId,revision:snapshot.revision}});
    expect(text(edit.elements[2])).toContain('"action":"cancel"');
    expect(text(edit)).toContain('https://boss.example.com/digest');
  });
});
