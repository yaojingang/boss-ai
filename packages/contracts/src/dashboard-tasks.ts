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
}
export interface DashboardTaskStatistics {
  readonly total: TaskStatistics;
  readonly days: readonly (TaskStatistics & { readonly date: string })[];
  readonly types: readonly (TaskStatistics & { readonly type: string | null })[];
  readonly members: readonly (TaskStatistics & { readonly memberId: string })[];
  readonly memberDays: readonly (TaskStatistics & { readonly memberId: string; readonly date: string })[];
  readonly dayTypes: readonly { readonly date: string; readonly type: string | null; readonly count: number }[];
  readonly grades: readonly { readonly grade: 'A' | 'B' | 'C' | 'D' | 'pending'; readonly count: number; readonly tokens: number }[];
}
