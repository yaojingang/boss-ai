export interface TaskStatistics {
  readonly count: number;
  readonly scored: number;
  readonly scoreSum: number;
  readonly a: number;
  readonly tokens: number;
  readonly cost: number;
  readonly min: number | null;
  readonly max: number | null;
  readonly medianTokens: number | null;
  /** 统一工作口径（排除私人与个人与行政）：已完成工作任务数、进行中数、已评完成数、完成总分（0–100 十分位精确整数和）、完成成本与 A 级数。 */
  readonly doneCount: number;
  readonly doingCount: number;
  readonly doneScored: number;
  readonly doneScoreSum: number;
  readonly doneCost: number;
  readonly doneA: number;
  readonly privateCount: number;
  readonly excludedAdminCount: number;
}
export interface DashboardTaskStatistics {
  readonly total: TaskStatistics;
  readonly days: readonly (TaskStatistics & { readonly date: string })[];
  readonly types: readonly (TaskStatistics & { readonly type: string | null })[];
  readonly projects: readonly (TaskStatistics & { readonly project: string })[];
  readonly members: readonly (TaskStatistics & { readonly memberId: string })[];
  readonly memberDays: readonly (TaskStatistics & { readonly memberId: string; readonly date: string })[];
  readonly memberProjects: readonly (TaskStatistics & { readonly memberId: string; readonly project: string })[];
  readonly dayTypes: readonly { readonly date: string; readonly type: string | null; readonly count: number; readonly doneCount: number; readonly doneScoreSum: number }[];
  readonly grades: readonly { readonly grade: 'A' | 'B' | 'C' | 'D' | 'pending'; readonly count: number; readonly tokens: number }[];
}
