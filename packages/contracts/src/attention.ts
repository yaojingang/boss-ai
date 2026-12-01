/** “需要关注”事项：团队总览与飞书团队汇总共用同一套结构与文案。 */
export type AttentionItem =
  | {readonly kind:'gateway';readonly memberId:string;readonly name:string;readonly date:string;readonly model:string;readonly difference:string}
  | { readonly kind: 'collector'; readonly memberId: string; readonly name: string; readonly hours: number | null; readonly lastSyncAt: string | null }
  | { readonly kind: 'subagent'; readonly memberId: string; readonly name: string; readonly project: string; readonly share: number; readonly subShare: number }
  | { readonly kind: 'cache'; readonly share: number }
  | { readonly kind: 'pending'; readonly count: number };

export interface AttentionText {
  /** 标签颜色沿用原型：风险红、成本琥珀、口径蓝、评估灰。 */
  readonly tone: 'red' | 'amber' | 'blue' | 'gray';
  readonly tag: string;
  readonly title: string;
  readonly detail: string;
}

const share = (value: number) => `${Math.round(value * 100)}%`;

/** 时间按组织时区显示为 MM-DD HH:mm。 */
export function localTime(iso: string | null, timezone: string): string {
  if (!iso) return '—';
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(iso));
  const part = (type: string) => parts.find(item => item.type === type)?.value ?? '';
  return `${part('month')}-${part('day')} ${part('hour')}:${part('minute')}`;
}

/** day：总览看当天用“今天”，次日推送的团队汇总用“当天”。 */
export function describeAttention(item: AttentionItem, { timezone = 'Asia/Shanghai', day = '今天' }: { timezone?: string; day?: '今天' | '当天' } = {}): AttentionText {
  switch (item.kind) {
    case 'gateway':return{tone:'blue',tag:'对账',title:`${item.name}的 Token 网关用量存在差额`,detail:`${item.date} · ${item.model} · 网关与本机相差 ${item.difference} Token，请在系统接入页核对。`};
    case 'collector':
      return item.hours === null
        ? { tone: 'red', tag: '风险', title: `${item.name}的采集器尚未同步`, detail: '设备已绑定但还没有上传用量，请在该电脑上运行同步。' }
        : { tone: 'red', tag: '风险', title: `${item.name}的采集器 ${item.hours} 小时未同步`, detail: `最近同步 ${localTime(item.lastSyncAt, timezone)}，${day}的用量与日报可能不完整。` };
    case 'subagent':
      return {
        tone: 'amber', tag: '成本', title: `${item.project} 子 Agent 会话偏多`,
        detail: `${day} ${item.project} 占${item.name} Token 的 ${share(item.share)}，其中子 Agent 线程占 ${share(item.subShare)}，多为无用户指令的自动执行。`,
      };
    case 'cache':
      return { tone: 'blue', tag: '口径', title: `缓存读取占 ${share(item.share)}`, detail: '总 Token 会高估实际消耗，比较成员时以等价成本为准。' };
    case 'pending':
      return { tone: 'gray', tag: '评估', title: `${item.count} 项任务待评估`, detail: '配置模型后由日报流水线自动评估价值分与等级。' };
  }
}
