import type { OkrHealth, OkrLevel, OkrMode, OkrTaskStatus } from './okr.js';

export type DashboardOkrScope = 'company' | 'team' | 'personal';

export interface DashboardOkrWorkMetrics {
  /** 关联到该节点（含下级对齐目标汇总）的可见日常任务数。 */
  readonly linkedTasks: number;
  /** 关联日常任务的 Token 合计。 */
  readonly tokens: number;
  /** 关联日常任务的等价成本（分）。 */
  readonly cost: number;
  /** 已评估关联日常任务数。 */
  readonly scoredTasks: number;
  /** 关联日常任务平均价值分（0–100 十分位内部口径，前端按 10 分制展示）。 */
  readonly avgScore: number | null;
  /** 关联已完成工作任务的价值总分（0–100 十分位精确整数和）。 */
  readonly scoreSum?: number;
  /** 关联日常任务中 A 级数量。 */
  readonly aCount: number;
}

export interface DashboardOkrKrItem {
  readonly id: string;
  readonly objectiveId: string;
  readonly title: string;
  readonly ownerId: string;
  readonly ownerName: string;
  readonly mode: OkrMode;
  readonly unit: string;
  readonly baseline: number;
  readonly target: number;
  readonly current: number;
  readonly progress: number;
  readonly health: OkrHealth;
  readonly updatedDate: string | null;
  readonly projectCount: number;
  /** 该 KR 下有效关键项目的平均执行进度（无项目或待拆解为 null）。 */
  readonly executionProgress: number | null;
  readonly activeTaskCount: number;
  readonly doneTaskCount: number;
  readonly attentionCount: number;
  readonly work: DashboardOkrWorkMetrics;
}

export interface DashboardOkrObjectiveItem {
  readonly id: string;
  readonly title: string;
  readonly level: OkrLevel;
  readonly departmentId: string | null;
  readonly departmentName: string | null;
  readonly ownerId: string;
  readonly ownerName: string;
  readonly status: 'draft' | 'active' | 'closed' | 'archived';
  readonly health: OkrHealth;
  readonly progress: number | null;
  /** 上级对齐路径（部门/个人目标对齐到上级 KR 时展示）。 */
  readonly alignedParent: {
    readonly objectiveId: string;
    readonly objectiveTitle: string;
    readonly krId: string;
    readonly krTitle: string;
  } | null;
  /** 下级对齐到本目标 KR 的可见子目标数。 */
  readonly alignedChildCount: number;
  readonly projectCount: number;
  readonly executionProgress: number | null;
  readonly attentionCount: number;
  readonly work: DashboardOkrWorkMetrics;
  readonly keyResults: readonly DashboardOkrKrItem[];
}

export interface DashboardOkrKeyTaskItem {
  readonly id: string;
  readonly projectId: string;
  readonly projectTitle: string;
  readonly objectiveId: string;
  readonly objectiveTitle: string;
  readonly krTitle: string;
  readonly title: string;
  readonly assigneeId: string;
  readonly assigneeName: string;
  readonly kind: 'task' | 'milestone';
  readonly startDate: string;
  readonly endDate: string;
  readonly progress: number;
  readonly status: OkrTaskStatus;
  readonly overdue: boolean;
  readonly overdueDays: number;
  readonly work: DashboardOkrWorkMetrics;
}

export interface DashboardOkrMemberItem {
  readonly memberId: string;
  readonly personalObjectiveCount: number;
  /** 个人 OKR 平均达成度（无可见个人 OKR 或未设 KR 为 null）。 */
  readonly personalProgress: number | null;
  /** 指派给该成员的有效关键任务数 / 已完成数 / 逾期或受阻数。 */
  readonly assignedTasks: number;
  readonly doneTasks: number;
  readonly attentionTasks: number;
  /** 该成员区间内已关联 OKR 的可见日常任务数 / 总可见日常任务数。 */
  readonly linkedDailyTasks: number;
  readonly totalDailyTasks: number;
  /** 该成员区间内已关联 OKR 的日常任务 Token / 总可见日常任务 Token。 */
  readonly alignedTokens: number;
  readonly totalTaskTokens: number;
  readonly alignedCost: number;
  /** 该成员区间内已确认日报天数 / 区间有消耗活跃天数。 */
  readonly confirmedDigestDays: number;
  readonly activeUsageDays: number;
}

export interface DashboardOkrGuidance {
  readonly id: string;
  readonly severity: 'high' | 'medium' | 'positive';
  readonly tag: string;
  readonly title: string;
  readonly detail: string;
  readonly actionLabel: string;
  readonly actionTo: string;
}

export interface DashboardOkrSummary {
  readonly scope: DashboardOkrScope;
  readonly scopeLabel: string;
  readonly targetMember: { readonly id: string; readonly name: string; readonly kind: 'human' | 'agent' } | null;
  readonly period: string;
  readonly currentPeriod: string;
  readonly today: string;
  readonly periodRange: { readonly start: string; readonly end: string; readonly elapsedPct: number };
  readonly range: { readonly from: string; readonly to: string; readonly days: number; readonly month?: string | undefined };
  readonly kpis: {
    readonly objectiveCount: number;
    readonly krCount: number;
    /** 主视角有效非归档目标的平均达成度（0–100，无目标或全未设 KR 为 null）。 */
    readonly avgProgress: number | null;
    /** 相对季度时间进度的差值（百分点，正数领先，负数滞后）。 */
    readonly progressGap: number | null;
    readonly projectCount: number;
    readonly activeKeyTasks: number;
    readonly doneKeyTasks: number;
    readonly attentionCount: number;
    /** 区间内可见日常任务总量与 OKR 对齐拆解。 */
    readonly totalDailyTasks: number;
    readonly alignedDailyTasks: number;
    readonly unlinkedDailyTasks: number;
    /** 区间内关联到其他季度可见 OKR 任务的日常任务数、Token 与成本（跨季度项目不误算为未关联）。 */
    readonly otherPeriodAlignedTasks: number;
    readonly otherPeriodAlignedTokens: number;
    readonly otherPeriodAlignedCost: number;
    /** 区间内可见日常任务总 Token 与 OKR 对齐 Token。 */
    readonly totalTaskTokens: number;
    readonly alignedTokens: number;
    readonly unlinkedTokens: number;
    readonly alignedCost: number;
    readonly unlinkedCost: number;
    /** 区间内成员总消耗 Token（来自 usage_daily，作全局对照）。 */
    readonly totalUsageTokens: number;
    /** 已对齐 vs 未对齐日常任务的平均价值分与 A 级占比。 */
    readonly alignedAvgScore: number | null;
    readonly unlinkedAvgScore: number | null;
    readonly alignedAShare: number | null;
    /** 日报日志沉淀：区间内有消耗的人天总数、已生成日报人天、已确认日报人天。 */
    readonly activeMemberDays: number;
    readonly digestMemberDays: number;
    readonly confirmedDigestMemberDays: number;
  };
  /** 主视角目标列表（公司视角=公司O；团队视角=部门O；个人视角=个人O）。 */
  readonly objectives: readonly DashboardOkrObjectiveItem[];
  /** 补充目标：公司视角下的团队O，或个人视角下参与/负责的非个人O。 */
  readonly supportingObjectives: readonly DashboardOkrObjectiveItem[];
  /** 重点关键任务（个人视角展示个人任务，整体视角展示逾期/受阻/高投入关键任务）。 */
  readonly keyTasks: readonly DashboardOkrKeyTaskItem[];
  /** 按成员拆解的 OKR 与目标聚焦度，供「成员全景」表使用。 */
  readonly members: readonly DashboardOkrMemberItem[];
  /** 数据驱动的行动指导建议。 */
  readonly guidance: readonly DashboardOkrGuidance[];
}
