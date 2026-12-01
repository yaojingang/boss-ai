import type { PoolClient } from 'pg';

export interface PushSchedule {
  readonly memberDigest: { readonly time: string; readonly enabled: boolean };
  readonly teamDigest: { readonly time: string; readonly enabled: boolean };
  readonly delivery: 'not_connected' | 'not_bound' | 'connected';
  readonly teamDelivery?: 'not_connected' | 'connected';
}

export type PushSchedulePort = (client: PoolClient, memberId: string) => Promise<PushSchedule>;

/** 在已设置组织上下文的事务内读取员工日报与团队汇总的推送时间（组织时区，HH:mm）。 */
export async function readPushSchedule(client: PoolClient): Promise<PushSchedule> {
  const { rows } = await client.query<{ kind: string; time: string | null; enabled: boolean }>(
    "SELECT kind, to_char(local_time, 'HH24:MI') AS time, enabled FROM boss.push_rules WHERE kind IN ('member_digest', 'team_digest')");
  const rule = (kind: string) => {
    const row = rows.find(item => item.kind === kind);
    return { time: row?.time ?? '—', enabled: row?.enabled ?? false };
  };
  return { memberDigest: rule('member_digest'), teamDigest: rule('team_digest'), delivery: 'not_connected' };
}
