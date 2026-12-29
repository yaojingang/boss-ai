import type { CostBasis, CostParts, PricePresentation } from '../../../packages/contracts/src/pricing.js';
import { labelOfTool, USAGE_TOOLS } from '../../../packages/contracts/src/collector.js';
import { useEffect, useState } from 'react';
import type { AttentionItem } from '../../../packages/contracts/src/attention.js';
import type { DashboardTaskStatistics } from '../../../packages/contracts/src/dashboard-tasks.js';
export type { DashboardTaskStatistics, TaskStatistics } from '../../../packages/contracts/src/dashboard-tasks.js';
import { api, ApiError } from './api.js';

export interface TokenRow { input: number; output: number; cacheRead: number; cacheWrite: number; total: number; cost: number }
export interface DayRow extends TokenRow { costParts?:CostParts; date: string; codex: number; claudeCode: number; api?: number; tools?: Partial<Record<string, number>>; sessions: number }
export interface MemberSummary {
  id: string; name: string; kind: 'human' | 'agent'; departmentId: string | null; department: string | null;
  totals: TokenRow; daily: number[]; tools: Partial<Record<string, number>> & { codex: number; claude_code: number; api?: number }; topModel: string | null;
  today: TokenRow & { sessions: number; codex: number; claudeCode: number; api?:number; tools?: Partial<Record<string, number>> };
  digest: 'draft' | 'confirmed' | null;
}
export interface Summary {
  range: { from: string; to: string; dates: string[]; effectiveDays?: number; month?: string; isCurrentMonth?: boolean };
  timezone: string;
  price: PricePresentation;
  todayPrice?:CostBasis;
  totals: TokenRow & { sessions: number };
  daily: DayRow[];
  models: { model: string; total: number }[];
  members: MemberSummary[];
  asOf: string | null;
}
export interface DashboardTask {
  id: string; memberId: string; date: string; title: string; project?: string; type: string | null; status: 'done' | 'doing';
  private?: boolean;
  tokens: number; cost: number; score: number | null; grade: 'A' | 'B' | 'C' | 'D' | null;
}
export interface DashboardTaskFeed { readonly items: DashboardTask[]; readonly statistics?: DashboardTaskStatistics }
export interface HourRow { date: string; hour: number; input: number; output: number; cacheRead: number; cacheWrite: number; total: number; codex: number; claudeCode: number; api?: number; tools?: Partial<Record<string, number>>; sessions: number }
export interface Hourly { dates: string[]; hours: HourRow[] }

export interface PushSchedule {
  memberDigest: { time: string; enabled: boolean };
  teamDigest: { time: string; enabled: boolean };
  delivery: 'not_connected' | 'not_bound' | 'connected';
  teamDelivery?: 'not_connected' | 'connected';
}
export interface OverviewExtra {
  date: string;
  push: PushSchedule;
  members: { id: string; connected: boolean; lastSyncAt: string | null }[];
  monthSummary?: {
    month: string;
    doneCount: number;
    doneScoreSum: number;
    members: { id: string; doneCount: number; doneScoreSum: number }[];
  };
  attention: AttentionItem[];
}

export type Load<T> = { state: 'loading' | 'error'; data?: T } | { state: 'ready'; data: T };

/** 按账号与接口保留刷新中的旧数据；切换范围或失去权限时清空，并忽略旧响应。 */
export function useResource<T>(path: string | null, revision = 0, retainFor?: string): Load<T> {
  const [result, setResult] = useState<{ path: string | null; revision: number; scope: string | undefined; load: Load<T> }>({ path, revision, scope: retainFor, load: { state: 'loading' } });
  useEffect(() => {
    if (!path) return;
    let active = true;
    setResult(previous => ({ path, revision, scope: retainFor, load: retainFor !== undefined && previous.scope === retainFor && previous.path === path && previous.load.data !== undefined
      ? { state: 'loading', data: previous.load.data } : { state: 'loading' } }));
    api<T>(path).then(data => active && setResult({ path, revision, scope: retainFor, load: { state: 'ready', data } }), problem => active && setResult(previous => ({ path, revision, scope: retainFor,
      load: retainFor !== undefined && previous.scope === retainFor && previous.load.data !== undefined
        && !(problem instanceof ApiError && [401, 403, 404].includes(problem.status)) ? { state: 'error', data: previous.load.data } : { state: 'error' },
    })));
    return () => {
      active = false;
    };
  }, [path, revision, retainFor]);
  if (result.path === path && result.revision === revision && result.scope === retainFor) return result.load;
  return retainFor !== undefined && result.scope === retainFor && result.path === path && result.load.data !== undefined ? { state: 'loading', data: result.load.data } : { state: 'loading' };
}

export const TOOL_KEYS = USAGE_TOOLS.map(key => ({ key: key as string, label: labelOfTool(key) }));

export function toolTokensOf(
  source: { codex?: number; claudeCode?: number; api?: number; tools?: Partial<Record<string, number>> },
  key: string,
): number {
  if (source.tools && source.tools[key] !== undefined) return source.tools[key] ?? 0;
  if (key === 'codex') return source.codex ?? 0;
  if (key === 'claude_code') return source.claudeCode ?? 0;
  if (key === 'api') return source.api ?? 0;
  return 0;
}
