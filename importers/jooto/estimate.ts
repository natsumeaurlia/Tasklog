/** What an import writes, counted per kind of row. */
export interface ImportCounts {
  issues: number;
  comments: number;
  checklists: number;
  items: number;
  /** Labels given to tasks, summed over the tasks. */
  labelLinks: number;
  /** Assignees given to tasks, summed over the tasks. */
  assigneeLinks: number;
  watchers: number;
  attachments: number;
  attachmentBytes: number;
}

export const emptyCounts = (): ImportCounts => ({
  issues: 0,
  comments: 0,
  checklists: 0,
  items: 0,
  labelLinks: 0,
  assigneeLinks: 0,
  watchers: 0,
  attachments: 0,
  attachmentBytes: 0,
});

export function addCounts(total: ImportCounts, more: ImportCounts): ImportCounts {
  const sum = { ...total };
  for (const key of Object.keys(sum) as (keyof ImportCounts)[]) sum[key] += more[key];
  return sum;
}

/** Rows D1 counts as written per thing imported, its indexes included (each index counts as one more row). */
const ROWS_PER = {
  issues: 22,
  comments: 4,
  checklists: 2,
  items: 2,
  labelLinks: 2,
  assigneeLinks: 3,
  watchers: 3,
  attachments: 7,
} as const;

/** Rows a Workers Free plan may write in one day. */
export const FREE_PLAN_DAILY_ROWS = 100_000;

/** The rows D1 will count as written. The full-text index is a guess of four rows per issue. */
export function estimateRows(counts: ImportCounts): number {
  return (Object.keys(ROWS_PER) as (keyof typeof ROWS_PER)[]).reduce((sum, key) => sum + counts[key] * ROWS_PER[key], 0);
}

/** The note shown when the estimate passes what the Free plan writes in a day, or null when it does not. */
export function freePlanNote(rows: number): string | null {
  if (rows <= FREE_PLAN_DAILY_ROWS) return null;
  return 'Workers Free プランでは 1 日の上限を超える見込み。途中で止まったら翌日（00:00 UTC 以降）に同じコマンドで続きから進む。Paid プランなら止まらない';
}
