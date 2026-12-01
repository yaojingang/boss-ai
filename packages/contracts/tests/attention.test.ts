import { describe, expect, it } from 'vitest';
import { describeAttention, localTime } from '../src/attention.js';

describe('attention wording', () => {
  it('describes each kind with the prototype’s tag and tone', () => {
    expect(describeAttention({ kind: 'collector', memberId: 'm', name: '销售员工', hours: 48, lastSyncAt: '2026-11-07T08:00:00Z' })).toEqual({
      tone: 'red', tag: '风险', title: '销售员工的采集器 48 小时未同步', detail: '最近同步 11-07 16:00，今天的用量与日报可能不完整。',
    });
    expect(describeAttention({ kind: 'collector', memberId: 'm', name: '新同事', hours: null, lastSyncAt: null }).title).toBe('新同事的采集器尚未同步');
    expect(describeAttention({ kind: 'subagent', memberId: 'm', name: 'Acme 管理员', project: 'GEOFlow', share: 0.62, subShare: 0.914 })).toEqual({
      tone: 'amber', tag: '成本', title: 'GEOFlow 子 Agent 会话偏多', detail: '今天 GEOFlow 占Acme 管理员 Token 的 62%，其中子 Agent 线程占 91%，多为无用户指令的自动执行。',
    });
    expect(describeAttention({ kind: 'cache', share: 0.976 })).toMatchObject({ tone: 'blue', tag: '口径', title: '缓存读取占 98%' });
    expect(describeAttention({ kind: 'pending', count: 3 })).toMatchObject({ tone: 'gray', tag: '评估', title: '3 项任务待评估' });
  });

  it('uses “当天” and the organisation’s time zone for next-day summaries', () => {
    const item = { kind: 'collector' as const, memberId: 'm', name: '销售员工', hours: 30, lastSyncAt: '2026-11-07T08:00:00Z' };
    expect(describeAttention(item, { timezone: 'UTC', day: '当天' }).detail).toBe('最近同步 11-07 08:00，当天的用量与日报可能不完整。');
  });

  it('formats a missing time as a dash', () => {
    expect(localTime(null, 'Asia/Shanghai')).toBe('—');
  });
});
